import test from 'node:test'
import assert from 'node:assert/strict'
import { PlayerStore } from '../src/domain/PlayerStore.js'
import { LevelStateStore } from '../src/domain/LevelStateStore.js'
import { LevelService } from '../src/features/level/LevelService.js'
import { GameMessageService } from '../src/features/gamemsg/GameMessageService.js'
import { GameMsgType } from '../src/protocol/packets/shared/GameMsgPacket.js'
import { SnapshotReader } from '../src/protocol/snapshot/SnapshotReader.js'
import { SnapshotWriter } from '../src/protocol/snapshot/SnapshotWriter.js'
import { decodeNetLevelDataMsg, encodeNetLevelDataMsg } from '../src/protocol/types/NetLevelDataMsg.js'

const logger = { info () {}, warn () {}, debug () {} }
function fixture () {
  const players = new PlayerStore()
  const levels = new LevelStateStore({ roomId: 'room', logger })
  const sent = []
  const broadcaster = { send (session, packet) { sent.push({ session, packet }); return 0 } }
  const service = new LevelService({ players, levels, broadcaster, logger })
  const messages = new GameMessageService({ players, levels, broadcaster, logger })
  function add (id, levelId) {
    const session = { id, isActive: () => true }
    const player = players.add({ session, uuid: { toString: () => id }, levelId, levelChangeCount: 1 })
    return player
  }
  function save (levelId, payload) {
    levels.saveLevelData(levelId, { payload: Buffer.from(payload), authorityVersion: levels.getAuthorityVersion(levelId) })
  }
  return { players, levels, service, messages, sent, add, save }
}

test('last non-authority leaving clears orphan level data even when its authority was already missing', () => {
  const f = fixture(), player = f.add('last', 10)
  f.levels.setAuthority(10, player)
  f.save(10, [1, 2, 3])
  f.levels.revokeAuthority(10)
  f.service.changeLevel(player.session, { levelId: 20, levelChangeCount: 2 })
  assert.equal(f.levels.loadLevelData(10), undefined)
  assert.equal(f.levels.getAuthority(10), undefined)
})

test('changing level preserves its data while another player remains and clears it when the final player leaves', () => {
  const f = fixture(), authority = f.add('authority', 10), other = f.add('other', 10)
  f.levels.setAuthority(10, authority)
  f.save(10, [4, 5, 6])
  f.service.changeLevel(other.session, { levelId: 20, levelChangeCount: 2 })
  assert.deepEqual(f.levels.loadLevelData(10).payload, Buffer.from([4, 5, 6]))
  assert.equal(f.levels.getAuthority(10), authority)
  f.service.changeLevel(authority.session, { levelId: 20, levelChangeCount: 2 })
  assert.equal(f.levels.loadLevelData(10), undefined)
})

test('an all-MOVING source level retains level data until the move resolves or expires', () => {
  const f = fixture(), a = f.add('a', 10), b = f.add('b', 10)
  f.levels.setAuthority(10, a); f.save(10, [7])
  f.players.removeBySession(b.session); f.service.releaseAuthority(b)
  assert.deepEqual(f.levels.loadLevelData(10).payload, Buffer.from([7]))

  // The last ACTIVE owner is now MOVING: a failed move must be able to return
  // to this cached state, so it is not deleted immediately.
  a.session.isActive = () => false
  a.session.state = 'MOVING'
  f.service.releaseAuthority(a, 'players_moving')
  assert.deepEqual(f.levels.loadLevelData(10).payload, Buffer.from([7]))

  // Once the mover is gone and the retention window passes, cleanup occurs.
  a.session.state = 'CLOSED'
  a.session.closed = true
  assert.equal(f.service.expirePendingLevelResets(Date.now() + 60_000), 1)
  assert.equal(f.levels.loadLevelData(10), undefined)
})

test('a move failure returning the player to ACTIVE cancels the pending reset', () => {
  const f = fixture(), a = f.add('a', 10)
  f.levels.setAuthority(10, a); f.save(10, [8])
  a.session.isActive = () => false
  a.session.state = 'MOVING'
  f.service.releaseAuthority(a, 'players_moving')
  assert.deepEqual(f.levels.loadLevelData(10).payload, Buffer.from([8]))

  a.session.state = 'ACTIVE'
  a.session.isActive = () => true
  f.service.rebalanceAuthority(10)
  assert.deepEqual(f.levels.loadLevelData(10).payload, Buffer.from([8]), 'cached data survives the failed move')
  assert.equal(f.service.pendingLevelResets.has(10), false)
})

test('LevelData uses only the recipient current level cache, and Elect cannot cross levels', () => {
  const f = fixture(), a = f.add('a', 10), b = f.add('b', 10), c = f.add('c', 20), d = f.add('d', 20)
  f.levels.setAuthority(10, a); f.levels.setAuthority(20, c)
  f.save(10, [10]); f.save(20, [20])
  b.levelReady = true; d.levelReady = true
  f.messages.syncLevelData()
  assert.equal(f.sent.length, 2)
  for (const entry of f.sent) {
    const target = entry.session === b.session ? b : d
    const payload = entry.packet.payload
    assert.equal(payload.type, GameMsgType.NetLevelData)
    const decoded = new SnapshotReader().read({ ...payload.snapshot, payload: payload.payload })
    assert.equal(decoded.ok, true)
    // Native fixed header: recipient level u32 starts after elected-player byte.
    assert.equal(decoded.data.readUInt32LE(1), target.levelId)
    assert.equal(decoded.data.at(-1), target.levelId)
  }
  const count = f.sent.length
  f.messages.sendElect(d, a)
  assert.equal(f.sent.length, count, 'a level10 authority must not project its cached data into level20')
})

test('level snapshots are pushed once per change, never on idle ticks', () => {
  const f = fixture(), a = f.add('a', 10), b = f.add('b', 10)
  f.levels.setAuthority(10, a); f.save(10, [1])
  b.levelReady = true

  f.messages.syncLevelData()
  assert.equal(f.sent.length, 1, 'initial snapshot reaches the observer')
  f.messages.syncLevelData()
  f.messages.syncLevelData()
  assert.equal(f.sent.length, 1, 'identical snapshots are not re-sent')

  f.save(10, [2])
  f.messages.syncLevelData()
  assert.equal(f.sent.length, 2, 'a changed snapshot is pushed exactly once')
  f.messages.syncLevelData()
  assert.equal(f.sent.length, 2)

  // A newly ready observer still receives the current snapshot.
  const c = f.add('c', 10)
  c.levelReady = true
  f.messages.syncLevelData()
  assert.equal(f.sent.length, 3)
  assert.equal(f.sent.at(-1).session, c.session)

  // A same-level reload starts a new client level generation; the client's
  // NetLevelClient no longer holds the snapshot, so it must be seeded again
  // even though the level id and cached revision did not change.
  b.changeLevel(10, b.netVersion, 2)
  f.messages.syncLevelData()
  assert.equal(f.sent.length, 4)
  assert.equal(f.sent.at(-1).session, b.session)
  f.messages.syncLevelData()
  assert.equal(f.sent.length, 4, 'the new generation is seeded exactly once')
})

test('an authority upload is forwarded to observers on receipt, not on the tick', () => {
  const f = fixture(), a = f.add('a', 10), b = f.add('b', 10)
  f.levels.setAuthority(10, a); f.save(10, [1])
  b.levelReady = true
  f.messages.syncLevelData()
  const before = f.sent.length

  const body = Buffer.from([9, 9])
  const raw = encodeNetLevelDataMsg({
    electedPlayer: 0, levelId: 10,
    authorityVersion: f.levels.getAuthorityVersion(10),
    hasInitialData: true, levelData: body
  })
  const frame = new SnapshotWriter().write(raw)
  f.messages.handle(a.session, {
    type: GameMsgType.NetLevelData,
    levelChangeCount: 1,
    snapshot: { sequence: frame[0], base: frame[1], checksum: frame[2] },
    payload: frame.subarray(3)
  })

  assert.equal(f.sent.length, before + 1, 'pushed during handle()')
  const pushed = f.sent.at(-1)
  assert.equal(pushed.session, b.session)
  const decoded = new SnapshotReader().read({
    ...pushed.packet.payload.snapshot,
    payload: pushed.packet.payload.payload
  })
  assert.equal(decoded.ok, true)
  assert.deepEqual(decodeNetLevelDataMsg(decoded.data).levelData, body)

  f.messages.syncLevelData()
  assert.equal(f.sent.length, before + 1, 'the tick does not duplicate the receipt push')
})
