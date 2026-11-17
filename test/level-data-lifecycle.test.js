import test from 'node:test'
import assert from 'node:assert/strict'
import { PlayerStore } from '../src/domain/PlayerStore.js'
import { LevelStateStore } from '../src/domain/LevelStateStore.js'
import { LevelService } from '../src/features/level/LevelService.js'
import { GameMessageService } from '../src/features/gamemsg/GameMessageService.js'
import { GameMsgType } from '../src/protocol/packets/shared/GameMsgPacket.js'
import { SnapshotReader } from '../src/protocol/snapshot/SnapshotReader.js'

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

test('disconnect and an all-MOVING source level clear its level data through the same cleanup path', () => {
  const f = fixture(), a = f.add('a', 10), b = f.add('b', 10)
  f.levels.setAuthority(10, a); f.save(10, [7])
  f.players.removeBySession(b.session); f.service.releaseAuthority(b)
  assert.deepEqual(f.levels.loadLevelData(10).payload, Buffer.from([7]))
  a.session.isActive = () => false
  f.service.releaseAuthority(a, 'players_moving')
  assert.equal(f.levels.loadLevelData(10), undefined)
})

test('LevelData uses only the recipient current level cache, and Elect cannot cross levels', () => {
  const f = fixture(), a = f.add('a', 10), b = f.add('b', 10), c = f.add('c', 20), d = f.add('d', 20)
  f.levels.setAuthority(10, a); f.levels.setAuthority(20, c)
  f.save(10, [10]); f.save(20, [20])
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
