import test from 'node:test';
import assert from 'node:assert/strict';

import { PlayerStore } from '../src/domain/PlayerStore.js';
import { LevelStateStore } from '../src/domain/LevelStateStore.js';
import { LevelService } from '../src/features/level/LevelService.js';
import { GameMessageService } from '../src/features/gamemsg/GameMessageService.js';
import { JoinService } from '../src/features/join/JoinService.js';
import { GameMsgType } from '../src/protocol/packets/shared/GameMsgPacket.js';
import { SnapshotWriter } from '../src/protocol/snapshot/SnapshotWriter.js';
import { SnapshotReader } from '../src/protocol/snapshot/SnapshotReader.js';
import { encodeNetLevelDataMsg, decodeNetLevelDataMsg } from '../src/protocol/types/NetLevelDataMsg.js';

const LEVEL = 424242;
const logger = { info () {}, warn () {}, debug () {} };

function makeSession (id, state = 'ACTIVE') {
  return {
    id,
    peerId: { toString: () => id },
    state,
    closed: false,
    isActive () { return this.state === 'ACTIVE'; },
    isPlayerSession () { return this.state === 'ACTIVE' || this.state === 'MOVING'; },
    transition (next) { this.state = next; },
    attachPlayer (player) { this.player = player; }
  };
}

function fixture () {
  const players = new PlayerStore({ maxPlayers: 8 });
  const levels = new LevelStateStore({ roomId: 1, logger });
  const sent = [];
  const broadcaster = {
    send (session, packet) { sent.push({ session, packet }); return 0; },
    broadcast () {}
  };
  const levelService = new LevelService({ players, levels, broadcaster, logger });
  const messages = new GameMessageService({ players, levels, broadcaster, logger });
  function add (uuid, levelId = LEVEL) {
    const session = makeSession(`s-${uuid}`);
    const player = players.add({ session, uuid: { toString: () => uuid }, levelId, levelChangeCount: 1 });
    session.attachPlayer(player);
    player.levelReady = true;
    return { player, session };
  }
  return { players, levels, levelService, messages, sent, add, broadcaster };
}

function uploadFor (levelId, version, body) {
  const raw = encodeNetLevelDataMsg({
    electedPlayer: 0,
    levelId,
    authorityVersion: version,
    hasInitialData: true,
    levelData: body
  });
  const frame = new SnapshotWriter().write(raw);
  return {
    type: GameMsgType.NetLevelDataRevokeAck,
    levelChangeCount: 1,
    snapshot: { sequence: frame[0], base: frame[1], checksum: frame[2] },
    payload: frame.subarray(3),
    frame
  };
}

test('a level with every candidate penalized still elects the oldest one', () => {
  const f = fixture();
  const a = f.add('a'), b = f.add('b');
  f.levels.setAuthority(LEVEL, a.player);
  f.levels.penalizeAuthorityCandidate(LEVEL, a.player, 1000);
  f.levels.penalizeAuthorityCandidate(LEVEL, b.player, 2000);
  f.levels.revokeAuthority(LEVEL, { reason: 'test' });

  const { authority } = f.levelService.rebalanceAuthority(LEVEL);
  assert.equal(authority, a.player, 'oldest penalty is released instead of leaving no authority');
  assert.equal(f.levels.getAuthority(LEVEL), a.player);
  assert.equal(f.levels.isAuthorityCandidatePenalized(LEVEL, a.player), false);
  assert.equal(f.levels.isAuthorityCandidatePenalized(LEVEL, b.player), true);
});

test('revoke ack snapshot is recovered and pushed to the new authority', () => {
  const f = fixture();
  const a = f.add('a'), b = f.add('b');
  f.levels.setAuthority(LEVEL, a.player);
  const initial = Buffer.from([1, 2, 3]);
  f.levels.saveLevelData(LEVEL, { payload: initial });
  const preRevokeVersion = f.levels.getAuthorityVersion(LEVEL);

  f.messages.levelData.revoke(a.player, { type: GameMsgType.NetLevelDataRevoke, reason: 0 });
  assert.equal(f.levels.getAuthority(LEVEL), b.player, 'the peer is elected');
  const postRevokeVersion = f.levels.getAuthorityVersion(LEVEL);
  assert.equal(postRevokeVersion, preRevokeVersion + 2);

  const finalState = Buffer.from([9, 8, 7, 6]);
  // The client may send the epoch it adopted from Elect, or the revoked one.
  const upload = uploadFor(LEVEL, postRevokeVersion, finalState);
  const handled = f.messages.handle(a.session, upload);
  assert.equal(handled, undefined);

  assert.deepEqual(f.levels.loadLevelData(LEVEL).payload, finalState, 'final snapshot replaces the cache');
  const pushed = f.sent.find(entry =>
    entry.session === b.session && entry.packet.payload.type === GameMsgType.NetLevelData);
  assert.ok(pushed, 'the new authority receives the recovered snapshot');
  const frame = new SnapshotReader().read({
    ...pushed.packet.payload.snapshot,
    payload: pushed.packet.payload.payload
  });
  assert.equal(frame.ok, true);
  const message = decodeNetLevelDataMsg(frame.data);
  assert.equal(message.levelId, LEVEL);
  assert.deepEqual(message.levelData, finalState);
});

test('the side-channel copy of the revoke snapshot is also recovered exactly once', () => {
  const f = fixture();
  const a = f.add('a'), b = f.add('b');
  f.levels.setAuthority(LEVEL, a.player);
  f.levels.saveLevelData(LEVEL, { payload: Buffer.from([1]) });
  f.messages.levelData.revoke(a.player, { reason: 0 });

  const finalState = Buffer.from([4, 5, 6]);
  const upload = uploadFor(LEVEL, f.levels.getAuthorityVersion(LEVEL), finalState);

  // GameMsg 23 carries the raw frame, without the parsed snapshot header.
  f.messages.handle(a.session, {
    type: GameMsgType.LevelStateSideChannel,
    levelChangeCount: 1,
    payloadBytes: upload.frame
  });
  assert.deepEqual(f.levels.loadLevelData(LEVEL).payload, finalState);
  assert.equal(f.messages.levelData.pendingRevokes.has(LEVEL), false);

  // The duplicate type-10 ack must not be applied twice or throw.
  f.messages.handle(a.session, { ...upload, payload: Buffer.from([0, 0, 0]) });
  assert.deepEqual(f.levels.loadLevelData(LEVEL).payload, finalState);
});

test('revoke snapshots are rejected without a matching pending authority', () => {
  const f = fixture();
  const a = f.add('a'), b = f.add('b'), c = f.add('c');
  f.levels.setAuthority(LEVEL, a.player);
  f.levels.saveLevelData(LEVEL, { payload: Buffer.from([1]) });

  const upload = uploadFor(LEVEL, f.levels.getAuthorityVersion(LEVEL), Buffer.from([2, 2, 2]));
  f.messages.handle(c.session, upload);
  assert.deepEqual(f.levels.loadLevelData(LEVEL).payload, Buffer.from([1]), 'unrelated player cannot overwrite');
  assert.ok(b);
});

test('a member joining an occupied level is seeded from the host cache, not its JoinGame blob', () => {
  const f = fixture();
  const host = f.add('host');
  f.levels.setAuthority(LEVEL, host.player);
  const hostData = Buffer.from([0xA1, 0xB2, 0xC3]);
  f.levels.saveLevelData(LEVEL, { payload: hostData });

  // Mirror composition: an elected authority pushes the cached snapshot to a
  // player whose level generation just became ready (or to the whole level).
  f.levels.onAuthorityElected((levelId, authority, targetPlayer) => {
    const targets = targetPlayer
      ? [targetPlayer]
      : f.players.listActiveInLevel(levelId).filter(player => player.levelReady);
    for (const player of targets) f.messages.sendElect(player, authority, f.levels.loadLevelData(levelId));
  });

  const joinService = new JoinService({
    players: f.players,
    levels: f.levels,
    broadcaster: f.broadcaster,
    logger,
    metrics: { onlinePlayers: { set () {} } }
  });
  const memberSession = makeSession('member', 'PENDING');
  const member = joinService.join(memberSession, {
    uuid: { toString: () => 'member' },
    levelId: LEVEL,
    levelChangeCount: 0,
    // A joining client's blob must never overwrite the host's cached level.
    levelData: Buffer.from([0xEE, 0xEE]),
    mergeState: 22
  });
  assert.equal(member.levelReady, false, 'join alone does not make the level ready');

  f.levelService.changeLevel(memberSession, { levelId: LEVEL, levelChangeCount: 0, netVersion: undefined });

  const elect = f.sent.find(entry => entry.session === memberSession &&
    entry.packet.payload.type === GameMsgType.NetLevelDataElect);
  assert.ok(elect, 'the ready member receives NetLevelDataElect');
  const frame = new SnapshotReader().read({
    ...elect.packet.payload.snapshot,
    payload: elect.packet.payload.payload
  });
  assert.equal(frame.ok, true);
  const message = decodeNetLevelDataMsg(frame.data);
  assert.deepEqual(message.levelData, hostData, 'member receives the host cache');
  assert.equal(message.electedPlayer, host.player.id);

  // The tick stream seeds the member exactly once and then stays quiet.
  f.messages.syncLevelData();
  const pushes = f.sent.filter(entry => entry.session === memberSession &&
    entry.packet.payload.type === GameMsgType.NetLevelData);
  assert.equal(pushes.length, 1, 'one fallback type-11 snapshot');
  f.messages.syncLevelData();
  assert.equal(f.sent.filter(entry => entry.session === memberSession &&
    entry.packet.payload.type === GameMsgType.NetLevelData).length, 1);
});

test('level data sync only targets level-ready players', () => {
  const f = fixture();
  const a = f.add('a'), b = f.add('b');
  f.levels.setAuthority(LEVEL, a.player);
  f.levels.saveLevelData(LEVEL, { payload: Buffer.from([1]) });
  b.player.levelReady = false;

  f.messages.syncLevelData();
  assert.equal(f.sent.length, 0, 'not-ready player receives no level stream');

  b.player.levelReady = true;
  f.messages.syncLevelData();
  assert.equal(f.sent.filter(entry => entry.session === b.session).length, 1);
});

test('live roster truth overrides a stale migration entry for the same uuid', () => {
  const f = fixture();
  const a = f.add('a');
  const joinService = new JoinService({
    players: f.players,
    levels: f.levels,
    broadcaster: { send () {}, broadcast () {} },
    logger,
    metrics: { onlinePlayers: { set () {} } }
  });

  const roster = joinService.buildRoster([
    { netId: 99, uuid: a.player.uuid, levelId: 999 },
    { netId: 42, uuid: { toString: () => 'not-arrived' }, levelId: LEVEL + 1 }
  ]);
  const entries = roster.payload.players;
  const live = entries.find(entry => entry.uuid.toString() === 'a');
  assert.equal(live.netId, a.player.id, 'live NetPlayerId wins');
  assert.equal(live.levelId, a.player.levelId, 'live levelId wins');
  assert.ok(entries.some(entry => entry.uuid.toString() === 'not-arrived'), 'pending companion stays in the roster');
});
