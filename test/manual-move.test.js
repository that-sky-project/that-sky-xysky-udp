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
import { createPlayerLifecycle } from '../src/runtime/playerLifecycle.ts'
import { dispatchQwdCommand } from '../src/runtime/QwdCommands.ts'
import { GameMsgType } from '../src/protocol/packets/shared/GameMsgPacket.ts'

/**
 * Manual migration on the source node.
 *
 * The source enforces affinity bonds and level composition for automatic moves,
 * because those decisions are made elsewhere and a split would be a surprise.
 * A `reason: 'manual'` commit is an operator instruction, so both are skipped;
 * everything that is physically true (the player exists, the group fits the
 * packet) is still enforced.
 */

const logger = { info () {}, warn () {}, debug () {}, error () {} }
const gauge = { set () {}, inc () {} }
const metrics = { onlinePlayers: gauge, connectedPeers: gauge, disconnects: gauge, packetErrors: gauge,
  packetBytes: gauge, packets: gauge, packetDuration: { startTimer: () => () => {} }, admissionRejections: gauge }
const uuid = value => ({ toString: () => value })

function fixture () {
  const events = []; const sent = []
  const players = new PlayerStore({ maxPlayers: 8 })
  const sessions = new ConnectionManager({ roomId: 'room' })
  const levels = new LevelStateStore({ roomId: 'room', logger })
  const broadcaster = { send (session, packet) { sent.push({ session, packet }); return 0 },
    broadcast () {} }
  const transport = { disconnect () {} }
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
  const context = () => ({ ...arguments, players, reservations, migrationRosters: migration, moveService: moves,
    telemetry: { version: 3 }, qwd: { publish () {} }, identity })
  return { players, sessions, levels, sent, events, reservations, migration, levelService, moves, joins, lifecycle,
    target, join, identity, context }
}

const commit = (f, data) => {
  const command = { cmd: 'move.commit', data: { moveId: 'tx', toRoomId: 'target',
    toRoomUuid: f.target.uuid, udpHost: '127.0.0.1', udpPort: 7777, ...data } }
  return dispatchQwdCommand(command, { ...f, moveService: f.moves, telemetry: { version: 3 },
    qwd: { publish () {} } })
}

const affinityOnce = (f, from, to) => {
  const messages = new GameMessageService({ players: f.players, levels: f.levels, broadcaster: f.sent,
    logger })
  messages.handle(from.session, { type: GameMsgType.Affinity, levelChangeCount: 1, complete: true,
    trailingBytes: 0, payloadBytes: Buffer.alloc(0), entries: [{ netPlayerId: to.id, value: 255 }] })
}

test('manual commit moves a bonded player on its own', t => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  affinityOnce(f, a, b)
  const before = f.sent.length
  const result = commit(f, { playerIds: ['a'], reason: 'manual' })
  assert.equal(result.code, 0)
  assert.deepEqual(result.data.movedPlayerIds, ['a'])
  assert.equal(f.sent.length, before + 1)
  assert.equal(a.session.state, ConnectionState.MOVING)
  // The bonded peer stays behind, which an automatic move would refuse.
  assert.equal(b.session.state, ConnectionState.ACTIVE)
})

test('manual commit still refuses to split a bonded pair automatically', t => {
  const f = fixture(); const a = f.join('a'); const b = f.join('b')
  affinityOnce(f, a, b)
  const before = f.sent.length
  const result = commit(f, { playerIds: ['a'], reason: 'merge' })
  assert.equal(result.code, 4009)
  assert.equal(result.data.message, 'bonded peer not included in move')
  assert.equal(f.sent.length, before)
  assert.equal(a.session.state, ConnectionState.ACTIVE)
})

test('manual commit moves a group spanning different levels', t => {
  const f = fixture()
  const a = f.join('a', { levelId: 10 })
  const b = f.join('b', { levelId: 11 })
  const result = commit(f, { playerIds: ['a', 'b'], reason: 'manual' })
  assert.equal(result.code, 0)
  assert.deepEqual(result.data.movedPlayerIds.sort(), ['a', 'b'])
  assert.equal(a.session.state, ConnectionState.MOVING)
  assert.equal(b.session.state, ConnectionState.MOVING)
})

test('automatic commit still refuses a group spanning different levels', t => {
  const f = fixture()
  f.join('a', { levelId: 10 })
  f.join('b', { levelId: 11 })
  const result = commit(f, { playerIds: ['a', 'b'], reason: 'merge' })
  assert.equal(result.code, 4090)
  assert.equal(result.data.message, 'move group spans different levels')
})

test('manual commit without an identity snapshot moves a player whose level moved on', t => {
  const f = fixture(); const a = f.join('a', { levelId: 10 })
  // No expectedParticipants: the operator override validates presence only.
  const result = commit(f, { playerIds: ['a'], reason: 'manual' })
  assert.equal(result.code, 0)
  assert.deepEqual(result.data.movedPlayerIds, ['a'])
  assert.equal(a.session.state, ConnectionState.MOVING)
})

test('manual commit still refuses a player who is not present', t => {
  const f = fixture()
  const result = commit(f, { playerIds: ['ghost'], reason: 'manual' })
  assert.equal(result.code, 4004)
  assert.equal(result.data.message, 'source player not found')
})

test('manual commit still refuses more players than one native move carries', t => {
  const f = fixture()
  const names = []
  for (let index = 0; index < 8; index += 1) names.push(f.join(`p${index}`).uuid.toString())
  // The manager batches to seven; an eight-player commit is a protocol error.
  const result = commit(f, { playerIds: names, reason: 'manual' })
  assert.equal(result.code, 4000)
})
