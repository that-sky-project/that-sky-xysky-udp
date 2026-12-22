import { GameMsgType } from '../../protocol/packets/shared/GameMsgPacket.ts';
import { GameMessageDelivery } from './GameMessageDelivery.ts';
import { PlayerStateReplication } from './PlayerStateReplication.ts';
import { LevelDataReplication } from './LevelDataReplication.ts';
import { RpcRelay } from './RpcRelay.ts';

const RETIRED_TYPES = new Set([18, 19, 20, 21, 22, 24]);

/** Entry policy and dispatch. Replication components own their complete workflows. */
export class GameMessageService {

  declare logger: any;
  declare metrics: any;
  declare players: any;
  declare delivery: any;
  declare rpc: any;
  declare levelData: any;
  declare playerStates: any;
  constructor({ players, levels, broadcaster, logger, stateDecode = 'full', packetDebug, metrics }: any) {
    this.players = players;
    this.logger = logger;
    this.metrics = metrics;
    this.delivery = new GameMessageDelivery({ players, broadcaster });
    this.playerStates = new PlayerStateReplication({ delivery: this.delivery, broadcaster, logger, stateDecode, metrics });
    this.levelData = new LevelDataReplication({ levels, delivery: this.delivery, logger, packetDebug, metrics });
    this.rpc = new RpcRelay({ delivery: this.delivery, logger });
  }

  handle(session: any, payload: any) {
    // Rejected before lookup/touch: removed features have no residual side effects.
    if (RETIRED_TYPES.has(payload.type)) return;
    const source = this.players.getBySession(session);
    if (!source) return;
    if (Number.isFinite(payload.levelChangeCount)) {
      const incoming = Math.trunc(payload.levelChangeCount) & 0xff;
      if (incoming !== source.lvSeq) {
        if (payload.type === GameMsgType.NetRpc) this.rpc.stale(source, session, payload);
        this.logger.debug?.({ playerId: source.id, expectedLevelChangeCount: source.lvSeq,
          receivedLevelChangeCount: incoming, type: payload.type }, 'ignored GameMsg with stale level generation');
        return;
      }
    }
    source.touch();
    switch (payload.type) {
      case GameMsgType.NetRpc:
        this.rpc.receive(source, session, payload);
        return;
      case GameMsgType.PlayerStateDelta:
        this.playerStates.receive(source, payload);
        return;
      case GameMsgType.Critters:
      case GameMsgType.MusicSync:
        source.lastOpaqueGameMsg = { type: payload.type, bytes: payload.payloadBytes?.length ?? 0, updatedAt: Date.now() };
        this.delivery.relay(source, session, { ...payload, sourcePlayer: source.id });
        return;
      case GameMsgType.Affinity:
        // Resolve native netPlayerIds to uuids at receive time: the wire ids are
        // recycled, so deferring resolution to publish would misattribute bonds.
        source.lastAffinity = { type: payload.type, entries: payload.entries ?? [], complete: payload.complete ?? false,
          trailingBytes: payload.trailingBytes ?? 0, bytes: payload.payloadBytes?.length ?? 0, updatedAt: Date.now(),
          resolved: (payload.entries ?? []).map((entry: any) => {
            const peer = this.players.getById(entry.netPlayerId);
            return peer ? { uuid: peer.uuid.toString(), sessionId: String(peer.session.id), value: entry.value } : null;
          }).filter(Boolean) };
        return;
      case GameMsgType.Metrics:
        source.lastClientOnlyGameMsg = { type: payload.type, bytes: payload.payloadBytes?.length ?? 0, updatedAt: Date.now() };
        return;
      case GameMsgType.LevelStateSideChannel:
        source.lastClientOnlyGameMsg = { type: payload.type, bytes: payload.payloadBytes?.length ?? 0, updatedAt: Date.now() };
        this.levelData.handle(source, payload);
        return;
      case GameMsgType.SnapshotAck:
        source.playerDelta.ack(payload.playerAckSeq);
        source.levelDelta.ack(payload.levelAckSeq);
        return;
      default:
        this.levelData.handle(source, payload);
    }
  }

  syncPlayerStates(players = this.delivery.activePlayers()) { this.playerStates.sync(players); }
  syncLevelData() { this.levelData.sync(); }
  playerStateStats() { return this.playerStates.toApi(); }
  sendElect(target: any, authority: any, initialData: any) { this.levelData.sendElect(target, authority, initialData); }
  sendRevokeAndElect(levelId: any, revokedAuthority: any, nextAuthority: any, initialData: any, reason = 0) {
    this.levelData.sendRevokeAndElect(levelId, revokedAuthority, nextAuthority, initialData, reason);
  }

  sendSnapshotAcks(players = this.delivery.activePlayers()) {
    for (const target of players) {
      try {
        const result = this.delivery.send(target, { type: GameMsgType.SnapshotAck, sourcePlayer: 0,
          playerAckSeq: target.playerDelta.readAckSequence ?? target.playerDelta.latestSequence(),
          levelAckSeq: target.levelDelta.readAckSequence ?? target.levelDelta.latestSequence() });
        if (typeof result === 'number' && result < 0) throw new Error('SnapshotAck send failed to queue');
      } catch (err) {
        this.logger?.warn?.({ playerId: target.id, err }, 'SnapshotAck send failed');
      }
    }
  }
}
