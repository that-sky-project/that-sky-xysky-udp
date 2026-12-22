import assert from 'node:assert/strict'
import test from 'node:test'
import { ConnectionSession, ConnectionState } from '../src/connection/ConnectionSession.ts'
import { handlePing } from '../src/connection/handlers/handlePing.ts'
import { NetTimeService } from '../src/connection/NetTimeService.ts'
import { loadConfig } from '../src/config/index.ts'
import { PlayerStore } from '../src/domain/PlayerStore.ts'
import { encodePlayerState } from '../src/protocol/types/PlayerState.ts'
import { GameMessageService } from '../src/features/gamemsg/GameMessageService.ts'
import { PacketIds } from '../src/protocol/PacketIds.ts'
import { GameMsgType } from '../src/protocol/packets/shared/GameMsgPacket.ts'
import { SnapshotReader } from '../src/protocol/snapshot/SnapshotReader.ts'
import { SnapshotWriter } from '../src/protocol/snapshot/SnapshotWriter.ts'
import { PLAYER_STATE_MAX_BYTES } from '../src/protocol/snapshot/constants.ts'
import { RoomTick } from '../src/runtime/RoomTick.ts'
import { createRoomApplication } from '../src/runtime/composition.ts'

const { PlayerStateDelta, SnapshotAck } = GameMsgType
const { NetTimePong, GameMsg } = PacketIds
const noop = () => {}
function room(size = 2) {
  const players = new PlayerStore()
  const peers = Array.from({ length: size }, (_, index) => {
    const session = new ConnectionSession({ peerId: index + 1, roomId: 1 })
    session.transition(ConnectionState.PENDING)
    const player = players.add({ session, uuid: String(index), levelId: 1, levelChangeCount: index + 1 })
    session.attachPlayer(player)
    session.transition(ConnectionState.ACTIVE)
    return player
  })
  for (const { session } of peers) session.rosterIds = new Set(peers.map(p => p.id))
  const sent = [], warnings = []
  const logger = { debug: noop, warn: x => warnings.push(x), error: x => { throw x.err } }
  const broadcaster = { send(session, packet) { sent.push({ session, ...packet }); return 0 } }
  let time = 1800000000
  const netTime = new NetTimeService({ broadcaster, logger, clock: () => time })
  const messages = new GameMessageService({ players, broadcaster, logger })
  messages.syncLevelData = noop
  const tick = new RoomTick({ players, sessions: { size }, netTime, gameMessageService: messages,
    metrics: { connectedPeers: { set: noop }, onlinePlayers: { set: noop } },
    migrationRosters: { expire: noop }, reservations: { expire: noop },
    moveService: { expireStuckMoves: noop }, telemetry: { publish: noop } })
  return { peers, messages, tick, broadcaster, logger, warnings, sent,
    advance: elapsed => { time += elapsed },
    ping: (player, requestId) => handlePing(player.session, { requestId }, { netTime }),
    to: player => sent.filter(e => e.session === player.session) }
}
const message = (type, b, player) => ({ type, levelChangeCount: player.lvSeq,
  snapshot: { sequence: b[0], base: b[1], checksum: b[2] }, payload: b.subarray(3) })
const read = (reader, p) => reader.read({ ...p.snapshot, payload: p.payload })
const order = packets => packets.map(e => e.id === GameMsg ? e.payload.type : e.id)

test('Pongs preserve request IDs, share a send time and precede the snapshot and its ACK', () => {
  const f = room(), [a, b] = f.peers
  f.ping(a, 65535); f.advance(0.03125); f.ping(b, 9); f.ping(a, 0); f.advance(0.0625)
  const raw = encodePlayerState({ fields: { move: { velocity: [6, 0, 0] } } })
  f.messages.handle(a.session, message(PlayerStateDelta, new SnapshotWriter().write(raw), a))
  f.messages.handle(b.session, message(PlayerStateDelta, new SnapshotWriter().write(raw), b))
  assert.equal(f.sent.length, 0)
  f.tick.tick()
  assert.deepEqual(order(f.to(a)), [NetTimePong, NetTimePong, PlayerStateDelta, SnapshotAck])
  assert.deepEqual(order(f.to(b)), [NetTimePong, PlayerStateDelta, SnapshotAck])
  assert.deepEqual(f.to(a).slice(0, 2).map(p => p.payload), [
    { requestId: 65535, serverTime: 1800000000, offset: 0.09375 },
    { requestId: 0, serverTime: 1800000000.03125, offset: 0.0625 }
  ])
  assert.equal(f.to(b)[0].payload.requestId, 9)
  for (const { payload } of f.sent.filter(p => p.id === NetTimePong)) {
    assert.equal(payload.serverTime + payload.offset, 1800000000.09375)
  }
  assert.equal(f.to(a).at(-1).payload.playerAckSeq, 2)
  assert.equal(f.to(b).at(-1).payload.playerAckSeq, 2)
  f.sent.length = 0
  f.tick.tick()
  assert.deepEqual(order(f.to(a)), [SnapshotAck])
  assert.deepEqual(order(f.to(b)), [SnapshotAck])
})

test('pending pings are bounded and never survive a move or a closed session', () => {
  const f = room(), [a, b] = f.peers
  for (let id = 0; id < 40; id++) f.ping(a, id)
  f.advance(0.125)
  f.tick.syncSnapshots()
  assert.deepEqual(f.to(a).filter(e => e.id === NetTimePong).map(e => e.payload.requestId),
    Array.from({ length: 16 }, (_, i) => i + 24))
  f.sent.length = 0
  f.ping(a, 41); f.ping(b, 42)
  a.session.transition(ConnectionState.MOVING); b.session.close()
  f.tick.syncSnapshots()
  assert.equal(f.sent.length, 0)
  a.session.transition(ConnectionState.ACTIVE)
  f.tick.syncSnapshots()
  assert.deepEqual(order(f.sent), [SnapshotAck])
  assert.equal(b.session.pendingPings.length, 0)
})

test('a failed Pong or ACK does not stop delivery to other sessions', () => {
  const f = room(), [a, b] = f.peers
  const send = f.broadcaster.send
  f.broadcaster.send = (session, packet) => {
    if (session === a.session && packet.id === NetTimePong) throw new Error('Pong failed')
    if (session === a.session && packet.payload.type === SnapshotAck) return -1
    return send(session, packet)
  }
  f.ping(a, 5); f.ping(b, 6); f.tick.syncSnapshots()
  assert.deepEqual(order(f.to(a)), [])
  assert.deepEqual(order(f.to(b)), [NetTimePong, SnapshotAck])
  assert.equal(f.warnings.length, 2)
})

test('room tick defaults to 10 Hz; an override never schedules snapshots on both loops', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
  for (const [settings, expected] of [[{}, 35], [{ snapshot_interval_ms: 175 }, 20], [{ tick_rate: 20 }, 70]]) {
    const config = loadConfig({ room: settings })
    const metric = { set: noop, inc: noop }
    const logger = { debug: noop, info: noop, warn: noop, error: x => { throw x.err } }
    const app = createRoomApplication({ config, logger, metrics: { connectedPeers: metric, onlinePlayers: metric } })
    const sent = []
    let maintenanceRuns = 0
    app.transport.start = noop
    app.transport.send = (peerId, wire) => { sent.push({ peerId, wire }); return 0 }
    app.qwd.start = noop
    app.tick.telemetry.publish = () => { maintenanceRuns++ }
    await app.start()
    try {
      const sessions = []
      for (let i = 0; i < 2; i++) {
        const session = app.sessions.add(i + 3)
        session.transition(ConnectionState.PENDING)
        const player = app.players.add({ session, uuid: `peer-${i}`, levelId: 1 })
        session.attachPlayer(player)
        session.transition(ConnectionState.ACTIVE)
        sessions.push({ session, player })
      }
      for (const { session } of sessions) session.rosterIds = new Set(sessions.map(x => x.player.id))
      const sources = sessions.map(({ session, player }, i) => ({ session, player, writer: new SnapshotWriter(),
        raw: encodePlayerState({ fields: { position: [i, 0, 0] } }) }))
      const upload = () => {
        for (const { session, player, writer, raw } of sources) {
          app.peerHandler.dispatcher.dispatch(session, { id: GameMsg,
            payload: message(PlayerStateDelta, writer.write(raw), player) })
        }
      }
      upload()
      app.peerHandler.dispatcher.dispatch(sessions[0].session, { id: PacketIds.NetTimePing, payload: { requestId: 1234 } })
      assert.equal(sent.length, 0)
      for (let i = 1; i <= 140; i++) {
        t.mock.timers.tick(25)
        if (i % 40 === 0) upload()
      }
      assert.equal(maintenanceRuns, (settings.tick_rate ?? 10) * 3.5)
      assert.equal(sent[0].peerId, sessions[0].session.peerId)
      assert.equal(sent[0].wire[0], NetTimePong)
      assert.equal(sent[0].wire.readUInt16LE(3), 1234)
      assert.equal(sent.filter(({ wire }) => wire[0] === NetTimePong).length, 1)
      for (const { session } of sessions) {
        const own = sent.filter(({ peerId, wire }) => peerId === session.peerId && wire[0] === GameMsg)
          .map(({ wire }) => wire)
        assert.deepEqual(own.map(b => b[3]), Array.from({ length: expected }, () => [PlayerStateDelta, SnapshotAck]).flat())
        const frames = own.filter(b => b[3] === PlayerStateDelta)
        const saveSequences = frames.filter(b => b[6] !== 0).map(b => b[6])
        assert.deepEqual(saveSequences, Array.from({ length: Math.ceil(expected / 10) }, (_, i) => i + 2))
        const reader = new SnapshotReader()
        for (const frame of frames) assert(reader.read(frame.subarray(6)).ok)
      }
      for (const session of app.sessions.list()) {
        app.players.removeBySession(session)
        app.sessions.remove(session.peerId, session)
      }
    } finally {
      await app.stop()
    }
    t.mock.timers.tick(1000)
    assert.equal(sent.length, expected * 4 + 1)
  }
})

test('a slow moving source is not reapplied between uploads; identity, late join and resync are independent', () => {
  const f = room(3), [source, first, late] = f.peers
  late.session.rosterIds.delete(source.id)
  const a = new SnapshotReader(), b = new SnapshotReader(), writer = new SnapshotWriter()
  const raw = encodePlayerState({ fields: { move: { velocity: [6, 0, 0] } } })
  const upload = () => f.messages.handle(source.session, message(PlayerStateDelta, writer.write(raw), source))
  const round = ([expectedFirst, firstSequence], [expectedLate, lateSequence]) => {
    f.sent.length = 0
    f.tick.syncSnapshots()
    for (const [target, reader, expected, sequence] of [[first, a, expectedFirst, firstSequence], [late, b, expectedLate, lateSequence]]) {
      const packets = f.to(target)
      assert.deepEqual(order(packets), expected ? [PlayerStateDelta, SnapshotAck] : [SnapshotAck])
      assert.equal(packets.at(-1).payload.playerAckSeq, 1)
      if (expected) {
        const frame = read(reader, packets[0].payload)
        assert.equal(frame.ok, true)
        if (frame.ack) target.playerDelta.ack(frame.ack)
        assert.equal(frame.data[0], source.id)
        assert.deepEqual(frame.data.subarray(5), raw)
      }
      assert.equal(reader.latestSequence(), sequence)
    }
  }
  upload()
  round([true, 2], [false, 1])
  late.session.rosterIds.add(source.id)
  round([false, 2], [true, 2])
  round([false, 2], [false, 2])
  first.playerDelta.resyncRequired = true
  round([true, 3], [false, 2])
  upload()
  round([true, 3], [true, 2])
})

test('ACK-only rounds do not advance the main snapshot keyframe cadence', () => {
  const f = room(), [source, target] = f.peers
  const input = new SnapshotWriter(), output = new SnapshotReader()
  const raw = encodePlayerState({ fields: { move: { velocity: [6, 0, 0] } } })
  for (let i = 0; i <= 10; i++) {
    f.messages.handle(source.session, message(PlayerStateDelta, input.write(raw), source))
    f.sent.length = 0
    f.tick.syncSnapshots()
    const packets = f.to(target)
    assert.deepEqual(order(packets), [PlayerStateDelta, SnapshotAck])
    const frame = read(output, packets[0].payload)
    assert.equal(frame.ok, true)
    assert.equal(frame.ack, i === 0 ? 2 : i === 10 ? 3 : 0)
    if (frame.ack) target.playerDelta.ack(frame.ack)
    for (let gap = 0; gap < 2; gap++) {
      f.sent.length = 0
      f.tick.syncSnapshots()
      assert.deepEqual(order(f.to(target)), [SnapshotAck])
    }
  }
})

test('a missing input base does not advertise a reset to sequence 1 after successful saves', () => {
  const f = room(1), [player] = f.peers
  const writer = new SnapshotWriter({ keyframeInterval: 1 })
  for (let i = 0; i < 3; i++) f.messages.handle(player.session, message(PlayerStateDelta, writer.write(Buffer.alloc(128, i)), player))
  const missing = message(PlayerStateDelta, writer.write(Buffer.alloc(128)), player)
  missing.snapshot.base = 250
  f.messages.handle(player.session, missing)
  f.tick.syncSnapshots()
  assert.equal(f.sent.at(-1).payload.playerAckSeq, 4)
  assert.equal(f.sent.at(-1).payload.levelAckSeq, 1)
})

test('split batches use roster order, save only the main frame and send one ACK per recipient', () => {
  const f = room(8), observer = f.peers[0]
  const ids = f.peers.map(p => p.id).reverse()
  observer.session.rosterIds = new Set(ids)
  const reader = new SnapshotReader()
  for (const player of f.peers) {
    player.playerDelta.rawState = Buffer.alloc(PLAYER_STATE_MAX_BYTES, player.id)
    player.playerDelta.lastSampleAt = Date.now()
  }
  for (let i = 0; i < 22; i++) {
    f.sent.length = 0
    f.tick.syncSnapshots()
    const packets = f.to(observer)
    assert.deepEqual(order(packets), [PlayerStateDelta, PlayerStateDelta, SnapshotAck])
    const [main, extra] = packets.map(e => e.payload)
    assert.equal(!!main.snapshot.sequence, i % 10 === 0)
    assert.equal(extra.snapshot.sequence, 0)
    assert.equal(main.snapshot.base, reader.latestSequence())
    assert.equal(extra.snapshot.base, main.snapshot.base)
    const actual = []
    for (const p of [main, extra]) {
      const frame = read(reader, p)
      assert.equal(frame.ok, true)
      for (let at = 0; at < frame.data.length; at += PLAYER_STATE_MAX_BYTES + 5) {
        assert.equal(frame.data.readUInt32LE(at + 1), PLAYER_STATE_MAX_BYTES)
        actual.push(frame.data[at])
      }
    }
    assert.deepEqual(actual, ids.slice(0, -1))
    observer.playerDelta.ack(reader.latestSequence())
  }
})

test('late ACKs cannot roll back a wrapped baseline or acknowledge newer pending saves', () => {
  const writer = new SnapshotWriter({ keyframeInterval: 1 }), reader = new SnapshotReader()
  for (let i = 0; i < 520; i++) {
    const data = Buffer.from([i & 255, i >>> 8])
    const bytes = writer.write(data)
    assert.deepEqual(reader.read(bytes).data, data)
    assert.notEqual(bytes[0], 0)
    if (i % 2 === 0) continue
    assert.equal(writer.ack((bytes[0] === 1 ? 255 : bytes[0] - 1)), true)
    assert.equal(writer.pendingAckSeq, bytes[0])
    assert.equal(writer.ack(bytes[0]), true)
    assert.equal(writer.pendingAckSeq, null)
    assert.equal(writer.ack(bytes[1]), false)
  }
})

test('window exhaustion advances the raw sequence and does not reuse the initial base', () => {
  const w = new SnapshotWriter({ keyframeInterval: 1 }), r = new SnapshotReader()
  for (let i = 0; i < 15; i++) assert(r.read(w.write(Buffer.from([i]))).ok)
  const raw = w.write(Buffer.from([99]))
  assert.equal(raw[1], 0)
  assert.equal(raw[0], 17)
  assert.equal(w.ack(1), false)
  assert.equal(w.ack(16), false)
  assert.deepEqual(r.read(raw).data, Buffer.from([99]))
  assert.equal(w.ack(17), true)
  assert.deepEqual(r.read(w.write(Buffer.from([100]))).data, Buffer.from([100]))
})

test('raw fallback for expanded data retires the previous base on both ends', () => {
  const w = new SnapshotWriter({ maxFrameLength: 9 }), r = new SnapshotReader()
  const first = w.write(Buffer.alloc(6, 1))
  assert(r.read(first).ok)
  w.ack(first[0])
  const next = Buffer.from([1, 0, 1, 0, 1, 0])
  const raw = w.write(next)
  assert.equal(raw[1], 0)
  assert.deepEqual(r.read(raw).data, next)
  assert.equal(w.ack(first[0]), false)
  const delta = w.write(next)
  assert.equal(delta[1], raw[0])
  assert.deepEqual(r.read(delta).data, next)
})
