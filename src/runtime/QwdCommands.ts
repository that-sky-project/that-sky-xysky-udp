import { ErrorCode, fail, ok } from '../qwd/errorCodes.ts'
import { ALLOCATION_RESERVATION_TTL_MS } from '../qwd/RoomReservations.ts'
import { MAX_MOVE_GROUP } from '@that-sky/qwd-protocol'
import { TgcUuid } from '../protocol/types/TgcUuid.ts'
import { destinationUuid } from './destinationUuid.ts'

const validLease = (data: any) => data?.ttlMs === undefined || (Number.isInteger(data.ttlMs) && data.ttlMs > 0 && data.ttlMs <= 120_000)
const validToken = (data: any) => data?.reservationToken === undefined || (typeof data.reservationToken === 'string' && data.reservationToken.length > 0 && data.reservationToken.length <= 256)
const roomMatches = (data: any, context: any) => data?.roomId === undefined || String(data.roomId) === String(context.identity.id)
const facts = (context: any) => context.reservations.facts(context.telemetry.version)
// Bonds are frozen as uuids at receive time (value/255 >= 0.9) and are never
// waived by MOVING/churn states: a move must carry every bonded peer that is
// still physically connected in this room, or it is rejected before MoveGame.
const BONDED_AFFINITY = 0.9
const liveBondEntries = (player: any, players: any) => (player.lastAffinity?.resolved ?? []).filter((entry: any) => {
  if (!entry?.uuid || Number(entry.value) / 255 < BONDED_AFFINITY) return false
  const peer = players.getByUuid(entry.uuid)
  return peer !== undefined && String(peer.session.id) === String(entry.sessionId)
})
const bondedPeerConflict = (group: any, players: any) => {
  const moving = new Set(group.map((player: any) => player.uuid.toString()))
  const physical = players.list()
  const byUuid = new Map<string, any>()
  for (const player of physical) byUuid.set(player.uuid.toString(), player)
  for (const player of physical) {
    const playerId = player.uuid.toString()
    for (const entry of liveBondEntries(player, players)) {
      // Either direction establishes the same hard component. If exactly one
      // endpoint is selected, the source would split a live bond. A bond only
      // applies between players on the same level: a stale cross-level
      // affinity ("hand-holding" before a map change) must not block.
      if (moving.has(playerId) === moving.has(entry.uuid)) continue
      const peer = byUuid.get(entry.uuid)
      if (peer?.levelId !== undefined && player.levelId !== peer.levelId) continue
      const outgoing = moving.has(playerId)
      const describe = (member: any) => member === undefined ? undefined : { levelId: member.levelId, lvSeq: member.lvSeq }
      return {
        playerId: outgoing ? playerId : entry.uuid,
        bondedPeerId: outgoing ? entry.uuid : playerId,
        bondObserved: {
          player: describe(outgoing ? player : peer),
          peer: describe(outgoing ? peer : player),
          affinityByte: entry.value,
          affinityAt: player.lastAffinity?.updatedAt,
          observedFrom: outgoing ? 'player' : 'peer',
        },
      }
    }
  }
  return undefined
}
const ack = (context: any, reservationId: any, extra: Record<string, any> = {}) => {
  const reservation = context.reservations.get(reservationId)
  return ok({ accepted: true, reservationId, reservationToken: reservation?.reservationToken,
    expiresAt: reservation?.expiresAt, ...facts(context), ...extra })
}
const reservationValidation = (data: any, context: any) => {
  if (!validLease(data) || !validToken(data) || !roomMatches(data, context)) return fail(ErrorCode.BAD_REQUEST, 'invalid reservation identity or lease')
}

const roomReserve = {
  validate (data: any, context: any) {
    return reservationValidation(data, context) ??
      (!data?.roomId || !String(data?.playerId ?? '') ? fail(ErrorCode.BAD_REQUEST, 'invalid room reservation') : undefined)
  },
  handle (command: any, context: any) {
    const data = command.data
    const playerId = String(data.playerId)
    const existingId = context.reservations.findByPlayer(playerId)
    if (existingId) {
      if (!context.reservations.matchesToken(existingId, data.reservationToken)) return fail(ErrorCode.CONFLICT, 'reservation owner conflicts')
      context.reservations.renew(existingId, data.ttlMs ?? ALLOCATION_RESERVATION_TTL_MS)
      return ack(context, existingId, { slots: 1, idempotent: true })
    }
    if (context.players.getByUuid(playerId)) return fail(ErrorCode.CONFLICT, 'player already physically present', facts(context))
    if (!context.reservations.hasCapacity(1)) return fail(ErrorCode.NO_CAPACITY, 'room capacity reserved', facts(context))
    const reservationId = data.moveId ? String(data.moveId) : `allocation-${playerId}-${Date.now()}`
    if (context.reservations.get(reservationId)) return fail(ErrorCode.CONFLICT, 'reservation identity conflicts')
    context.reservations.create(reservationId, [playerId], data.ttlMs ?? ALLOCATION_RESERVATION_TTL_MS, { ...data, kind: 'allocation' })
    return ack(context, reservationId, { slots: 1, moveId: data.moveId })
  }
}

const movePrepare = {
  validate (data: any, context: any) {
    const invalid = reservationValidation(data, context)
    if (invalid) return invalid
    if (!String(data?.moveId ?? '') || !Array.isArray(data?.playerIds) || !data.playerIds.length || data.playerIds.length > MAX_MOVE_GROUP ||
      data.playerIds.some((id: any) => !String(id ?? '')) || new Set(data.playerIds.map(String)).size !== data.playerIds.length ||
      (data.expectedVersion !== undefined && (!Number.isInteger(data.expectedVersion) || data.expectedVersion < 0))) {
      return fail(ErrorCode.BAD_REQUEST, 'invalid move prepare')
    }
  },
  handle (command: any, context: any) {
    const data = command.data
    const moveId = String(data.moveId)
    const playerIds = data.playerIds.map(String)
    const existing = context.reservations.get(moveId)
    if (existing) {
      if (existing.playerIds.size !== playerIds.length || !playerIds.every((id: any) => existing.playerIds.has(id)) ||
        !context.reservations.matchesToken(moveId, data.reservationToken)) return fail(ErrorCode.CONFLICT, 'move reservation conflicts')
      context.reservations.renew(moveId, data.ttlMs)
      return ack(context, moveId, { moveId, slots: playerIds.length, idempotent: true })
    }
    if (playerIds.some((id: any) => context.reservations.findByPlayer(id) || context.players.getByUuid(id))) {
      return fail(ErrorCode.CONFLICT, 'participant already present or reserved', facts(context))
    }
    if (!context.reservations.hasCapacity(playerIds.length)) return fail(ErrorCode.NO_CAPACITY, 'room capacity reserved', facts(context))
    if (data.expectedVersion !== undefined && context.telemetry.version - data.expectedVersion > 3) {
      return fail(ErrorCode.STALE_PLAN, 'room state advanced past the plan', { expectedVersion: data.expectedVersion, currentVersion: context.telemetry.version, ...facts(context) })
    }
    context.reservations.create(moveId, playerIds, data.ttlMs, { ...data, kind: 'move' })
    return ack(context, moveId, { moveId, slots: playerIds.length })
  }
}

const moveCancel = {
  validate (data: any, context: any) {
    return reservationValidation(data, context) ?? (!String(data?.moveId ?? '') ? fail(ErrorCode.BAD_REQUEST, 'missing move identity') : undefined)
  },
  handle (command: any, context: any) {
    const data = command.data
    const moveId = String(data.moveId)
    if (context.reservations.get(moveId) && !context.reservations.matchesToken(moveId, data.reservationToken)) {
      return fail(ErrorCode.CONFLICT, 'reservation owner conflicts')
    }
    context.reservations.cancel(moveId)
    context.migrationRosters?.cancelReservation?.(moveId)
    return ok({ accepted: true, moveId, reservationToken: data.reservationToken, ...facts(context) })
  }
}

const moveCommit = {
  validate (data: any, context: any) {
    const ids = data?.playerIds ?? (data?.playerId ? [data.playerId] : [])
    if (!roomMatches(data, context) || !validToken(data) || typeof data?.udpHost !== 'string' || !data.udpHost ||
      !Number.isInteger(data.udpPort) || data.udpPort < 1 || data.udpPort > 65535 ||
      !Array.isArray(ids) || !ids.length || ids.length > MAX_MOVE_GROUP || new Set(ids.map(String)).size !== ids.length) {
      return fail(ErrorCode.BAD_REQUEST, 'invalid move destination or group')
    }
    if (data.expiresAt !== undefined && (!Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now())) {
      return fail(ErrorCode.STALE_PLAN, 'move delivery deadline expired or invalid')
    }
    if (data.expectedParticipants !== undefined && (!Array.isArray(data.expectedParticipants) ||
      data.expectedParticipants.length !== ids.length || new Set(data.expectedParticipants.map((item: any) => String(item?.playerId))).size !== ids.length ||
      data.expectedParticipants.some((item: any) => !item || !ids.map(String).includes(String(item.playerId)) || item.sessionId === undefined ||
        !Number.isInteger(item.levelId) || !Number.isInteger(item.lvSeq) || item.lvSeq < 0 || item.lvSeq > 255))) {
      return fail(ErrorCode.BAD_REQUEST, 'invalid expected participants')
    }
  },
  handle (command: any, context: any) {
    const data = command.data
    const ids = data.playerIds ?? [data.playerId]
    const group: any[] = []
    for (const id of ids) {
      const player = context.players.getByUuid(String(id)) ?? context.players.getById(Number(id))
      if (!player) return fail(ErrorCode.NOT_FOUND, 'source player not found', { playerId: id })
      const expected = data.expectedParticipants?.find((item: any) => String(item.playerId) === String(id))
      if (expected && (String(expected.sessionId) !== String(player.session.id) || expected.levelId !== player.levelId || expected.lvSeq !== player.lvSeq)) {
        return fail(ErrorCode.STALE_PLAN, 'source participant changed', { playerId: id, expected, actual: {
          playerId: player.uuid.toString(), sessionId: player.session.id, levelId: player.levelId, lvSeq: player.lvSeq } })
      }
      group.push(player)
    }
    // An operator override carries the operator's own decision: affinity bonds
    // and level composition are planner policy, and a manual move is not
    // blocked by either. Automatic reasons still enforce both.
    const manual = data.reason === 'manual'
    if (!manual && group.some(player => player.levelId !== group[0].levelId)) {
      return fail(ErrorCode.STALE_PLAN, 'move group spans different levels')
    }
    if (!manual) {
      const bonded = bondedPeerConflict(group, context.players)
      if (bonded) return fail(ErrorCode.CONFLICT, 'bonded peer not included in move', {
        ...bonded,
        bondObserved: { ...bonded.bondObserved, roomVersion: context.telemetry?.version, at: Date.now() }
      })
    }
    const toRoomUuid = TgcUuid.isText(data.toRoomUuid) ? data.toRoomUuid : destinationUuid(data.toRoomId)
    if (!toRoomUuid) return fail(ErrorCode.BAD_REQUEST, 'invalid destination room uuid', { toRoomId: data.toRoomId })
    const target = { id: data.toRoomId, uuid: toRoomUuid,
      address: { host: data.udpHost, port: data.udpPort, toApi () { return { host: this.host, port: this.port } } } }
    const result = context.moveService.movePlayersAtomic(group, target, { moveId: data.moveId, reservationToken: data.reservationToken })
    // Protocol move.result: phase is one of source_ack | source_commit, and the
    // reason is optional so a successful commit omits it.
    context.qwd.publish('move.result', {
      roomId: context.identity.id,
      moveId: data.moveId,
      phase: 'source_commit',
      accepted: result.accepted,
      movedPlayerIds: result.movedPlayerIds ?? [],
      failedPlayerIds: result.failedPlayerIds ?? [],
      ...(result.accepted ? {} : { reason: String(result.reason ?? 'source_rejected').slice(0, 128) })
    })
    return result.accepted ? ok(result) : { code: ErrorCode.CONFLICT, data: result }
  }
}

const roomSync = {
  validate (data: any, context: any) { if (!roomMatches(data, context)) return fail(ErrorCode.BAD_REQUEST, 'room identity conflicts') },
  handle (command: any, context: any) { context.telemetry.forceFull(); return ok(facts(context)) }
}

/**
 * Forced resynchronisation after the manager detected a broken mirror chain.
 *
 * The node answers by emitting a fresh snapshot on its own sequence; the ack
 * only confirms the request was taken.
 */
const roomResync = {
  validate (data: any, context: any) { if (!roomMatches(data, context)) return fail(ErrorCode.BAD_REQUEST, 'room identity conflicts') },
  handle (command: any, context: any) { context.telemetry.forceFull(); return ok(facts(context)) }
}
export const QWD_COMMANDS = new Map(Object.entries({
  'room.reserve': roomReserve, 'room.sync': roomSync, 'room.resync': roomResync,
  'move.prepare': movePrepare, 'move.renew': movePrepare, 'move.cancel': moveCancel,
  'move.commit': moveCommit, 'player.redirect': moveCommit
}))
export function dispatchQwdCommand (command: any, context: any) {
  const commandType = QWD_COMMANDS.get(command?.cmd)
  if (!commandType) return fail(ErrorCode.BAD_REQUEST, 'unsupported command')
  const rejected = commandType.validate?.(command.data, context)
  return rejected ?? commandType.handle(command, context)
}
