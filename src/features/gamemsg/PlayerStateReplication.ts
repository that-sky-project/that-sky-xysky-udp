import { isDeepStrictEqual } from 'node:util';
import { GameMsgType } from '../../protocol/packets/shared/GameMsgPacket.ts';
import {
  decodePlayerState,
  decodePlayerStateLite,
  encodePlayerState,
  isPlayerStatePristine,
  clonePlayerStateFields
} from '../../protocol/types/PlayerState.ts';
import { PLAYER_STATE_MAX_BYTES, SNAPSHOT_MAX_DATA_BYTES } from '../../protocol/snapshot/constants.ts';

const DECODE_WARN_INTERVAL_MS = 30_000;

function partialPlayerState(raw: any) {
  if (!raw || raw.length < 13) return null;
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const fields = { stateKind: bytes[0] & 7,
    position: [bytes.readFloatLE(1), bytes.readFloatLE(5), bytes.readFloatLE(9)] };
  return { version: 'partial', partial: true, bits: 13 * 8, rawState: bytes,
    fields, _originalFields: clonePlayerStateFields(fields) };
}

export class PlayerStateReplication {

  declare logger: any;
  declare metrics: any;
  declare rosterWarned: any;
  declare stateDecode: any;
  declare decodeWarnAt: any;
  declare flushScheduled: any;
  declare encodedStates: any;
  declare delivery: any;
  declare stats: any;
  declare decodeDumpSignatures: any;
  declare broadcaster: any;
  constructor({ delivery, broadcaster, logger, stateDecode = 'full', metrics }: any) {
    this.delivery = delivery;
    this.broadcaster = broadcaster;
    this.logger = logger;
    this.metrics = metrics;
    this.stateDecode = stateDecode === 'basic' ? 'basic' : 'full';
    this.encodedStates = new WeakMap();
    this.decodeWarnAt = new WeakMap();
    this.decodeDumpSignatures = new Set();
    this.rosterWarned = new WeakSet();
    this.flushScheduled = false;
    this.stats = {
      received: 0,
      decodeFailures: 0,
      widened: 0,
      rawRelayed: 0,
      reencoded: 0,
      encodeFallbacks: 0,
      rosterFiltered: 0,
      flushes: 0,
      frames: 0,
      forcedKeyframes: 0
    };
  }

  count(mode: any) {
    this.stats[mode] += 1;
    this.metrics?.playerStateRelay?.inc({ mode });
  }

  toApi() {
    return { ...this.stats };
  }

  receive(source: any, payload: any) {
    const decoded = source.playerDelta.read(payload.snapshot, payload.payload);
    if (!decoded.ok) return;
    this.count('received');
    if (decoded.data.length > PLAYER_STATE_MAX_BYTES) {
      this.warn({ playerId: source.id, stateBytes: decoded.data.length, max: PLAYER_STATE_MAX_BYTES }, 'ignored oversized PlayerState');
      source.playerDelta.rawState = null;
      return;
    }
    source.playerDelta.rawState = decoded.data;
    source.playerDelta.relayPending = true;
    try {
      source.playerDelta.decodedState = this.decode(source, decoded.data);
      if (source.playerDelta.decodedState.complete) {
        source.lastStateLayout = source.playerDelta.decodedState.layout;
        if (source.playerDelta.decodedState.boundWidened?.length) {
          this.count('widened');
          this.logger.debug?.({ playerId: source.id, widened: source.playerDelta.decodedState.boundWidened },
            'player state decoded with within-width bound widening; raw bytes will be relayed');
        }
      }
    } catch (error) {
      this.count('decodeFailures');
      source.playerDelta.decodedState = partialPlayerState(decoded.data);
      this.reportDecodeFailure(source, decoded, payload, error);
    }
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    const run = () => {
      this.flushScheduled = false;
      try {
        this.flush();
      } catch (error) {
        this.logger?.error?.({ err: error }, 'player state relay flush failed');
      }
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(run);
    else setImmediate(run);
  }

  decode(player: any, data: any) {
    if (this.stateDecode === 'basic' && player.lastStateLayout) {
      return decodePlayerStateLite(data, { layout: player.lastStateLayout });
    }
    try {
      return decodePlayerState(data, { preferredLayout: player.lastStateLayout });
    } catch (error) {
      // Preserve the established fallback without making assumptions about why
      // the complete record failed or whether its remaining fields are valid.
      const layout = player.lastStateLayout ?? 'u64-full';
      const lite = decodePlayerStateLite(data, { layout });
      const details = error.details;
      const signature = `${details?.field ?? details?.scope ?? 'unknown'}@${details?.bitOffset ?? '?'}:${error.consumedBits ?? '?'}:${data.length}`;
      const shouldDump = !this.decodeDumpSignatures.has(signature) && this.decodeDumpSignatures.size < 8;
      if (shouldDump) this.decodeDumpSignatures.add(signature);
      this.logger.debug?.({ playerId: player.uuid?.toString?.(), layout, consumedBits: error.consumedBits,
        details, signature, stateBytes: data.length, stateHex: shouldDump ? data.toString('hex') : undefined,
        err: error.message }, 'player state full decode failed; degraded to head read');
      return lite;
    }
  }

  reportDecodeFailure(player: any, decoded: any, payload: any, error: any) {
    const details = error?.details ?? {};
    const signature = `${details.field ?? details.scope ?? 'unknown'}@${details.bitOffset ?? '?'}:${decoded.data.length}`;
    const shouldDump = !this.decodeDumpSignatures.has(signature) && this.decodeDumpSignatures.size < 5;
    if (shouldDump) this.decodeDumpSignatures.add(signature);
    const now = Date.now();
    if (!shouldDump && now - (this.decodeWarnAt.get(player) ?? 0) < DECODE_WARN_INTERVAL_MS) return;
    this.decodeWarnAt.set(player, now);
    this.warn({ playerId: player.id, stateBytes: decoded.data.length,
      statePrefixHex: decoded.data.subarray(0, 96).toString('hex'),
      stateHex: shouldDump ? decoded.data.toString('hex') : undefined,
      firstByteLow3: decoded.data[0] & 7, snapshotSave: payload.snapshot?.sequence,
      snapshotBase: payload.snapshot?.base, snapshotRaw: decoded.raw,
      error: error?.message, details: error?.details }, 'failed to decode PlayerState');
  }

  warn(meta: any, message: any) {
    const log = this.logger?.warn ?? this.logger?.debug;
    log?.call(this.logger, meta, message);
  }

  serializedState(player: any) {
    const raw = player.playerDelta.rawState;
    const decoded = player.playerDelta.decodedState;
    if (!decoded || decoded.minimal || decoded.partial) {
      this.count('rawRelayed');
      return raw;
    }
    if (decoded.boundWidened?.length) {
      this.count('rawRelayed');
      return raw;
    }
    if (isPlayerStatePristine(decoded)) {
      this.count('rawRelayed');
      const cached = this.encodedStates.get(player);
      if (cached?.decodedRef === decoded && cached.raw) return cached.encoded;
      this.encodedStates.set(player, { decodedRef: decoded, encoded: raw, raw: true });
      return raw;
    }
    const cached = this.encodedStates.get(player);
    if (cached?.decodedRef === decoded && !cached.raw &&
        cached.fields && isDeepStrictEqual(decoded.fields, cached.fields)) {
      this.count('reencoded');
      return cached.encoded;
    }
    try {
      const encoded = encodePlayerState(decoded);
      this.encodedStates.set(player, {
        decodedRef: decoded,
        encoded,
        raw: false,
        fields: clonePlayerStateFields(decoded.fields)
      });
      this.count('reencoded');
      return encoded;
    } catch (error) {
      this.count('encodeFallbacks');
      this.warn({ sourcePlayerId: player.id, levelId: player.levelId, error: error?.message },
        'PlayerState field serialization failed; relaying raw state');
      return raw;
    }
  }

  sync() {
    const players = this.delivery.activePlayers();
    for (const player of players) {
      for (const channel of [player.playerDelta, player.levelDelta]) {
        if (!channel.resyncRequired) continue;
        channel.resyncRequired = false;
        channel.writer?.forceKeyframe?.();
        this.count('forcedKeyframes');
        if (channel === player.playerDelta) channel.relayPending = true;
        this.logger.debug?.({ playerId: player.id, levelId: player.levelId },
          'snapshot window unrecoverable; forced raw keyframe');
      }
    }
    this.flush();
  }

  flush() {
    const players = this.delivery.activePlayers();
    if (players.length < 2) return 0;
    const pending = players.filter((player: any) => player.playerDelta?.relayPending);
    if (pending.length === 0) return 0;

    const entries = [];
    for (const player of pending) {
      player.playerDelta.relayPending = false;
      const raw = this.serializedState(player);
      if (!raw?.length) continue;
      const entryBytes = 5 + raw.length;
      if (raw.length > PLAYER_STATE_MAX_BYTES || entryBytes > SNAPSHOT_MAX_DATA_BYTES) {
        this.warn({ sourcePlayerId: player.id, levelId: player.levelId, stateBytes: raw.length }, 'syncPlayerStates: dropped oversized player state');
        continue;
      }
      const header = Buffer.allocUnsafe(5);
      header.writeUInt8(player.id, 0);
      header.writeUInt32LE(raw.length, 1);
      entries.push({ player, bytes: Buffer.concat([header, raw], entryBytes) });
    }
    if (entries.length === 0) return 0;
    this.stats.flushes += 1;

    // PlayerState is room-wide; RPC/level data use different recipient policies.
    for (const target of players) {
      const rosterIds = target.session?.rosterIds;
      if (!(rosterIds instanceof Set)) {
        if (target.session && !this.rosterWarned.has(target.session)) {
          this.rosterWarned.add(target.session);
          this.logger?.warn?.(
            { playerId: target.id, sessionId: target.session?.id },
            'skipped PlayerState relay: session has no roster ledger'
          );
        }
        continue;
      }
      let batch: any[] = [], batchBytes = 0;
      const flushBatch = () => {
        if (!batch.length) return;
        const frame = target.playerDelta.write(Buffer.concat(batch, batchBytes));
        if (frame) {
          this.delivery.snapshot(target, GameMsgType.PlayerStateDelta, frame);
          this.stats.frames += 1;
        }
        batch = []; batchBytes = 0;
      };
      for (const { player, bytes } of entries) {
        if (player === target) continue;
        if (!rosterIds.has(player.id)) {
          this.count('rosterFiltered');
          continue;
        }
        if (batchBytes + bytes.length > SNAPSHOT_MAX_DATA_BYTES) flushBatch();
        batch.push(bytes); batchBytes += bytes.length;
      }
      flushBatch();
    }
    return entries.length;
  }
}
