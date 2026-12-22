import test from 'node:test'
import assert from 'node:assert/strict'
import { PlayerStore } from '../src/domain/PlayerStore.ts'
import { LevelStateStore } from '../src/domain/LevelStateStore.ts'
import { GameMessageService } from '../src/features/gamemsg/GameMessageService.ts'
import { GameMsgType } from '../src/protocol/packets/shared/GameMsgPacket.ts'
import { PacketIds } from '../src/protocol/PacketIds.ts'
import { SnapshotReader } from '../src/protocol/snapshot/SnapshotReader.ts'
import { SnapshotWriter } from '../src/protocol/snapshot/SnapshotWriter.ts'
import { decodePlayerState, encodePlayerState } from '../src/protocol/types/PlayerState.ts'
import { PLAYER_STATE_MAX_BYTES, SNAPSHOT_MAX_DATA_BYTES } from '../src/protocol/snapshot/constants.ts'
import { rpcTap } from '../src/features/rpc/RpcTap.ts'

const logger = { warn () {}, info () {}, debug () {} }
function fixture () {
  const players = new PlayerStore()
  const levels = new LevelStateStore({ roomId: 'room', logger })
  const sent = []
  const broadcaster = { send (session, packet) { sent.push({ session, packet }); return 0 } }
  const service = new GameMessageService({ players, levels, broadcaster, logger })
  function add (id, levelId, lvSeq = 1) {
    const session = { id: `session-${id}`, isActive: () => true, rosterIds: new Set() }
    const player = players.add({ session, uuid: { toString: () => `uuid-${id}` }, levelId, levelChangeCount: lvSeq })
    session.player = player
    const ids = players.list().map(current => current.id)
    for (const current of players.list()) {
      current.session.rosterIds.clear()
      for (const peerId of ids) current.session.rosterIds.add(peerId)
    }
    return player
  }
  return { players, levels, sent, broadcaster, service, add }
}
function upload (raw, type = GameMsgType.PlayerStateDelta, generation = 1) {
  const buffer = new SnapshotWriter().write(raw)
  return { type, levelChangeCount: generation,
    snapshot: { sequence: buffer[0], base: buffer[1], checksum: buffer[2] }, payload: buffer.subarray(3) }
}
function stateEntries (buffer) {
  const result = []
  let offset = 0
  while (offset < buffer.length) {
    const id = buffer[offset]
    const length = buffer.readUInt32LE(offset + 1)
    result.push({ id, raw: buffer.subarray(offset + 5, offset + 5 + length) })
    offset += 5 + length
  }
  assert.equal(offset, buffer.length)
  return result
}

test('stale generations are rejected before touch and ordinary forwarding', () => {
  const f = fixture(), source = f.add('a', 1, 9)
  let touches = 0
  source.touch = () => touches++
  f.service.handle(source.session, { type: GameMsgType.Critters, levelChangeCount: 8, payloadBytes: Buffer.from([1]) })
  assert.equal(touches, 0)
  assert.equal(source.lastOpaqueGameMsg, undefined)
  assert.equal(f.sent.length, 0)
})

test('opaque relay is level-scoped, excludes source and stamps recipient generation', () => {
  const f = fixture(), source = f.add('a', 1, 2), target = f.add('b', 1, 8)
  f.add('c', 2, 3)
  const bytes = Buffer.from([7, 8, 9])
  f.service.handle(source.session, { type: GameMsgType.MusicSync, levelChangeCount: 2, payloadBytes: bytes })
  assert.equal(f.sent.length, 1)
  assert.equal(f.sent[0].session, target.session)
  assert.equal(f.sent[0].packet.payload.levelChangeCount, 8)
  assert.equal(f.sent[0].packet.payload.sourcePlayer, source.id)
  assert.deepEqual(f.sent[0].packet.payload.payloadBytes, bytes)
})

test('one roster batch per tick keeps recent samples across levels without echoing the source', () => {
  const f = fixture(), source = f.add('a', 1), target = f.add('b', 2, 7)
  const raw = Buffer.from([1, 2, 3, 4])
  f.service.handle(source.session, upload(raw))
  const reader = new SnapshotReader()
  for (let index = 0; index < 3; index++) {
    f.sent.length = 0
    f.service.syncPlayerStates()
    assert.equal(f.sent.length, 1)
    const [entry] = f.sent
    assert.equal(entry.session, target.session)
    assert.equal(entry.packet.payload.levelChangeCount, 7)
    const frame = reader.read({ ...entry.packet.payload.snapshot, payload: entry.packet.payload.payload })
    assert.equal(frame.ok, true)
    assert.deepEqual(stateEntries(frame.data), [{ id: source.id, raw }])
  }
})

test('batching across callbacks preserves the latest sample, carry links and per-peer ACKs', async () => {
  const f = fixture(), carrier = f.add('a', 1), rider = f.add('b', 1), observer = f.add('c', 1, 7)
  const writer = new SnapshotWriter(), reader = new SnapshotReader()
  const sendCarrier = x => {
    const raw = encodePlayerState({ fields: { position: [x, 1, 2] } })
    const b = writer.write(raw)
    f.service.handle(carrier.session, { type: GameMsgType.PlayerStateDelta, levelChangeCount: 1,
      snapshot: { sequence: b[0], base: b[1], checksum: b[2] }, payload: b.subarray(3) })
    if (b[0]) writer.ack(b[0])
    return raw
  }
  const riderRaw = encodePlayerState({ fields: { social: { playerIds: [0, carrier.id, 0], type: 1, mode: 0 } } })
  f.service.handle(rider.session, upload(riderRaw))
  await new Promise(resolve => setImmediate(resolve))
  sendCarrier(1)
  await new Promise(resolve => setImmediate(resolve))
  const latest = sendCarrier(2)
  assert.equal(f.sent.length, 0)
  f.service.syncPlayerStates()
  assert.equal(f.sent.length, 3)
  const receive = (target, channel) => {
    const p = f.sent.find(e => e.session === target.session).packet.payload
    assert.equal(p.levelChangeCount, target.lvSeq)
    const frame = channel.read({ ...p.snapshot, payload: p.payload })
    assert.equal(frame.ok, true)
    return stateEntries(frame.data)
  }
  assert.deepEqual(receive(carrier, new SnapshotReader()), [{ id: rider.id, raw: riderRaw }])
  assert.deepEqual(receive(rider, new SnapshotReader()), [{ id: carrier.id, raw: latest }])
  const both = receive(observer, reader)
  assert.deepEqual(both, [{ id: carrier.id, raw: latest }, { id: rider.id, raw: riderRaw }])
  assert.equal(decodePlayerState(both[1].raw).fields.social.playerIds[1], carrier.id)
  observer.playerDelta.ack(reader.latestSequence())
  f.sent.length = 0
  const next = sendCarrier(3)
  f.service.syncPlayerStates()
  assert.deepEqual(receive(observer, reader), [{ id: carrier.id, raw: next }, { id: rider.id, raw: riderRaw }])
  assert.equal(f.sent.find(e => e.session === observer.session).packet.payload.snapshot.base, 2)
  assert.equal(f.sent.find(e => e.session === rider.session).packet.payload.snapshot.base, 1)
  assert.deepEqual(receive(carrier, new SnapshotReader()), [{ id: rider.id, raw: riderRaw }])
  f.sent.length = 0
  f.service.syncPlayerStates()
  assert.equal(f.sent.length, 3)
  assert.deepEqual(receive(observer, reader), [{ id: carrier.id, raw: next }, { id: rider.id, raw: riderRaw }])
})

test('generation changes clear samples but not input bases; expired samples cannot reenter a batch', () => {
  const f = fixture(), a = f.add('a', 1), b = f.add('b', 1), target = f.add('c', 1)
  const run = () => {
    f.sent.length = 0
    f.service.handle(b.session, upload(Buffer.alloc(13, 2)))
    f.service.syncPlayerStates()
    const p = f.sent.find(e => e.session === target.session).packet.payload
    const frame = new SnapshotReader().read({ ...p.snapshot, payload: p.payload })
    assert.deepEqual(stateEntries(frame.data).map(e => e.id), [b.id])
  }
  f.service.handle(a.session, upload(Buffer.alloc(13, 1)))
  a.changeLevel(2, undefined, 2)
  assert.equal(a.playerDelta.latestSequence(), 2)
  run()
  f.service.handle(a.session, upload(Buffer.alloc(13, 1), GameMsgType.PlayerStateDelta, 2))
  f.service.syncPlayerStates()
  a.playerDelta.lastSampleAt = Date.now() - 3000
  run()
})

test('only the affected recipient resets its outbound window and receives a roster-filtered raw frame', () => {
  const f = fixture(), source = f.add('a', 1), target = f.add('b', 1), unknown = f.add('c', 1)
  const raw = Buffer.alloc(13, 1)
  for (const player of [source, target, unknown]) f.service.handle(player.session, upload(raw))
  f.service.syncPlayerStates()
  f.sent.length = 0
  target.session.rosterIds.delete(unknown.id)
  target.playerDelta.resyncRequired = true
  f.service.syncPlayerStates()
  assert.equal(f.sent.length, 3)
  assert.deepEqual(f.sent.filter(e => e.packet.payload.snapshot.base === 0).map(e => e.session.id), [target.session.id])
  const p = f.sent.find(e => e.session === target.session).packet.payload
  assert.equal(p.snapshot.base, 0)
  const frame = new SnapshotReader().read({ ...p.snapshot, payload: p.payload })
  assert.deepEqual(stateEntries(frame.data), [{ id: source.id, raw }])
})

test('queue failure is isolated and only the failed writer restarts with a raw snapshot', () => {
  const f = fixture(), source = f.add('a', 1), failed = f.add('b', 1), healthy = f.add('c', 1)
  const send = f.broadcaster.send
  f.broadcaster.send = (session, packet) => session === failed.session ? -1 : send(session, packet)
  const raw = Buffer.alloc(13, 1)
  f.service.handle(source.session, upload(raw))
  f.service.syncPlayerStates()
  assert.deepEqual(f.sent.map(e => e.session.id), [healthy.session.id])
  assert.equal(f.service.playerStateStats().frames, 1)
  assert.equal(failed.playerDelta.resyncRequired, true)
  f.broadcaster.send = send
  f.sent.length = 0
  f.service.syncPlayerStates()
  assert.deepEqual(f.sent.map(e => e.session.id), [failed.session.id, healthy.session.id])
  assert.deepEqual(f.sent.filter(e => !e.packet.payload.snapshot.base).map(e => e.session.id), [failed.session.id])
  const p = f.sent[0].packet.payload
  const frame = new SnapshotReader().read({ ...p.snapshot, payload: p.payload })
  assert.equal(frame.raw, true)
  assert.deepEqual(stateEntries(frame.data), [{ id: source.id, raw }])
  assert.equal(failed.playerDelta.resyncRequired, false)
})

test('state decode failure preserves raw input and falls back to partial fields', () => {
  const f = fixture(), source = f.add('a', 1)
  const raw = Buffer.alloc(13)
  raw[0] = 1
  raw.writeFloatLE(1, 1); raw.writeFloatLE(2, 5); raw.writeFloatLE(3, 9)
  f.service.handle(source.session, upload(raw))
  assert.deepEqual(source.playerDelta.rawState, raw)
  assert.equal(source.playerDelta.decodedState.partial, true)
  assert.deepEqual(source.playerDelta.decodedState.fields.position, [1, 2, 3])
  assert.equal(source.lastStateLayout, undefined)
})

test('state encoding failure falls back to original bytes', () => {
  const f = fixture(), source = f.add('a', 1)
  f.add('b', 1)
  const raw = Buffer.from([9, 8, 7])
  source.playerDelta.rawState = raw
  source.playerDelta.lastSampleAt = Date.now()
  source.playerDelta.decodedState = { get fields () { throw new Error('encode fixture') } }
  f.service.syncPlayerStates()
  const payload = f.sent.find(e => e.session !== source.session).packet.payload
  const result = new SnapshotReader().read({ ...payload.snapshot, payload: payload.payload })
  assert.deepEqual(stateEntries(result.data), [{ id: source.id, raw }])
})

test('oversized input is not retained or serialized', () => {
  const f = fixture(), source = f.add('a', 1)
  f.add('b', 1)
  f.service.handle(source.session, upload(Buffer.alloc(PLAYER_STATE_MAX_BYTES + 1)))
  assert.equal(source.playerDelta.rawState, null)
  f.service.syncPlayerStates()
  assert.equal(f.sent.length, 0)
})

test('eight players: instant carry RPC and seven normal peer records in one snapshot', async () => {
  const f = fixture()
  const peers = Array.from({ length: 8 }, (_, i) => f.add(i, 1))
  const [carrier, rider, observer] = peers
  const raw = peers.map((peer, i) => encodePlayerState({ fields: {
    position: [i, 1, 2], social: { playerIds: [0, peer === rider ? carrier.id : 0, 0] }
  } }))
  for (let i = 7; i >= 0; i--) {
    f.service.handle(peers[i].session, upload(raw[i]))
    await Promise.resolve()
  }
  const rpcData = Buffer.from('df653e60001e00000000000000110000004a756d704f6e53686f756c646572735f31000000', 'hex')
  rpcData[7] = carrier.id
  rpcData[8] = rider.id
  f.service.handle(rider.session, { type: GameMsgType.NetRpc, levelChangeCount: 1, playerId: rider.id, rpcData })
  assert.equal(f.sent.length, 7)
  for (const { session, packet: { payload } } of f.sent) {
    assert.notEqual(session, rider.session)
    assert.equal(payload.sourcePlayer, rider.id)
    assert.deepEqual(payload.rpcData, rpcData)
  }
  f.sent.length = 0
  f.service.syncPlayerStates()
  assert.equal(f.sent.length, 8)
  const p = f.sent.find(e => e.session === observer.session).packet.payload
  const frame = new SnapshotReader().read({ ...p.snapshot, payload: p.payload })
  assert.equal(frame.ok, true)
  assert.deepEqual(stateEntries(frame.data), peers.map((peer, i) => ({ id: peer.id, raw: raw[i] }))
    .filter(entry => entry.id !== observer.id))
})

test('maximum eight-player batches stay within snapshot bounds and carry seven other players', () => {
  const f = fixture()
  for (let index = 0; index < 8; index++) {
    const player = f.add(String(index), index % 2)
    player.playerDelta.rawState = Buffer.alloc(PLAYER_STATE_MAX_BYTES, index)
    player.playerDelta.lastSampleAt = Date.now()
    player.playerDelta.decodedState = { partial: true }
  }
  f.service.syncPlayerStates()
  assert.equal(f.sent.length, 16, 'seven maximum records require two frames per recipient')
  for (const player of f.players.list()) {
    const reader = new SnapshotReader()
    const entries = []
    for (const { packet } of f.sent.filter(entry => entry.session === player.session)) {
      const frame = reader.read({ ...packet.payload.snapshot, payload: packet.payload.payload })
      assert.equal(frame.ok, true)
      assert.ok(frame.data.length <= SNAPSHOT_MAX_DATA_BYTES)
      entries.push(...stateEntries(frame.data))
    }
    assert.equal(entries.length, 7)
    assert.ok(entries.every(entry => entry.id !== player.id && entry.raw.length === PLAYER_STATE_MAX_BYTES))
  }
})

test('ACK messages apply to both existing channel writers and advertise reader acknowledgements', () => {
  const f = fixture(), source = f.add('a', 1, 4)
  const calls = []
  source.playerDelta.ack = seq => calls.push(['player', seq])
  source.levelDelta.ack = seq => calls.push(['level', seq])
  f.service.handle(source.session, { type: GameMsgType.SnapshotAck, levelChangeCount: 4, playerAckSeq: 7, levelAckSeq: 8 })
  assert.deepEqual(calls, [['player', 7], ['level', 8]])
  source.playerDelta.readAckSequence = 0
  source.levelDelta.readAckSequence = 3
  f.service.sendSnapshotAcks()
  assert.deepEqual(f.sent[0].packet.payload, { type: GameMsgType.SnapshotAck, levelChangeCount: 4, sourcePlayer: 0, playerAckSeq: 0, levelAckSeq: 3 })
})

test('unrecoverable snapshot windows force a local keyframe instead of NetMsg 5', () => {
  const f = fixture(), source = f.add('a', 1)
  f.add('b', 1)
  const forced = []
  source.playerDelta.writer.forceKeyframe = () => forced.push('player')
  source.levelDelta.writer.forceKeyframe = () => forced.push('level')
  source.playerDelta.resyncRequired = true
  source.levelDelta.resyncRequired = true
  f.service.syncPlayerStates()
  assert.deepEqual(forced.sort(), ['level', 'player'])
  assert.equal(source.playerDelta.resyncRequired, false)
  assert.equal(source.levelDelta.resyncRequired, false)
  assert.equal(f.sent.filter(entry => entry.packet.id === PacketIds.SnapshotResync).length, 0,
    '0.35.6 treats NetMsg 5 as unknown, so nothing is sent')
  f.service.syncPlayerStates()
  assert.deepEqual(forced.sort(), ['level', 'player'], 'cleared flags do not repeat the reset')
})

test('RPC remains routed through the existing router and records stale drops', () => {
  const f = fixture(), source = f.add('a', 1), target = f.add('b', 1, 8)
  f.add('c', 2)
  const bytes = Buffer.from([1, 2, 3])
  const previous = rpcTap.enabled
  rpcTap.setEnabled(true); rpcTap.clear()
  try {
    f.service.handle(source.session, { type: GameMsgType.NetRpc, levelChangeCount: 0, rpcData: bytes })
    assert.equal(rpcTap.stats().staleDrops, 1)
    assert.equal(f.sent.length, 0)
    f.service.handle(source.session, { type: GameMsgType.NetRpc, levelChangeCount: 1, rpcData: bytes })
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].session, target.session)
    assert.deepEqual(f.sent[0].packet.payload.rpcData, bytes)
    assert.equal(f.sent[0].packet.payload.levelChangeCount, 8)
  } finally { rpcTap.clear(); rpcTap.setEnabled(previous) }
})
