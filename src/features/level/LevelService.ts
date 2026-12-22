import { PacketIds } from '../../protocol/PacketIds.ts';
import { ConnectionState } from '../../connection/states.ts';
import { activePlayers, activePlayersInLevel } from '../../domain/playerQueries.ts';
import { selectAuthorityCandidate } from '../../domain/authorityCandidates.ts';

const DEFAULT_PENDING_RESET_TTL_MS = 30_000;

export class LevelService {

  declare logger: any;
  declare levels: any;
  declare players: any;
  declare pendingResetTtlMs: any;
  declare pendingLevelResets: any;
  declare broadcaster: any;
  declare now: any;
  declare onLevelChanged?: () => void;
  constructor({
    players,
    levels,
    broadcaster,
    logger,
    onLevelChanged,
    pendingResetTtlMs = DEFAULT_PENDING_RESET_TTL_MS,
    now = Date.now
  }: any) {
    this.players = players;
    this.levels = levels;
    this.broadcaster = broadcaster;
    this.logger = logger;
    this.onLevelChanged = onLevelChanged;
    this.pendingResetTtlMs = pendingResetTtlMs;
    this.now = now;
    this.pendingLevelResets = new Map();
  }

  changeLevel(session: any, payload: any) {
    const player = this.players.getBySession(session);
    if (!player) {
      return;
    }

    const oldLevelId = player.levelId;
    const incomingGeneration = Number.isFinite(payload.levelChangeCount) ? (Math.trunc(payload.levelChangeCount) & 0xff) : undefined;
    if (incomingGeneration !== undefined) {
      const advance = (incomingGeneration - player.lvSeq + 256) & 0xff;
      // Half-range u8 serial arithmetic: 255 -> 0 is new, 0 -> 255 is stale.
      // Equal generation may initialize a joined level, never change its identity.
      if (advance >= 128 || (advance === 0 && oldLevelId !== payload.levelId)) return false;
    }
    const oldGeneration = player.lvSeq;
    const wasReady = player.levelReady;
    const changedLevel = oldLevelId !== payload.levelId;
    if (changedLevel) {
      this.levels.clearAuthorityPenalty?.(oldLevelId, player);
    }
    player.changeLevel(payload.levelId, payload.netVersion, payload.levelChangeCount);

    if (changedLevel) {
      if (this.levels.getAuthority(oldLevelId) === player) {
        this.levels.revokeAuthority(oldLevelId, { reason: 'authority_left_level' });
      }
      // Every departure checks emptiness, even if the authority was already
      // absent or stale. Remaining players retain the cached level data.
      this.rebalanceAuthority(oldLevelId);
    }

    let authority = this.levels.getAuthority(player.levelId);
    const generationChanged = player.lvSeq !== oldGeneration;
    if (!authority) {
      authority = this.rebalanceAuthority(player.levelId, 'level_update_no_authority').authority;
    }
    if (authority && (!wasReady || changedLevel || generationChanged)) {
      this.levels.syncAuthority(player.levelId, player);
    }

    if (!changedLevel) {
      return;
    }

    this.onLevelChanged?.();
    const changedLevelPacket = {
      id: PacketIds.PlayerChangedLevel,
      payload: { playerId: player.id, levelId: player.levelId }
    };
    for (const target of this._activePlayers()) {
      if (target.session !== session) {
        this.broadcaster.send(target.session, changedLevelPacket);
      }
    }

    this.logger.debug({
      playerId: player.id,
      oldLevelId,
      levelId: player.levelId,
      authorityPlayerId: authority?.id
    }, 'player changed level');
  }

  releaseAuthority(player: any, reason = 'player_disconnected') {
    if (!player) {
      return { authority: undefined };
    }

    const levelId = player.levelId;
    this.levels.clearAuthorityPenalty?.(levelId, player);
    if (this.levels.getAuthority(levelId) === player) {
      this.levels.revokeAuthority(levelId, { reason });
    }

    return this.rebalanceAuthority(levelId);
  }

  rebalanceAuthority(levelId: any, reason = 'level_rebalance') {
    const current = this.levels.getAuthority(levelId);
    const players = this._activeInLevel(levelId);
    this.levels.pruneAuthorityCandidatePenalties?.(levelId, players);

    if (players.length > 0) {
      this.pendingLevelResets.delete(levelId);
    }

    if (
      current &&
      players.includes(current) &&
      !this.levels.isAuthorityCandidatePenalized?.(levelId, current)
    ) {
      return { authority: current };
    }

    const previousAuthorityPlayerId = current?.id;
    const next = selectAuthorityCandidate(this.levels, levelId, players);
    if (next) {
      this.levels.setAuthority(levelId, next, {
        previousAuthorityPlayerId,
        reason: current ? 'authority_left_level' : reason
      });
      return { authority: next };
    }

    if (players.length === 0) {
      if (this._movingInLevel(levelId).length > 0) {
        this.deferLevelReset(levelId, reason);
      } else {
        this.pendingLevelResets.delete(levelId);
        this.levels.reset?.(levelId, { reason: 'level_empty' });
      }
    }
    return { authority: undefined };
  }

  deferLevelReset(levelId: any, reason = 'level_empty') {
    const deadline = this.now() + this.pendingResetTtlMs;
    this.pendingLevelResets.set(levelId, deadline);
    this.logger?.debug?.({ levelId, deadline, reason }, 'level data retained while players are MOVING');
    return deadline;
  }

  expirePendingLevelResets(now = this.now()) {
    let expired = 0;
    for (const [levelId, deadline] of this.pendingLevelResets) {
      if (deadline > now) continue;
      this.pendingLevelResets.delete(levelId);
      if (this._activeInLevel(levelId).length > 0) continue;
      if (this._movingInLevel(levelId).length > 0) {
        this.deferLevelReset(levelId, 'level_empty_after_move');
        continue;
      }
      this.levels.reset?.(levelId, { reason: 'level_empty_after_move' });
      expired += 1;
    }
    return expired;
  }

  _movingInLevel(levelId: any) {
    const players = typeof this.players.listInLevel === 'function'
      ? this.players.listInLevel(levelId)
      : [];
    return players.filter((player: any) => {
      const session = player.session;
      if (!session || session.closed) return false;
      return typeof session.state === 'string'
        ? session.state === ConnectionState.MOVING
        : false;
    });
  }

  _activeInLevel(levelId: any) {
    return activePlayersInLevel(this.players, levelId);
  }

  _activePlayers() {
    return activePlayers(this.players);
  }

}
