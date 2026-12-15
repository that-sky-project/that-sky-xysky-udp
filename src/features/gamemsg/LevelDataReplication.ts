import { PacketIds } from '../../protocol/PacketIds.ts';
import { GameMsgType } from '../../protocol/packets/shared/GameMsgPacket.ts';
import { decodeNetLevelDataMsg, encodeNetLevelDataMsg } from '../../protocol/types/NetLevelDataMsg.ts';
import { NET_LEVEL_DATA_MAX_BYTES, SNAPSHOT_MAX_DATA_BYTES } from '../../protocol/snapshot/constants.ts';
import { SnapshotReader } from '../../protocol/snapshot/SnapshotReader.ts';
import { SnapshotWriter } from '../../protocol/snapshot/SnapshotWriter.ts';
import { selectAuthorityCandidate } from '../../domain/authorityCandidates.ts';

const REVOKE_ACK_TTL_MS = 5_000;

/** Validates/publishes level data; LevelStateStore remains the authority owner. */
export class LevelDataReplication {

  declare logger: any;
  declare metrics: any;
  declare levels: any;
  declare packetDebug: any;
  declare pendingRevokes: any;
  declare delivery: any;
  declare lastSentKey: any;
  declare now: any;
  constructor({ levels, delivery, logger, packetDebug, metrics, now = Date.now }: any) {
    this.levels = levels;
    this.delivery = delivery;
    this.logger = logger;
    this.packetDebug = packetDebug;
    this.metrics = metrics;
    this.now = now;
    this.pendingRevokes = new Map();
    this.lastSentKey = new WeakMap();
  }

  warn(meta: any, message: any) {
    const log = this.logger?.warn ?? this.logger?.debug;
    log?.call(this.logger, meta, message);
  }

  handle(source: any, payload: any) {
    switch (payload.type) {
      case GameMsgType.NetLevelData: this.receive(source, payload); return true;
      case GameMsgType.NetLevelDataElect:
        this.warn({ playerId: source.id }, 'ignored server-only NetLevelDataElect from client');
        return true;
      case GameMsgType.NetLevelDataHeartbeat: this.heartbeat(source, payload); return true;
      case GameMsgType.NetLevelDataRevoke: this.revoke(source, payload); return true;
      case GameMsgType.NetLevelDataRevokeAck:
        source.lastRevokeAck = { snapshot: payload.snapshot, bytes: payload.payload?.length ?? 0, updatedAt: this.now() };
        this.logger.debug({ playerId: source.id, snapshot: payload.snapshot, payloadBytes: payload.payload?.length ?? 0 }, 'received level data revoke ack');
        this.recoverRevokeSnapshot(source, payload);
        return true;
      case GameMsgType.LevelStateSideChannel:
        this.recoverRevokeSnapshot(source, payload);
        return true;
      case GameMsgType.NetLevelElectionNominee: this.nominee(source, payload); return true;
      default: return false;
    }
  }

  receive(source: any, payload: any) {
    if (!this.levels.isAuthority(source, source.levelId)) {
      this.warn({ playerId: source.id, levelId: source.levelId, authorityPlayerId: this.levels.getAuthority(source.levelId)?.id }, 'ignored level data from non-authority player');
      return;
    }
    const decoded = source.levelDelta.read(payload.snapshot, payload.payload);
    if (!decoded.ok) return;
    let message;
    try {
      message = decodeNetLevelDataMsg(decoded.data, { skipHeaderBytes: 0, maxDataBytes: NET_LEVEL_DATA_MAX_BYTES });
    } catch (error) {
      this.warn({ err: error, errMessage: error.message, playerId: source.id, levelId: source.levelId,
        dataBytes: decoded.data?.length ?? 0, dataHex: decoded.data?.subarray(0, 32).toString('hex') ?? 'none' }, 'ignored invalid level data stream');
      return;
    }
    if (message.trailingBytes !== 0) {
      if (decoded.data.every((byte: any) => byte === 0)) {
        this.logger.debug({ playerId: source.id, levelId: source.levelId, packetLevelId: message.levelId,
          trailingBytes: message.trailingBytes, dataLength: message.dataLength }, 'received empty level data snapshot (all zeros)');
      }
      return;
    }
    if (message.levelId !== source.levelId) {
      this.warn({ playerId: source.id, sourceLevelId: source.levelId, packetLevelId: message.levelId }, 'ignored level data for mismatched level');
      return;
    }
    if (message.authorityVersion !== this.levels.getAuthorityVersion(source.levelId)) {
      this.warn({ playerId: source.id, levelId: source.levelId, receivedVersion: message.authorityVersion,
        expectedVersion: this.levels.getAuthorityVersion(source.levelId) }, 'ignored level data with stale authority version');
      return;
    }
    this.levels.saveLevelData(source.levelId, {
      mergeState: message.mergeState ?? 0, authorityVersion: message.authorityVersion,
      unknown2: message.unknown2 ?? 0, unknown3: message.unknown3 ?? 0,
      levelHash: message.levelHash ?? 0, unknown4: message.unknown4 ?? 0,
      unknown5: message.unknown5 ?? 0, unknown6: message.unknown6 ?? 0,
      dataLength: message.dataLength ?? message.levelData?.length ?? 0,
      payload: message.levelData, updatedAt: Date.now(), authorityPlayerId: source.id
    });
    this.pushLevelData(source.levelId);
  }

  heartbeat(source: any, payload: any) {
    if (payload.levelId !== source.levelId) {
      this.logger.debug({ playerId: source.id, playerLevelId: source.levelId, heartbeatLevelId: payload.levelId }, 'ignored level heartbeat for non-current level');
      return;
    }
    if (!this.levels.getAuthority(source.levelId)) {
      const next = selectAuthorityCandidate(this.levels, source.levelId, this.delivery.activeInLevel(source.levelId));
      if (next) this.levels.setAuthority(source.levelId, next, { reason: 'heartbeat_no_authority' });
    }
  }

  revoke(source: any, payload: any) {
    const levelId = source.levelId;
    if (!this.levels.isAuthority(source, levelId)) {
      this.warn({ playerId: source.id, levelId, authorityPlayerId: this.levels.getAuthority(levelId)?.id }, 'ignored NetLevelDataRevoke from non-authority player');
      return;
    }
    this.pendingRevokes.set(levelId, {
      playerId: source.id,
      sessionId: source.session?.id,
      version: this.levels.getAuthorityVersion(levelId),
      deadline: this.now() + REVOKE_ACK_TTL_MS
    });
    const players = this.delivery.activeInLevel(levelId);
    this.levels.penalizeAuthorityCandidate(levelId, source);
    for (const target of players) this.sendRevoke(target, source, payload.reason ?? 0);
    this.levels.revokeAuthority(levelId, { reason: 'authority_revoke_penalty' });
    const next = selectAuthorityCandidate(this.levels, levelId, players);
    if (next) this.levels.setAuthority(levelId, next, { previousAuthorityPlayerId: source.id,
      reason: next === source ? 'sole_player_penalty_cleared' : 'authority_revoke_penalty' });
  }

  recoverRevokeSnapshot(source: any, payload: any) {
    const levelId = source.levelId;
    const pending = this.pendingRevokes.get(levelId);
    if (!pending) return false;
    if (pending.playerId !== source.id || pending.sessionId !== source.session?.id) return false;
    if (this.now() > pending.deadline) {
      this.pendingRevokes.delete(levelId);
      return false;
    }

    const frame = this.revokeFrame(payload);
    if (!frame) return false;
    let frameData;
    try {
      frameData = new SnapshotReader().read(frame);
    } catch (error) {
      this.logger.debug?.({ playerId: source.id, levelId, error: error?.message }, 'ignored undecodable revoke snapshot');
      return false;
    }
    if (!frameData.ok) return false;

    let message;
    try {
      message = decodeNetLevelDataMsg(frameData.data, { maxDataBytes: NET_LEVEL_DATA_MAX_BYTES });
    } catch (error) {
      this.logger.debug?.({ playerId: source.id, levelId, error: error?.message }, 'ignored malformed revoke level snapshot');
      return false;
    }
    if (message.trailingBytes !== 0 || message.levelId !== levelId) return false;

    const currentVersion = this.levels.getAuthorityVersion(levelId);
    if (message.authorityVersion !== pending.version && message.authorityVersion !== currentVersion) {
      this.logger.debug?.({
        playerId: source.id, levelId,
        version: message.authorityVersion,
        pendingVersion: pending.version,
        currentVersion
      }, 'ignored revoke snapshot with unknown authority epoch');
      return false;
    }

    this.levels.saveLevelData(levelId, {
      mergeState: message.mergeState ?? 0,
      authorityVersion: currentVersion,
      unknown2: message.unknown2 ?? 0,
      unknown3: message.unknown3 ?? 0,
      levelHash: message.levelHash ?? 0,
      unknown4: message.unknown4 ?? 0,
      unknown5: message.unknown5 ?? 0,
      unknown6: message.unknown6 ?? 0,
      dataLength: message.dataLength ?? message.levelData?.length ?? 0,
      payload: message.levelData,
      updatedAt: this.now(),
      authorityPlayerId: source.id
    });
    this.pendingRevokes.delete(levelId);
    this.metrics?.levelDataRecovery?.inc({ mode: 'recovered' });

    const authority = this.levels.getAuthority(levelId);
    if (authority && authority !== source) {
      this.sendCachedLevelData(authority, { version: currentVersion });
    }
    this.logger.debug?.({
      playerId: source.id,
      levelId,
      bytes: message.levelData?.length ?? 0,
      authorityPlayerId: authority?.id
    }, 'recovered level data from revoked authority snapshot');
    return true;
  }

  revokeFrame(payload: any) {
    if (payload?.snapshot && Buffer.isBuffer(payload.payload)) {
      return {
        sequence: payload.snapshot.sequence,
        base: payload.snapshot.base,
        checksum: payload.snapshot.checksum,
        payload: payload.payload
      };
    }
    if (Buffer.isBuffer(payload?.payloadBytes) && payload.payloadBytes.length >= 3) {
      return payload.payloadBytes;
    }
    return null;
  }

  sendCachedLevelData(target: any, { version }: any = {}) {
    const levelId = target?.levelId;
    if (levelId == null) return false;
    const authority = this.levels.getAuthority(levelId);
    const cached = this.levels.loadLevelData(levelId);
    if (!authority || !cached) return false;
    const authorityVersion = version ?? this.levels.getAuthorityVersion(levelId);
    const bytes = this.encodeLevelData(levelId, authority, cached, authorityVersion);
    if (!bytes) return false;
    const frame = target.levelDelta?.write(bytes);
    if (!frame) return false;
    this.delivery.snapshot(target, GameMsgType.NetLevelData, frame);
    this.lastSentKey.set(target, this.levelDataKey(target, levelId, authority, cached, authorityVersion));
    return true;
  }

  pushLevelData(levelId: any, { version, exclude }: any = {}) {
    const authority = this.levels.getAuthority(levelId);
    const cached = this.levels.loadLevelData(levelId);
    if (!authority || !cached) return 0;
    const authorityVersion = version ?? ((this.levels.getAuthorityVersion(levelId) + 1) & 0xffff);
    const bytes = this.encodeLevelData(levelId, authority, cached, authorityVersion);
    if (!bytes) return 0;
    let sent = 0;
    for (const target of this.delivery.activeInLevel(levelId)) {
      if (target === authority || target === exclude || !target.levelReady) continue;
      const key = this.levelDataKey(target, levelId, authority, cached, authorityVersion);
      if (this.lastSentKey.get(target) === key) continue;
      const frame = target.levelDelta?.write(bytes);
      if (!frame) continue;
      this.delivery.snapshot(target, GameMsgType.NetLevelData, frame);
      this.lastSentKey.set(target, key);
      sent += 1;
    }
    return sent;
  }

  encodeLevelData(levelId: any, authority: any, cached: any, authorityVersion: any) {
    const payload = Buffer.from(cached.payload ?? Buffer.alloc(0));
    const bytes = encodeNetLevelDataMsg({
      ...cached,
      electedPlayer: authority.id,
      authorityVersion,
      levelId,
      hasInitialData: payload.length > 0,
      levelData: payload
    });
    return bytes.length > SNAPSHOT_MAX_DATA_BYTES ? null : bytes;
  }

  levelDataKey(target: any, levelId: any, authority: any, cached: any, authorityVersion: any) {
    return `${levelId}:${target.lvSeq}:${authority.id}:${authorityVersion}:${cached.revision ?? 0}`;
  }

  expirePendingRevokes(now = this.now()) {
    for (const [levelId, pending] of this.pendingRevokes) {
      if (pending.deadline <= now) {
        this.pendingRevokes.delete(levelId);
        this.metrics?.levelDataRecovery?.inc({ mode: 'expired' });
      }
    }
  }

  nominee(source: any, payload: any) {
    if (payload.levelId !== source.levelId) {
      this.logger.debug?.({ playerId: source.id, playerLevelId: source.levelId, nomineeLevelId: payload.levelId }, 'ignored election nominee for non-current level');
      return;
    }
    source.lastElectionNominee = { levelId: payload.levelId, reason: payload.reason, updatedAt: Date.now() };
    const bytes = Buffer.alloc(6);
    bytes.writeUInt32LE(payload.levelId, 0);
    bytes.writeUInt16LE(payload.reason ?? 0, 4);
    const relayed = this.delivery.relay(source, source.session, { type: GameMsgType.NetLevelElectionNominee,
      sourcePlayer: source.id, payloadBytes: bytes });
    if (relayed) this.logger.debug?.({ playerId: source.id, levelId: source.levelId, relayed }, 'relayed election nominee to the level');
  }

  sendRevoke(target: any, authority: any, reason = 0) {
    this.delivery.send(target, { type: GameMsgType.NetLevelDataRevoke,
      sourcePlayer: authority?.id ?? 0, playerId: authority?.id ?? 0, reason });
  }

  sendRevokeAndElect(levelId: any, revokedAuthority: any, nextAuthority: any, initialData: any, reason = 0) {
    for (const target of this.delivery.activeInLevel(levelId)) {
      this.sendRevoke(target, revokedAuthority, reason);
      if (nextAuthority) this.sendElect(target, nextAuthority, initialData);
    }
  }

  createElectPayload(authority: any, initialData: any) {
    const data = Buffer.from(initialData?.payload ?? initialData?.levelData ?? Buffer.alloc(0));
    const cached = this.levels.loadLevelData(authority.levelId);
    const payload = cached?.payload ? Buffer.from(cached.payload) : data;
    return encodeNetLevelDataMsg({ ...(cached ?? {}), electedPlayer: authority.id,
      authorityVersion: this.levels.getAuthorityVersion(authority.levelId), levelId: authority.levelId,
      hasInitialData: payload.length > 0, levelData: payload });
  }

  sendElect(target: any, authority: any, initialData: any) {
    if (!authority || target.levelId !== authority.levelId) return false;
    const bytes = this.createElectPayload(authority, initialData);
    if (bytes.length > SNAPSHOT_MAX_DATA_BYTES) {
      this.warn({ targetPlayerId: target.id, levelId: authority?.levelId, dataBytes: bytes.length }, 'skipped oversized elect payload');
      return;
    }
    const buffer = new SnapshotWriter().write(bytes);
    if (!buffer) return;
    const frame = { sequence: buffer[0], base: buffer[1], checksum: buffer[2], payload: buffer.subarray(3) };
    if (this.packetDebug?.isEnabled({ id: PacketIds.GameMsg, payload: { type: GameMsgType.NetLevelDataElect } })) {
      const message = decodeNetLevelDataMsg(bytes);
      this.logger.debug({ targetPlayerId: target.id, authorityPlayerId: authority.id, levelId: message.levelId,
        electedPlayer: message.electedPlayer, authorityVersion: message.authorityVersion,
        hasInitialData: message.hasInitialData, levelDataLength: message.levelData.length,
        messageBytes: bytes.length, compressedBytes: frame.payload.length,
        frameSeq: frame.sequence, frameBase: frame.base }, 'sending NetLevelDataElect');
    }
    this.delivery.snapshot(target, GameMsgType.NetLevelDataElect, frame);
  }

  sync() {
    this.expirePendingRevokes();
    const levelIds = new Set();
    for (const target of this.delivery.activePlayers()) {
      if (target.levelId != null) levelIds.add(target.levelId);
    }
    for (const levelId of levelIds) this.pushLevelData(levelId);
  }
}
