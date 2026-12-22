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
const MAX_SAMPLE_AGE_MS = 2_000;

type BatchEntry = { bytes: Buffer; movingSample?: Buffer };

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
  declare encodedStates: any;
  private readonly deliveredMotion = new WeakMap<object, WeakSet<Buffer>>();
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
      source.playerDelta.clearSample();
      return;
    }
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

  sync(players = this.delivery.activePlayers()) {
    const now = Date.now();
    const entries = new Map<number, BatchEntry>();
    for (const player of players) {
      for (const channel of [player.playerDelta, player.levelDelta]) {
        if (!channel.resyncRequired) continue;
        channel.resyncRequired = false;
        channel.writer.forceKeyframe();
        this.count('forcedKeyframes');
        this.logger.debug?.({ playerId: player.id, levelId: player.levelId },
          'snapshot window unrecoverable; forced raw keyframe');
      }
      const { lastSampleAt, rawState } = player.playerDelta;
      if (!rawState?.length || lastSampleAt === undefined || now - lastSampleAt > MAX_SAMPLE_AGE_MS) continue;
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
      const state = player.playerDelta.decodedState;
      const velocity = state?.parsed ? state.fields.move?.velocity : undefined;
      const moving = Array.isArray(velocity) && velocity.some(v => Number.isFinite(v) && v !== 0);
      entries.set(player.id, { bytes: Buffer.concat([header, raw], entryBytes), movingSample: moving ? raw : undefined });
    }
    if (!players.length) return;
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
      for (const id of entries.keys()) {
        if (id !== target.id && !rosterIds.has(id)) this.count('rosterFiltered');
      }
      try {
        this.sendBatch(target, rosterIds, entries);
      } catch (err) {
        target.playerDelta.resyncRequired = true;
        this.warn({ playerId: target.id, err }, 'PlayerState batch send failed; scheduling a raw snapshot');
      }
    }
  }

  private sendBatch(target: any, rosterIds: Set<number>, entries: Map<number, BatchEntry>) {
    const writer = target.playerDelta.writer;
    let delivered = this.deliveredMotion.get(writer);
    if (!delivered || target.playerDelta.needsRawSnapshot) {
      delivered = new WeakSet<Buffer>();
      this.deliveredMotion.set(writer, delivered);
    }
    const motion: Buffer[] = [];
    let batch: Buffer[] = [];
    let batchBytes = 0;
    let continuation = false;
    const send = () => {
      if (!batch.length) return;
      const frame = target.playerDelta.write(Buffer.concat(batch, batchBytes), { continuation });
      if (!frame) throw new Error('PlayerState snapshot encoding failed');
      const status = this.delivery.snapshot(target, GameMsgType.PlayerStateDelta, frame);
      if (typeof status === 'number' && status < 0) throw new Error('PlayerState snapshot send failed to queue');
      this.stats.frames += 1;
      continuation = true;
      batch = [];
      batchBytes = 0;
    };
    for (const id of rosterIds) {
      if (id === target.id) continue;
      const entry = entries.get(id);
      if (!entry) continue;
      const { bytes, movingSample } = entry;
      if (movingSample && delivered.has(movingSample)) continue;
      if (batchBytes + bytes.length > SNAPSHOT_MAX_DATA_BYTES) send();
      batch.push(bytes);
      if (movingSample) motion.push(movingSample);
      batchBytes += bytes.length;
    }
    send();
    for (const sample of motion) delivered.add(sample);
  }
}
