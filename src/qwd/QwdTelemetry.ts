import { PlayerStatus } from '@that-sky/qwd-protocol'

export const TELEMETRY_INTERVAL_MS = 1_000
export const TELEMETRY_FULL_RESYNC_FRAMES = 30
export const TELEMETRY_FULL_RESYNC_MS = 10_000
export const TELEMETRY_PLAYER_KEEPALIVE_MS = 2_000

/**
 * Every player still physically inside the room, including one currently
 * MOVING. A MOVING session has not landed at the destination yet and remains
 * in this room's roster until it arrives or returns; omitting it from
 * telemetry made the manager's roster shrink during a migration and let the
 * planner choose a new target for the same group. The status field tells the
 * manager which of those players is a settled move candidate.
 */
const ACTIVE_STATUS: PlayerStatus = 'ACTIVE'
const MOVING_STATUS: PlayerStatus = 'MOVING'

function telemetryPlayers (players: any) {
  if (typeof players.list === 'function') return players.list()
  if (typeof players.listActive === 'function') return players.listActive()
  return []
}

export class QwdTelemetry {

  declare lastRoster: any;
  declare lastFullSeq: any;
  declare levels: any;
  declare lastSentAt: any;
  declare players: any;
  declare lastPublishedAt: any;
  declare seq: any;
  declare lastFullAt: any;
  declare lastSeqSent: any;
  declare publishTelemetry: any;
  declare now: any;
  constructor ({ players, levels, publishTelemetry, now = Date.now }: any) {
    this.players = players
    this.levels = levels
    this.publishTelemetry = publishTelemetry
    this.now = now
    this.seq = 0
    this.lastPublishedAt = -Infinity
    this.lastRoster = null
    this.lastSeqSent = 0
    this.lastFullSeq = 0
    this.lastFullAt = 0
    this.lastSentAt = new Map()
  }

  get version () { return this.seq }

  forceFull () {
    this.lastRoster = null
    this.lastPublishedAt = -Infinity
    this.publish()
  }

  /**
   * Push the next mirror revision now, ignoring the periodic interval.
   *
   * Joins and leaves should reach the manager within a frame, not on the next
   * tick; the interval stays as the coalescing floor for everything else.
   */
  pushNow () {
    this.lastPublishedAt = -Infinity
    return this.publish()
  }

  publish () {
    const now = this.now()
    if (now - this.lastPublishedAt < TELEMETRY_INTERVAL_MS) return false
    this.lastPublishedAt = now
    const active = telemetryPlayers(this.players)
    const authorities = new Map()
    if (this.levels) {
      for (const player of active) authorities.set(player.levelId, this.levels.getAuthority(player.levelId))
    }
    const players = active.map((player: any) => {
      const fields = player.playerDelta.decodedState?.fields
      const playerId = player.uuid.toString()
      const sessionId = player.session?.id
      const moving = typeof player.session?.isActive === 'function'
        ? !player.session.isActive()
        : false
      return {
        playerId,
        // The wire schema (protocol SessionId) is a non-empty string; the local
        // session counter is numeric, so it must be stringified here or the
        // manager rejects the whole snapshot/delta as invalid.
        sessionId: sessionId === undefined || sessionId === null ? undefined : String(sessionId),
        lvSeq: player.lvSeq,
        status: moving ? MOVING_STATUS : ACTIVE_STATUS,
        levelId: player.levelId,
        position: fields?.position ? [...fields.position] : undefined,
        velocity: fields?.move?.velocity ? Math.hypot(...fields.move.velocity) : undefined,
        stateAt: player.playerDelta.stats.lastReadAt ?? player.lastSeenAt,
        lastMoveAt: player.lastSeenAt,
        affinity: Object.fromEntries(affinityEdges(player, this.players)),
        // QWD host means the actual game level authority. A temporary mixed
        // room may therefore have one host per populated level.
        isHost: this.levels ? authorities.get(player.levelId) === player : false
      }
    })
    const seq = this.seq + 1
    const previous = this.lastRoster
    const current = new Map(players.map((player: any) => [player.playerId, player]))
    const canDelta = previous !== null && previous.size > 0 &&
      seq - this.lastFullSeq < TELEMETRY_FULL_RESYNC_FRAMES && now - this.lastFullAt < TELEMETRY_FULL_RESYNC_MS
    if (!canDelta) {
      if (this.publishTelemetry(players, seq) === false) {
        this.lastPublishedAt = -Infinity
        return false
      }
      this.seq = seq
      this.lastRoster = current
      this.lastFullSeq = seq
      this.lastFullAt = now
      this.lastSeqSent = seq
      this.lastSentAt = new Map(players.map((player: any) => [player.playerId, now]))
      return true
    }
    const changed: any[] = []
    for (const [playerId, player] of current) {
      const before = previous.get(playerId)
      if (!before || !sameTelemetry(before, player) || now - (this.lastSentAt.get(playerId) ?? 0) >= TELEMETRY_PLAYER_KEEPALIVE_MS) changed.push(player)
    }
    const removed = [...previous.keys()].filter(playerId => !current.has(playerId))
    if (changed.length === 0 && removed.length === 0) return true
    if (this.publishTelemetry(changed, seq, { kind: 'delta', baseSeq: this.lastSeqSent, removedPlayers: removed }) === false) {
      this.lastPublishedAt = -Infinity
      return false
    }
    this.seq = seq
    this.lastRoster = current
    this.lastSeqSent = seq
    for (const player of changed) this.lastSentAt.set(player.playerId, now)
    for (const playerId of removed) this.lastSentAt.delete(playerId)
    return true
  }
}

// Only receive-time UUID + session observations are authoritative. Resolving
// raw native ids later would turn id reuse into an unrelated hard bond.
function affinityEdges (player: any, players: any) {
  return (player.lastAffinity?.resolved ?? []).flatMap((entry: any) => {
    const peer = entry?.uuid ? players.getByUuid?.(entry.uuid) : undefined
    return peer && String(peer.session?.id) === String(entry.sessionId)
      ? [[entry.uuid, Math.max(0, Math.min(1, Number(entry.value) / 255))]] : []
  })
}

function sameTelemetry (a: any, b: any) {
  if (a.sessionId !== b.sessionId || a.lvSeq !== b.lvSeq || a.status !== b.status || a.levelId !== b.levelId || a.velocity !== b.velocity || a.isHost !== b.isHost) return false
  if (!a.position !== !b.position) return false
  if (a.position && b.position && a.position.some((value: any, index: any) => value !== b.position[index])) return false
  const keys = Object.keys(a.affinity ?? {})
  if (keys.length !== Object.keys(b.affinity ?? {}).length) return false
  return keys.every(key => b.affinity?.[key] === a.affinity[key])
}
