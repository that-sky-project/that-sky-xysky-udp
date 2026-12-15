import { PacketIds } from '../protocol/PacketIds.ts'

export function createPlayerLifecycle ({ identity, publish, sessions, players, levelService, transport,
  broadcaster, moveService, reservations, metrics, logger }: any) {
  const notifyLeft = (player: any) => {
    if (player.leaveNotified) return
    player.leaveNotified = true
    publish('player.leave', {
      roomId: identity.id,
      player: player.uuid.toString(),
      sessionId: player.session.id
    })
  }
  const finalizeSession = (session: any, reason = 'player_disconnected', { disconnect, removedPlayer, releaseAuthority = true }: any = {}) => {
    if (!session || session.finalized) return false
    session.finalized = true
    const ownsPeer = sessions.get(session.peerId) === session
    if (ownsPeer) sessions.remove(session.peerId, session)
    else session.close?.()
    const player = players?.removeBySession(session) ?? removedPlayer
    // disconnectNow does not emit an ENet disconnect event. Every explicit
    // cleanup must finish domain ownership here, including reused peer pointers.
    const attempt = (operation: any) => {
      try { operation() } catch (error) { logger?.warn({ err: error, sessionId: session.id, reason }, 'session cleanup step failed') }
    }
    if (player) {
      attempt(() => moveService?.forgetPlayerMoves(player, reason))
      if (releaseAuthority) attempt(() => levelService?.releaseAuthority(player, reason))
      attempt(() => notifyLeft(player))
      attempt(() => broadcaster.broadcast(
        { id: PacketIds.PlayerLeft, payload: { playerId: player.id, reason: 0 } },
        {
          playerOnly: true,
          includeMoving: true,
          onDeliver: (session: any) => session.rosterIds?.delete?.(player.id)
        }
      ))
    }
    metrics?.connectedPeers?.set(sessions.size)
    metrics?.onlinePlayers?.set(players?.size ?? 0)
    metrics?.disconnects?.inc({ reason })
    if (ownsPeer && disconnect) attempt(() => transport.disconnect(session.peerId, disconnect))
    return true
  }

  return {
    joined (player: any) {
      if (player.joinNotified) return
      player.joinNotified = true
      reservations.consume(player.uuid.toString())
      publish('player.join', {
        roomId: identity.id,
        player: player.uuid.toString(),
        sessionId: player.session.id,
        lvSeq: player.lvSeq,
        ...(player.levelId !== undefined ? { levelId: player.levelId } : {})
      })
    },
    notifyLeft,
    finalizeSession,
    evicted (player: any) {
      // JoinService already removed this player and released authority.
      finalizeSession(player.session, 'session_evicted', { disconnect: 'now', removedPlayer: player, releaseAuthority: false })
    }
  }
}
