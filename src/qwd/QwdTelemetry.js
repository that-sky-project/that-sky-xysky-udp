export const TELEMETRY_INTERVAL_MS = 1_000
export const TELEMETRY_FULL_RESYNC_FRAMES = 30
export const TELEMETRY_FULL_RESYNC_MS = 10_000
export const TELEMETRY_PLAYER_KEEPALIVE_MS = 2_000

export class QwdTelemetry {
  constructor ({ players, levels, publishTelemetry, now = Date.now }) {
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

  publish () {
    const now = this.now()
    if (now - this.lastPublishedAt < TELEMETRY_INTERVAL_MS) return false
    this.lastPublishedAt = now
    const active = this.players.listActive()
    const authorities = new Map()
    if (this.levels) {
      for (const player of active) authorities.set(player.levelId, this.levels.getAuthority(player.levelId))
    }
    // Live-resolution fallback map: physical occupancy (incl. MOVING peers) when
    // the store can list them, otherwise degrade to the active roster only.
    let livePeers = null
    const livePeerId = netPlayerId => {
      if (!livePeers) {
        const physical = typeof this.players.list === 'function' ? this.players.list() : active
        livePeers = new Map(physical.map(player => [player.id, player.uuid.toString()]))
      }
      return livePeers.get(netPlayerId)
    }
    const players = active.map(player => {
      const fields = player.playerDelta.decodedState?.fields
      const playerId = player.uuid.toString()
      return {
        playerId,
        sessionId: player.session?.id,
        lvSeq: player.lvSeq,
        status: 'ACTIVE',
        levelId: player.levelId,
        position: fields?.position ? [...fields.position] : undefined,
        velocity: fields?.move?.velocity ? Math.hypot(...fields.move.velocity) : undefined,
        stateAt: player.playerDelta.stats.lastReadAt ?? player.lastSeenAt,
        lastMoveAt: player.lastSeenAt,
        affinity: Object.fromEntries(affinityEdges(player, this.players, livePeerId)),
        // QWD host means the actual game level authority. A temporary mixed
        // room may therefore have one host per populated level.
        isHost: this.levels ? authorities.get(player.levelId) === player : false
      }
    })
    const seq = this.seq + 1
    const previous = this.lastRoster
    const current = new Map(players.map(player => [player.playerId, player]))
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
      this.lastSentAt = new Map(players.map(player => [player.playerId, now]))
      return true
    }
    const changed = []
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

// Publish frozen receive-time bonds when present; only legacy state without a
// resolved list still resolves netPlayerIds live through the physical roster.
function affinityEdges (player, players, livePeerId) {
  const resolved = player.lastAffinity?.resolved
  if (Array.isArray(resolved)) {
    return resolved.flatMap(entry => {
      const peer = entry?.uuid ? players.getByUuid?.(entry.uuid) : undefined
      return peer && String(peer.session?.id) === String(entry.sessionId)
        ? [[entry.uuid, Math.max(0, Math.min(1, Number(entry.value) / 255))]] : []
    })
  }
  return (player.lastAffinity?.entries ?? []).flatMap(entry => {
    const peerId = livePeerId(entry.netPlayerId)
    return peerId ? [[peerId, Math.max(0, Math.min(1, Number(entry.value) / 255))]] : []
  })
}

function sameTelemetry (a, b) {
  if (a.sessionId !== b.sessionId || a.lvSeq !== b.lvSeq || a.status !== b.status || a.levelId !== b.levelId || a.velocity !== b.velocity || a.isHost !== b.isHost) return false
  if (!a.position !== !b.position) return false
  if (a.position && b.position && a.position.some((value, index) => value !== b.position[index])) return false
  const keys = Object.keys(a.affinity ?? {})
  if (keys.length !== Object.keys(b.affinity ?? {}).length) return false
  return keys.every(key => b.affinity?.[key] === a.affinity[key])
}
