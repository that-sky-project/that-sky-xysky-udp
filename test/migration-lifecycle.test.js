import test from 'node:test'
import assert from 'node:assert/strict'
import { PlayerStore } from '../src/domain/PlayerStore.ts'
import { LevelStateStore } from '../src/domain/LevelStateStore.ts'
import { ConnectionManager } from '../src/connection/ConnectionManager.ts'
import { ConnectionState } from '../src/connection/states.ts'
import { JoinService } from '../src/features/join/JoinService.ts'
import { MoveService } from '../src/features/move/MoveService.ts'
import { LevelService } from '../src/features/level/LevelService.ts'
import { GameMessageService } from '../src/features/gamemsg/GameMessageService.ts'
import { RoomReservations } from '../src/qwd/RoomReservations.ts'
import { MigrationRosters } from '../src/qwd/MigrationRosters.ts'
import { QwdTelemetry } from '../src/qwd/QwdTelemetry.ts'
import { createPlayerLifecycle } from '../src/runtime/playerLifecycle.ts'
import { PeerEventHandler } from '../src/runtime/PeerEventHandler.ts'
import { dispatchQwdCommand } from '../src/runtime/QwdCommands.ts'
import { GameMsgType } from '../src/protocol/packets/shared/GameMsgPacket.ts'
import { PacketIds } from '../src/protocol/PacketIds.ts'

const logger = { info () {}, warn () {}, debug () {}, error () {} }
const gauge = { set () {}, inc () {} }
const metrics = { onlinePlayers: gauge, connectedPeers: gauge, disconnects: gauge, packetErrors: gauge,
  packetBytes: gauge, packets: gauge, packetDuration: { startTimer: () => () => {} }, admissionRejections: gauge }
const uuid = value => ({ toString: () => value })
function fixture () {
  const events = []; const sent = []; const left = []; const disconnected = []
  const players = new PlayerStore({ maxPlayers: 8 }); const sessions = new ConnectionManager({ roomId: 'room' })
  const levels = new LevelStateStore({ roomId: 'room', logger })
  const broadcaster = { send (session, packet) { sent.push({ session, packet }); return 0 },
    broadcast (packet) { if (packet.id === PacketIds.PlayerLeft) left.push(packet) } }
  const transport = { disconnect: (...args) => disconnected.push(args) }
  const publish = (event, data) => events.push({ event, data })
  const identity = { id: 'room' }
  const reservations = new RoomReservations({ players, identity, publish })
  const migration = new MigrationRosters({ players, reservations, logger })
  const levelService = new LevelService({ players, levels, broadcaster, logger })
  const moves = new MoveService({ players, broadcaster, transport, levelService, logger })
  const lifecycle = createPlayerLifecycle({ identity, publish, players, levels, levelService, sessions, transport,
    broadcaster, moveService: moves, reservations, metrics })
  const joins = new JoinService({ players, levels, levelService, broadcaster, logger, metrics, reservations,
    migration, onPlayerJoined: lifecycle.joined, onEvict: lifecycle.evicted })
  moves.finalizeSession = lifecycle.finalizeSession
  const target = { id: 'target', uuid: '00000000-0000-0000-0000-000000000001',
    address: { host: '127.0.0.1', port: 7777, toApi () { return { host: this.host, port: this.port } } } }
  let nextPeer = 1
  function join (name, extra = {}) {
    const session = sessions.add(nextPeer++); session.transition(ConnectionState.PENDING)
    return joins.join(session, { uuid: uuid(name), levelId: 10, levelChangeCount: 1, ...extra })
  }
  return { players, sessions, levels, sent, left, disconnected, broadcaster, transport, events, reservations,
    migration, levelService, moves, joins, lifecycle, target, join, identity }
}

const messages = f => new GameMessageService({ players: f.players, levels: f.levels, broadcaster: f.broadcaster, logger })
const affinityMsg = (entries, levelChangeCount = 1) => ({ type: GameMsgType.Affinity, levelChangeCount,
  entries, complete: true, trailingBytes: 0, payloadBytes: Buffer.alloc(0) })
const telemetryProbe = f => {
  let now = 1000
  const frames = []
  const telemetry = new QwdTelemetry({ players: f.players, levels: f.levels, now: () => now,
    publishTelemetry: (players, seq, framing) => { frames.push({ players, seq, framing }); return true } })
  return { frames, advance: ms => { now += ms }, publish: () => { now += 1000; telemetry.publish() },
    full: () => telemetry.forceFull() }
}
const commitContext = f => ({ ...f, moveService: f.moves, telemetry: { version: 3 }, qwd: { publish () {} } })
const commit = (f, data) => dispatchQwdCommand({ cmd: 'move.commit', data: { moveId: 'tx', toRoomId: 'target',
  toRoomUuid: f.target.uuid, udpHost: '127.0.0.1', udpPort: 7777, ...data } }, commitContext(f))

test('ordinary joins cannot steal prepared slots; reserved arrivals convert outstanding capacity once', () => {
  const f = fixture(); f.join('host'); f.reservations.create('move', ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
  assert.throws(() => f.join('intruder'), error => error.code === 'NO_CAPACITY')
  assert.equal(f.players.size, 1)
  for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) {
    const player = f.join(name)
    assert.equal(player.session.state, ConnectionState.ACTIVE)
    assert.equal(f.players.size + f.reservations.reservedSlots(), 8)
  }
  assert.equal(f.events.filter(entry => entry.event === 'move.completed').length, 1)
  assert.equal(f.reservations.size, 0)
  assert.throws(() => f.join('full'), error => error.code === 'NO_CAPACITY')
})

test('ordinary friend/direct arrivals remain allowed in genuinely spare unreserved capacity', () => {
  const f = fixture(); f.join('host'); f.reservations.create('move', ['a', 'b'])
  f.join('friend'); assert.equal(f.players.size, 2); assert.equal(f.reservations.reservedSlots(), 2)
})

test('negative ENet EnterGame send rolls back admission and preserves reservation', () => {
  const f = fixture(); f.reservations.create('move', ['a', 'b'])
  f.broadcaster.send = () => -1
  assert.throws(() => f.join('a', { moving: true, move: { players: [uuid('a'), uuid('b')] } }), /send|queue/i)
  assert.equal(f.players.size, 0); assert.equal(f.reservations.reservedSlots(), 2)
  assert.equal(f.events.length, 0)
  f.broadcaster.send = () => 0
  f.join('a', { moving: true, move: { players: [uuid('a'), uuid('b')] } })
  f.join('b', { moving: true, move: { players: [uuid('a'), uuid('b')] } })
  assert.equal(f.events.filter(entry => entry.event === 'move.completed').length, 1)
})

test('expired roster rebuild reuses already live UUID net IDs', () => {
  const f = fixture(); const group = [uuid('a'), uuid('b')]
  const a = f.join('a', { moving: true, move: { players: group } })
  f.migration.expire(Date.now() + 100_000); f.reservations.expire(Date.now() + 100_000)
  const b = f.join('b', { moving: true, move: { players: group } })
  const roster = f.sent.at(-1).packet.payload.players
  assert.equal(roster.find(entry => entry.uuid.toString() === 'a').netId, a.id)
  assert.notEqual(a.id, b.id)
})

test('native companion-only join rosters include self internally and reuse reciprocal arrivals', () => {
  const f = fixture()
  const a = f.join('a', { moving: true, move: { players: [uuid('b')] } })
  const first = f.sent.at(-1).packet.payload.players
  assert.equal(first.length, 2)
  assert.equal(first.find(entry => entry.uuid.toString() === 'a').netId, a.id)
  const reservedB = first.find(entry => entry.uuid.toString() === 'b').netId
  assert.equal(f.reservations.reservedSlots(), 1)
  const b = f.join('b', { moving: true, move: { players: [uuid('a')] } })
  assert.equal(b.id, reservedB)
  assert.equal(f.players.size, 2)
  assert.equal(f.migration.size, 0)
  assert.equal(f.reservations.reservedSlots(), 0)
})

test('seven companions plus self fit eight room slots without widening the wire roster bound', () => {
  const f = fixture()
  const group = Array.from({ length: 8 }, (_, index) => `member-${index}`)
  const first = f.join(group[0], { moving: true, move: { players: group.slice(1).map(uuid) } })
  const advertised = new Map(f.sent.at(-1).packet.payload.players.map(entry => [entry.uuid.toString(), entry.netId]))
  assert.equal(advertised.size, 8)
  assert.equal(advertised.get(group[0]), first.id)
  for (const name of group.slice(1)) {
    const current = f.join(name, { moving: true, move: { players: group.filter(other => other !== name).map(uuid) } })
    assert.equal(current.id, advertised.get(name))
  }
  assert.equal(f.players.size, 8)
  assert.equal(f.reservations.reservedSlots(), 0)
  assert.equal(f.migration.size, 0)
  const invalid = fixture()
  assert.throws(() => invalid.join('a', { moving: true, move: { players: [uuid('b'), uuid('b')] } }), /invalid migration roster/)
  assert.throws(() => invalid.join('a', { moving: true, move: { players: group.map(uuid) } }), /invalid migration roster/)
  assert.equal(invalid.players.size, 0)
})

test('all-member move preflight refuses silent subset dragging and negative sends', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b'); b.session.transition(ConnectionState.MOVING)
  const before = f.sent.length
  assert.equal(f.moves.movePlayersAtomic([a, b], f.target).accepted, false)
  assert.equal(f.sent.length, before); assert.equal(a.session.state, ConnectionState.ACTIVE)
  b.session.transition(ConnectionState.ACTIVE); f.broadcaster.send = () => -1
  assert.equal(f.moves.movePlayersAtomic([a, b], f.target).accepted, false)
  assert.equal(f.moves.listPending().length, 0); assert.equal(a.session.state, ConnectionState.ACTIVE)
})

test('source success ACK keeps cleanup deadline; timeout recovers the session without kicking it', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  // QWD transaction result is reported to the manager; timeout must revert a
  // MOVING source back to ACTIVE with CancelMove instead of kicking the client.
  const reports = []
  f.moves.onMoveResult = (move, accepted) => reports.push({ move, accepted })
  assert.equal(f.moves.movePlayersAtomic([a], f.target, { moveId: 'tx' }).accepted, true)
  assert.equal(a.session.state, ConnectionState.MOVING)
  f.moves.handleMoveResult(a.session, { result: 0 }); f.moves.handleMoveResult(a.session, { result: 0 })
  assert.equal(f.moves.listPending().length, 1)
  assert.equal(reports.length, 1); assert.equal(reports[0].accepted, true)
  f.moves.expireStuckMoves(Date.now() + 20_001)
  assert.equal(f.players.size, 2, 'both players stay connected after a stuck move timeout')
  assert.equal(a.session.state, ConnectionState.ACTIVE)
  assert.equal(f.reservations.findByPlayer('a'), undefined)
  assert.ok(f.sent.some(entry => entry.session === a.session && entry.packet.id === PacketIds.CancelMove))
  assert.equal(f.disconnected.length, 0, 'timeout recovery must not disconnect the client')
  assert.equal(reports.length, 2); assert.equal(reports[1].accepted, false)
  assert.equal(reports[1].move.recovery, 'timeout')
  assert.equal(f.players.getByUuid('b'), b)
  // Explicit finalization still cleans the domain exactly once.
  f.lifecycle.finalizeSession(a.session, 'duplicate', { disconnect: 'now' })
  assert.equal(f.events.filter(entry => entry.event === 'player.leave').length, 1)
  assert.equal(f.left.length, 1); assert.equal(f.moves.listPending().length, 0)
})

test('late old-session move result/finalization cannot remove reused pointer replacement', () => {
  const f = fixture(); const a = f.join('a'); f.moves.movePlayersAtomic([a], f.target, { moveId: 'tx' })
  const old = a.session
  const replacement = f.sessions.add(old.peerId); replacement.transition(ConnectionState.PENDING)
  const current = f.joins.join(replacement, { uuid: uuid('a'), levelId: 10, levelChangeCount: 2 })
  f.moves.handleMoveResult(old, { result: 1 }); f.lifecycle.finalizeSession(old, 'late', { disconnect: 'now' })
  assert.equal(f.players.getByUuid('a'), current); assert.equal(f.sessions.get(old.peerId), replacement)
  assert.equal(current.session.state, ConnectionState.ACTIVE)
  assert.equal(f.disconnected.length, 0, 'never disconnect a recycled pointer belonging to another session')
})

test('u8 level generations reject stale/equal conflicting levels, accept wrap and duplicate init', () => {
  const f = fixture(); const a = f.join('a', { levelChangeCount: 254 })
  const levelChanges = []
  f.levelService.onLevelChanged = () => { levelChanges.push([a.levelId, a.lvSeq]) }
  f.levelService.changeLevel(a.session, { levelId: 10, levelChangeCount: 254 })
  assert.equal(a.levelReady, true)
  f.levelService.changeLevel(a.session, { levelId: 11, levelChangeCount: 255 })
  f.levelService.changeLevel(a.session, { levelId: 12, levelChangeCount: 0 })
  const version = f.levels.getAuthorityVersion(12)
  f.levelService.changeLevel(a.session, { levelId: 99, levelChangeCount: 255 })
  f.levelService.changeLevel(a.session, { levelId: 99, levelChangeCount: 0 })
  assert.equal(a.levelId, 12); assert.equal(a.lvSeq, 0)
  assert.equal(f.levels.getAuthorityVersion(12), version)
  assert.deepEqual(levelChanges, [[11, 255], [12, 0]])
})

test('commit expected participant session/level/generation guard fails before sending', () => {
  const f = fixture(); const a = f.join('a'); const before = f.sent.length
  const context = { ...f, moveService: f.moves, telemetry: { version: 3 }, qwd: { publish () {} } }
  for (const wrong of [{ sessionId: 'replaced' }, { levelId: 11 }, { lvSeq: 2 }]) {
    const result = dispatchQwdCommand({ cmd: 'move.commit', data: { moveId: 'tx', toRoomId: 'target',
      toRoomUuid: f.target.uuid, udpHost: '127.0.0.1', udpPort: 7777, playerIds: ['a'],
      expectedParticipants: [{ playerId: 'a', sessionId: a.session.id, levelId: 10, lvSeq: 1, ...wrong }] } }, context)
    assert.equal(result.code, 4090)
  }
  assert.equal(f.sent.length, before)
})

test('reservation ACK validates leases, physical MOVING occupancy, token ownership and room.sync', () => {
  const f = fixture(); const a = f.join('a'); a.session.transition(ConnectionState.MOVING)
  let syncs = 0
  const context = { ...f, moveService: f.moves, telemetry: { version: 7, forceFull () { syncs++ } }, qwd: { publish () {} } }
  const command = { cmd: 'move.prepare', data: { moveId: 'tx', reservationToken: 'owner', playerIds: ['b', 'c'], ttlMs: 35_000 } }
  const result = dispatchQwdCommand(command, context)
  assert.equal(result.code, 0); assert.equal(result.data.capacity, 8); assert.equal(result.data.physicalPlayers, 1)
  assert.equal(result.data.activePlayers, 0); assert.equal(result.data.reservedSlots, 2); assert.equal(result.data.version, 7)
  assert.ok(Number.isFinite(result.data.expiresAt))
  assert.equal(dispatchQwdCommand({ cmd: 'move.cancel', data: { moveId: 'tx', reservationToken: 'wrong' } }, context).code, 4009)
  assert.equal(f.reservations.size, 1)
  assert.equal(dispatchQwdCommand({ ...command, data: { ...command.data, ttlMs: NaN } }, context).code, 4000)
  assert.equal(dispatchQwdCommand({ cmd: 'room.sync', data: {} }, context).code, 0); assert.equal(syncs, 1)
})

test('full-room join business rejection does not increment bad packets or warning flood', () => {
  const f = fixture(); for (let i = 0; i < 8; i++) f.join(`p${i}`)
  let warnings = 0
  const handler = new PeerEventHandler({ config: { maxPeers: 32, maxPacketBytes: 100, badPacketLimit: 3 }, ...f,
    moveService: f.moves, metrics, logger: { ...logger, warn () { warnings++ } },
    codec: { decodeClient: () => ({ id: PacketIds.JoinGame, token: 1, name: 'JoinGame', payload: { uuid: uuid('full') } }) },
    dispatcher: { dispatch: (session, packet) => f.joins.join(session, packet.payload) },
    finalizeSession: f.lifecycle.finalizeSession })
  handler.onConnect(90); const session = f.sessions.get(90)
  for (let i = 0; i < 100; i++) handler.onMessage(90, Buffer.alloc(6))
  assert.equal(session.badPackets, 0); assert.equal(session.closed, true)
  assert.equal(f.sessions.get(90), undefined); assert.ok(warnings <= 1)
})

test('affinity bonds freeze at receive: recycled native ids cannot reattribute telemetry edges', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  assert.equal(a.lastAffinity.type, GameMsgType.Affinity); assert.equal(a.lastAffinity.complete, true)
  assert.deepEqual(a.lastAffinity.entries, [{ netPlayerId: b.id, value: 255 }])
  assert.deepEqual(a.lastAffinity.resolved, [{ uuid: 'b', sessionId: String(b.session.id), value: 255 }])
  f.lifecycle.finalizeSession(b.session, 'left', { disconnect: 'now' })
  const replacement = f.sessions.add(909); replacement.transition(ConnectionState.PENDING)
  const recycled = f.players.add({ session: replacement, uuid: uuid('c'), levelId: 10, levelChangeCount: 1, id: b.id })
  replacement.transition(ConnectionState.ACTIVE)
  assert.equal(recycled.id, b.id, 'native id 2 now belongs to a different uuid')
  const t = telemetryProbe(f); t.full()
  const entry = t.frames.at(-1).players.find(player => player.playerId === 'a')
  assert.deepEqual(entry.affinity, {}, 'the frozen edge is bound to the departed session, not the recycled native id')
})

test('a bonded peer moving out stays in the telemetry roster with MOVING status and keeps the frozen edge', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  b.session.transition(ConnectionState.MOVING)
  const t = telemetryProbe(f); t.full()
  const entries = t.frames.at(-1).players
  assert.deepEqual(entries.find(player => player.playerId === 'a').affinity, { b: 1 })
  const moving = entries.find(player => player.playerId === 'b')
  assert.ok(moving, 'the MOVING player is still physically in this room and must stay visible to the manager')
  assert.equal(moving.status, 'MOVING')
  assert.equal(entries.find(player => player.playerId === 'a').status, 'ACTIVE')
})

test('move.commit refuses to split a bonded pair before any MoveGame is sent', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  const before = f.sent.length
  const result = commit(f, { playerIds: ['a'] })
  assert.equal(result.code, 4009)
  assert.equal(result.data.message, 'bonded peer not included in move')
  assert.equal(result.data.playerId, 'a'); assert.equal(result.data.bondedPeerId, 'b')
  assert.deepEqual(result.data.bondObserved, {
    player: { levelId: 10, lvSeq: 1 }, peer: { levelId: 10, lvSeq: 1 },
    affinityByte: 255, affinityAt: result.data.bondObserved.affinityAt, observedFrom: 'player', roomVersion: 3, at: result.data.bondObserved.at,
  })
  assert.ok(result.data.bondObserved.at >= result.data.bondObserved.affinityAt)
  assert.equal(f.sent.length, before)
  assert.equal(a.session.state, ConnectionState.ACTIVE)
  assert.equal(f.moves.listPending().length, 0)
})

test('a stale hard-bond edge does not block an isolated cross-level player', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  f.levelService.changeLevel(b.session, { levelId: 11, levelChangeCount: 2 })
  assert.equal(b.levelId, 11); assert.equal(b.lvSeq, 2)
  const result = commit(f, { playerIds: ['a'] })
  assert.equal(result.code, 0)
  assert.deepEqual(result.data.movedPlayerIds, ['a'])
})

test('a bond to a MOVING peer is never waived by the churn state', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  b.session.transition(ConnectionState.MOVING)
  const before = f.sent.length
  assert.equal(commit(f, { playerIds: ['a'] }).code, 4009)
  assert.equal(f.sent.length, before); assert.equal(f.moves.listPending().length, 0)
})

test('move.commit carries the complete bonded pair atomically', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  messages(f).handle(b.session, affinityMsg([{ netPlayerId: a.id, value: 255 }]))
  const before = f.sent.length
  const result = commit(f, { playerIds: ['a', 'b'] })
  assert.equal(result.code, 0); assert.equal(result.data.accepted, true)
  assert.deepEqual(result.data.movedPlayerIds, ['a', 'b'])
  assert.equal(f.sent.length, before + 2)
  assert.equal(a.session.state, ConnectionState.MOVING); assert.equal(b.session.state, ConnectionState.MOVING)
})

test('a bond to a peer that already left the room no longer blocks a solo move', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  f.lifecycle.finalizeSession(b.session, 'left', { disconnect: 'now' })
  const result = commit(f, { playerIds: ['a'] })
  assert.equal(result.code, 0); assert.deepEqual(result.data.movedPlayerIds, ['a'])
  assert.equal(a.session.state, ConnectionState.MOVING)
})

test('affinity below the bond threshold never blocks a solo move', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 229 }]))
  assert.equal(commit(f, { playerIds: ['a'] }).code, 0)
})

test('player.redirect enforces the same bond completeness before redirecting', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 230 }]))
  const before = f.sent.length
  const result = dispatchQwdCommand({ cmd: 'player.redirect', data: { moveId: 'tx', toRoomId: 'target',
    toRoomUuid: f.target.uuid, udpHost: '127.0.0.1', udpPort: 7777, playerId: 'a' } }, commitContext(f))
  assert.equal(result.code, 4009)
  assert.equal(result.data.playerId, 'a'); assert.equal(result.data.bondedPeerId, 'b')
  assert.equal(f.sent.length, before)
  assert.equal(a.session.state, ConnectionState.ACTIVE)
  assert.equal(f.moves.listPending().length, 0)
})

test('reverse-only bond from an unselected peer also blocks move.commit and player.redirect', () => {
  for (const cmd of ['move.commit', 'player.redirect']) {
    const f = fixture(); const a = f.join('a'); const b = f.join('b')
    messages(f).handle(b.session, affinityMsg([{ netPlayerId: a.id, value: 255 }]))
    const before = f.sent.length
    const data = { moveId: 'tx', toRoomId: 'target', toRoomUuid: f.target.uuid,
      udpHost: '127.0.0.1', udpPort: 7777, ...(cmd === 'move.commit' ? { playerIds: ['a'] } : { playerId: 'a' }) }
    const result = dispatchQwdCommand({ cmd, data }, commitContext(f))
    assert.equal(result.code, 4009, cmd)
    assert.deepEqual([result.data.playerId, result.data.bondedPeerId], ['a', 'b'])
    assert.equal(f.sent.length, before)
  }
})

test('same uuid replacement session does not inherit a frozen hard bond', () => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  messages(f).handle(a.session, affinityMsg([{ netPlayerId: b.id, value: 255 }]))
  f.lifecycle.finalizeSession(b.session, 'left', { disconnect: 'now' })
  const replacement = f.join('b')
  assert.notEqual(String(replacement.session.id), a.lastAffinity.resolved[0].sessionId)
  assert.equal(commit(f, { playerIds: ['a'] }).code, 0)
})

test('failed telemetry send preserves the committed baseline and retries the same full sequence', () => {
  const f = fixture(); f.join('a')
  let now = 1000; let attempts = 0; const frames = []
  const telemetry = new QwdTelemetry({ players: f.players, levels: f.levels, now: () => now,
    publishTelemetry: (players, seq, framing) => { attempts++; frames.push({ players, seq, framing }); return attempts > 1 } })
  assert.equal(telemetry.publish(), false)
  assert.equal(telemetry.version, 0)
  now += 1
  assert.equal(telemetry.publish(), true)
  assert.deepEqual(frames.map(frame => [frame.seq, frame.framing]), [[1, undefined], [1, undefined]])
  assert.equal(telemetry.version, 1)
})

test('telemetry reports the actual level authority and hands it over after revocation', () => {
  const f = fixture()
  const first = f.join('first'); const second = f.join('second'); const third = f.join('third')
  f.levels.setAuthority(10, first)
  const t = telemetryProbe(f); t.full()
  let entries = t.frames.at(-1).players
  assert.ok(entries.every(player => typeof player.isHost === 'boolean'))
  assert.deepEqual(entries.map(player => [player.playerId, player.isHost]),
    [['first', true], ['second', false], ['third', false]])
  f.levels.setAuthority(10, second, { reason: 'test handover' })
  t.publish()
  assert.equal(t.frames.at(-1).framing?.kind, 'delta')
  assert.equal(t.frames.at(-1).players.find(player => player.playerId === 'second').isHost, true)
  assert.equal(t.frames.at(-1).players.find(player => player.playerId === 'first').isHost, false)
  f.lifecycle.finalizeSession(first.session, 'old-host-left', { disconnect: 'now' })
  t.full()
  entries = t.frames.at(-1).players
  assert.deepEqual(entries.map(player => [player.playerId, player.isHost]),
    [['second', true], ['third', false]])
})

test('telemetry never late-resolves raw affinity native ids', () => {
  const peer = { id: 2, uuid: { toString: () => 'b' }, session: { id: 9, isActive: () => true },
    lvSeq: 1, levelId: 10, lastSeenAt: 0, playerDelta: { decodedState: null, stats: {} } }
  const source = { id: 1, uuid: { toString: () => 'a' }, session: { id: 8, isActive: () => true },
    lvSeq: 1, levelId: 10, lastSeenAt: 0, playerDelta: { decodedState: null, stats: {} },
    lastAffinity: { type: 7, entries: [{ netPlayerId: 2, value: 128 }], complete: true, trailingBytes: 0, bytes: 0, updatedAt: 0 } }
  const frames = []
  const telemetry = new QwdTelemetry({ players: { listActive: () => [source, peer] }, now: () => 0,
    publishTelemetry: (players, seq, framing) => frames.push({ players, seq, framing }) })
  telemetry.publish()
  assert.deepEqual(frames[0].players[0].affinity, {}, 'raw net ids cannot become authoritative edges')
  assert.deepEqual(frames[0].players.map(player => player.isHost), [false, false])
})

test('telemetry includes physically present MOVING sessions with MOVING status', () => {
  const source = { id: 1, uuid: { toString: () => 'a' }, session: { id: 8, isActive: () => true },
    lvSeq: 1, levelId: 10, lastSeenAt: 0, playerDelta: { decodedState: null, stats: {} },
    lastAffinity: { type: 7, entries: [{ netPlayerId: 2, value: 255 }], resolved: [{ uuid: 'b', sessionId: '9', value: 255 }], complete: true, trailingBytes: 0, bytes: 0, updatedAt: 0 } }
  const movingPeer = { id: 2, uuid: { toString: () => 'b' }, session: { id: 9, isActive: () => false },
    lvSeq: 1, levelId: 10, lastSeenAt: 0, playerDelta: { decodedState: null, stats: {} } }
  const frames = []
  const telemetry = new QwdTelemetry({ players: { list: () => [source, movingPeer], listActive: () => [source], getByUuid: id => id === 'b' ? movingPeer : source },
    now: () => 0, publishTelemetry: (players, seq, framing) => frames.push({ players, seq, framing }) })
  telemetry.publish()
  assert.deepEqual(frames[0].players.map(player => player.playerId), ['a', 'b'])
  assert.deepEqual(frames[0].players.map(player => player.status), ['ACTIVE', 'MOVING'])
  assert.deepEqual(frames[0].players[0].affinity, { b: 1 })
})
