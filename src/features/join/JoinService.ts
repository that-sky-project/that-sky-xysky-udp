import { PacketIds } from '../../protocol/PacketIds.ts';
import { ConnectionState } from '../../connection/states.ts';
import { AdmissionError } from '../../errors.ts';
import { sendPacket } from '../broadcast/sendPacket.ts';

export class JoinService {

  declare logger: any;
  declare metrics: any;
  declare levels: any;
  declare onEvict: any;
  declare reservations: any;
  declare players: any;
  declare _levelService: any;
  declare migration: any;
  declare onPlayerJoined: any;
  declare broadcaster: any;
  constructor({ players, levels, levelService, broadcaster, logger, metrics, migration, reservations, onPlayerJoined, onEvict }: any) {
    this.players = players;
    this.levels = levels;
    this._levelService = levelService;
    this.broadcaster = broadcaster;
    this.logger = logger;
    this.metrics = metrics;
    this.migration = migration;
    this.reservations = reservations ?? migration?.reservations;
    this.onPlayerJoined = onPlayerJoined;
    this.onEvict = onEvict;
  }

  evictSession(previous: any) {
    this.logger?.warn({
      uuid: previous.uuid?.toString?.(),
      oldPeerId: previous.session?.peerId?.toString?.()
    }, 'uuid reconnected; evicting the previous session');
    this.players.removeBySession(previous.session);
    this._levelService?.releaseAuthority(previous, 'session_evicted');
    this.onEvict?.(previous);
  }

  buildRoster(rosterEntries: any[] = []) {
    const byUuid = new Map();
    for (const current of this.players.list()) {
      byUuid.set(current.uuid.toString(), {
        netId: current.id,
        uuid: current.uuid,
        levelId: current.levelId
      });
    }
    for (const entry of rosterEntries) {
      const key = entry.uuid.toString();
      if (!byUuid.has(key)) byUuid.set(key, entry);
    }
    return { id: PacketIds.EnterGame, payload: { players: [...byUuid.values()] } };
  }

  recordRoster(session: any, packet: any) {
    if (!session) return undefined;
    const ids = new Set(
      (packet?.payload?.players ?? [])
        .map((entry: any) => Number(entry.netId ?? entry.id ?? 0))
        .filter((id: any) => Number.isInteger(id) && id > 0)
    );
    if (session.rosterIds instanceof Set) {
      session.rosterIds.clear();
      for (const id of ids) session.rosterIds.add(id);
    } else {
      session.rosterIds = ids;
    }
    return session.rosterIds;
  }

  seedLevelData(payload: any) {
    const levelId = payload?.levelId;
    const data = payload?.levelData;
    if (!Number.isInteger(levelId) || levelId < 0) return false;
    if (!Buffer.isBuffer(data) || data.length === 0) return false;
    if (this.levels.getAuthority(levelId) || this.levels.loadLevelData(levelId)) return false;
    try {
      this.levels.saveLevelData(levelId, {
        payload: data,
        mergeState: payload.mergeState ?? 0,
        levelHash: payload.netVersion?.levelHash ?? 0,
        authorityVersion: this.levels.getAuthorityVersion(levelId),
        updatedAt: Date.now()
      });
    } catch (error) {
      this.logger?.warn?.({ err: error, levelId, bytes: data.length }, 'failed to seed level data from JoinGame');
      return false;
    }
    this.logger?.debug?.({ levelId, bytes: data.length }, 'seeded level data from JoinGame');
    return true;
  }

  resyncRoster(session: any, rosterEntries = []) {
    const packet = this.buildRoster(rosterEntries);
    try {
      sendPacket(this.broadcaster, session, packet, undefined, 'EnterGame resync failed to queue');
    } catch (error) {
      this.logger?.warn?.({ err: error, sessionId: session?.id }, 'roster resync failed');
      return undefined;
    }
    this.recordRoster(session, packet);
    this.metrics?.rosterBroadcasts?.inc({ mode: 'resync' });
    return packet;
  }

  join(session: any, payload: any) {
    if (session.player) {
      return session.player;
    }

    const previous = this.players.getByUuid(payload.uuid.toString());
    this.reservations?.expire();
    const ownsSlot = this.reservations?.findByPlayer(payload.uuid.toString(), { outstandingOnly: true });
    const replacementCredit = previous && previous.session !== session ? 1 : 0;
    const required = ownsSlot ? 0 : 1;
    const hasCapacity = this.reservations
      ? this.reservations.hasCapacity(required, replacementCredit)
      : this.players.size - replacementCredit < this.players.maxPlayers;
    if (!hasCapacity) throw new AdmissionError();
    const migrationRoster = this.migration?.claim?.(session, payload) ?? undefined;
    // Reconnects and rebuilt rosters preserve a UUID's currently live native ID.
    const playerId = previous?.id ?? migrationRoster?.entries.find((entry: any) => entry.uuid.toString() === payload.uuid.toString())?.netId;

    if (previous && previous.session !== session) {
      this.evictSession(previous);
    }

    const clientInfo = {
      serverVersion: payload.serverVersion,
      clientVersion: payload.clientVersion,
      rpcHash: payload.rpcHash,
      localPlayerId: payload.localPlayerId,
      currentPlayerId: payload.currentPlayerId,
      levelSummary: payload.levelSummary,
      moving: payload.moving,
      hasTransferAddress: payload.hasTransferAddress,
      transferAddress: payload.transferAddress,
      mergeState: payload.mergeState,
      moveResult: payload.moveResult
    };

    let player;
    try {
      player = this.players.add({
        session,
        uuid: payload.uuid,
        levelId: payload.levelId ?? 0,
        netVersion: payload.netVersion,
        levelChangeCount: payload.levelChangeCount,
        id: playerId,
        clientInfo
      });
    } catch (error) {
      this.migration?.rollback?.(migrationRoster, playerId);
      throw error;
    }

    const rosterEntries = migrationRoster?.entries ?? [];
    const enterGame = this.buildRoster(rosterEntries);
    try {
      sendPacket(this.broadcaster, session, enterGame, undefined, 'EnterGame send failed to queue');
    } catch (error) {
      this.players.removeBySession(session);
      this.migration?.rollback?.(migrationRoster, playerId);
      throw error;
    }
    this.recordRoster(session, enterGame);
    session.attachPlayer(player);
    session.transition(ConnectionState.ACTIVE);
    migrationRoster?.joined?.add(payload.uuid.toString());
    this.reservations?.consume(payload.uuid.toString());
    this.migration?.complete?.(migrationRoster);
    this.broadcaster.broadcast(enterGame, {
      playerOnly: true,
      includeMoving: true,
      exceptSession: session,
      onDeliver: (target: any) => this.recordRoster(target, enterGame)
    });
    this.metrics?.rosterBroadcasts?.inc({ mode: 'join' });
    this.seedLevelData(payload);

    this.metrics.onlinePlayers.set(this.players.size);
    this.onPlayerJoined?.(player);

    const authority = this.levels.getAuthority(player.levelId);
    if (!authority) {
      this.levels.setAuthority(player.levelId, player, { reason: 'join_first_player' });
    } else if (player.levelReady) {
      this.levels.syncAuthority(player.levelId, player);
    }

    this.logger.info({
      peerId: session.peerId.toString(),
      playerId: player.id,
      uuid: player.uuid.toString(),
      levelId: player.levelId,
      serverVersion: player.client.serverVersion,
      clientVersion: player.client.clientVersion,
      rpcHash: player.client.rpcHash,
      localPlayerId: player.client.localPlayerId,
      currentPlayerId: player.client.currentPlayerId,
      levelSummaryBytes: player.client.levelSummary?.length ?? 0,
      moving: player.client.moving,
      hasTransferAddress: player.client.hasTransferAddress,
      transferAddress: player.client.transferAddress,
      mergeState: player.client.mergeState,
      moveResult: player.client.moveResult
    }, 'player joined');
    // The client fills the JoinGame tail uint32 with the level it is joining
    // (`3526133726` in a normal join, equal to `levelId`). That is not a
    // failed move, so only an unexpected value is worth a warning.
    if (player.client.moveResult && player.client.moveResult !== player.levelId) {
      this.logger.warn?.({
        playerId: player.id,
        uuid: player.uuid.toString(),
        moveResult: player.client.moveResult,
        levelId: player.levelId
      }, 'client joined with an unexpected move result');
    } else if (player.client.moveResult) {
      this.logger.debug?.({
        playerId: player.id,
        moveResult: player.client.moveResult
      }, 'client joined carrying the destination level id');
    }

    return player;
  }
}
