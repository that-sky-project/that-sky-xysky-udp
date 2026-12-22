import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

import {
  decodePlayerState,
  encodePlayerState,
  isPlayerStatePristine
} from '../src/protocol/types/PlayerState.ts';
import { PlayerStateReplication } from '../src/features/gamemsg/PlayerStateReplication.ts';
import { PlayerSnapshotState } from '../src/features/gamemsg/PlayerSnapshotState.ts';
import { SnapshotReader } from '../src/protocol/snapshot/SnapshotReader.ts';
import { SnapshotWriter } from '../src/protocol/snapshot/SnapshotWriter.ts';
import { fnv1a8 } from '../src/protocol/snapshot/fnv1a.ts';
import { JoinService } from '../src/features/join/JoinService.ts';
import { PlayerStore } from '../src/domain/PlayerStore.ts';
import { LevelStateStore } from '../src/domain/LevelStateStore.ts';
import { createPlayerLifecycle } from '../src/runtime/playerLifecycle.ts';

const logger = { debug () {}, warn () {}, info () {} };

function encodeDefault () {
  return encodePlayerState({ fields: {} });
}

function stateEntries (buffer) {
  const out = [];
  let offset = 0;
  while (offset < buffer.length) {
    const id = buffer[offset];
    const length = buffer.readUInt32LE(offset + 1);
    out.push({ id, raw: buffer.subarray(offset + 5, offset + 5 + length) });
    offset += 5 + length;
  }
  assert.equal(offset, buffer.length);
  return out;
}

test('decoded PlayerState keeps Buffer fields pristine across a round trip', () => {
  const raw = encodeDefault();
  const decoded = decodePlayerState(raw);

  assert.equal(decoded.complete, true);
  // Regression: structuredClone turned these Buffers into Uint8Arrays and made
  // the preserveRaw comparison permanently false.
  assert.equal(isDeepStrictEqual(decoded.fields, decoded._originalFields), true);
  assert.equal(isPlayerStatePristine(decoded), true);
  assert.deepEqual(encodePlayerState(decoded), raw);
});

test('serializedState forwards raw bytes until a field is actually mutated', () => {
  const raw = encodeDefault();
  const decoded = decodePlayerState(raw);
  const replication = new PlayerStateReplication({ delivery: {}, broadcaster: {}, logger });
  const player = { id: 1, levelId: 1, playerDelta: { rawState: raw, decodedState: decoded } };

  const first = replication.serializedState(player);
  assert.deepEqual(first, raw);
  assert.equal(replication.toApi().rawRelayed, 1);

  decoded.fields.followerPlayerId = 2;
  decoded.fields.followerSlotA = 1;
  decoded.fields.followerSlotB = 2;
  assert.equal(isPlayerStatePristine(decoded), false);

  const reencoded = replication.serializedState(player);
  const back = decodePlayerState(reencoded);
  assert.equal(back.fields.followerPlayerId, 2);
  assert.equal(back.fields.followerSlotA, 1);
  assert.equal(back.fields.followerSlotB, 2);
  assert.equal(replication.toApi().reencoded, 1);
  assert.strictEqual(replication.serializedState(player), reencoded);
});

test('bound-widened states are never re-encoded', () => {
  const raw = encodeDefault();
  const decoded = { ...decodePlayerState(raw), boundWidened: [{ key: 'x', min: 0, max: 2, encoded: 3, rawMax: 3 }] };
  const replication = new PlayerStateReplication({ delivery: {}, broadcaster: {}, logger });
  const player = { id: 1, levelId: 1, playerDelta: { rawState: raw, decodedState: decoded } };

  assert.deepEqual(replication.serializedState(player), raw);
  assert.equal(replication.toApi().rawRelayed, 1);
  assert.equal(replication.toApi().reencoded, 0);
});

test('PlayerState relay only sends ids the target roster contained', () => {
  function makePlayer (id, rosterIds) {
    const player = {
      id,
      levelId: 1,
      uuid: { toString: () => `u${id}` },
      session: { id: `s${id}`, rosterIds, isActive: () => true },
      playerDelta: new PlayerSnapshotState(),
      levelDelta: new PlayerSnapshotState()
    };
    player.playerDelta.rawState = encodeDefault();
    player.playerDelta.lastSampleAt = Date.now();
    player.playerDelta.decodedState = { partial: true };
    return player;
  }

  const source = makePlayer(1, new Set([1, 2, 3]));
  const target = makePlayer(2, new Set([1, 2]));
  const stale = makePlayer(3, new Set([1, 2]));
  const players = [source, target, stale];
  const captured = [];
  const delivery = {
    activePlayers: () => players,
    snapshot: (player, type, frame) => captured.push({ player, frame })
  };
  const replication = new PlayerStateReplication({ delivery, broadcaster: {}, logger });

  replication.sync();

  const frame = captured.find(entry => entry.player === target).frame;
  const decoded = new SnapshotReader().read(frame);
  assert.equal(decoded.ok, true);
  assert.deepEqual(stateEntries(decoded.data).map(entry => entry.id), [1]);

  // The stale session knows 1 and 2, so it must not receive 3 either.
  const staleFrame = captured.find(entry => entry.player === stale).frame;
  const staleDecoded = new SnapshotReader().read(staleFrame);
  assert.deepEqual(stateEntries(staleDecoded.data).map(entry => entry.id), [1, 2]);
  assert.equal(replication.toApi().rosterFiltered, 1);
});

test('roster delivery updates each session ledger, including MOVING sessions', () => {
  const players = new PlayerStore({ maxPlayers: 8 });
  const levels = new LevelStateStore({ roomId: 1 });
  const sessions = new Map();
  const sent = new Map();

  function makeSession (id, active = true) {
    const session = {
      id,
      peerId: { toString: () => `peer-${id}` },
      state: 'PENDING',
      player: null,
      closed: false,
      rosterIds: new Set(),
      sent: [],
      isActive: () => active,
      isPlayerSession: () => true,
      transition (state) { this.state = state; },
      attachPlayer (player) { this.player = player; }
    };
    sessions.set(id, session);
    sent.set(id, session.sent);
    return session;
  }

  const broadcaster = {
    send (session, packet) { session.sent.push(packet); return 0; },
    broadcast (packet, options = {}) {
      for (const session of sessions.values()) {
        if (session === options.exceptSession) continue;
        if (options.playerOnly && !(options.includeMoving ? session.isPlayerSession() : session.isActive())) continue;
        options.onDeliver?.(session);
      }
    }
  };
  const service = new JoinService({
    players,
    levels,
    broadcaster,
    logger,
    metrics: { onlinePlayers: { set () {} } }
  });

  const first = makeSession('s1');
  service.join(first, { uuid: { toString: () => 'u1' }, levelId: 1, levelChangeCount: 0 });
  assert.deepEqual([...first.rosterIds].sort(), [1]);

  // A session that is MOVING when the next player joins still receives the
  // broadcast, so its ledger learns the new id.
  const moving = makeSession('s2', false);
  service.join(moving, { uuid: { toString: () => 'u2' }, levelId: 1, levelChangeCount: 0 });
  assert.deepEqual([...moving.rosterIds].sort(), [1, 2]);

  const third = makeSession('s3');
  service.join(third, { uuid: { toString: () => 'u3' }, levelId: 1, levelChangeCount: 0 });

  assert.deepEqual([...first.rosterIds].sort(), [1, 2, 3]);
  assert.deepEqual([...moving.rosterIds].sort(), [1, 2, 3]);
  assert.deepEqual([...third.rosterIds].sort(), [1, 2, 3]);
});

test('PlayerLeft delivery prunes the removed id from every session ledger', () => {
  const player = {
    id: 7,
    levelId: 1,
    lvSeq: 0,
    session: { id: 's7', peerId: { toString: () => 'peer-7' } },
    uuid: { toString: () => 'u7' },
    leaveNotified: false
  };
  let capturedOptions;
  const lifecycle = createPlayerLifecycle({
    identity: { id: 1 },
    publish () {},
    sessions: { get: () => undefined, remove () {} },
    players: { removeBySession: () => player },
    levelService: { releaseAuthority () {} },
    transport: {},
    broadcaster: { broadcast (_packet, options) { capturedOptions = options; } },
    moveService: { forgetPlayerMoves () {} },
    reservations: {},
    metrics: {},
    logger
  });

  const session = { id: 's7', peerId: { toString: () => 'peer-7' }, finalized: false };
  lifecycle.finalizeSession(session, 'test');

  const peer = { rosterIds: new Set([7, 9]) };
  capturedOptions.onDeliver(peer);
  assert.deepEqual([...peer.rosterIds], [9]);
});

test('forced keyframes emit a raw frame the reader accepts without any base', () => {
  const writer = new SnapshotWriter();
  assert.ok(writer.write(Buffer.from([1, 2, 3])));
  writer.forceKeyframe();
  const frame = writer.write(Buffer.from([4, 5, 6]));
  assert.ok(frame);
  assert.equal(frame[1], 0, 'raw frames carry base_seq 0');

  // Even a reader that dropped every base (e.g. long after the acked
  // keyframe was evicted) accepts the raw frame and resumes.
  const reader = new SnapshotReader();
  reader.window = [];
  reader.waitingForKeyframe = true;
  const decoded = reader.read(frame);
  assert.equal(decoded.ok, true);
  assert.deepEqual(decoded.data, Buffer.from([4, 5, 6]));
  assert.equal(reader.waitingForKeyframe, false);
});

test('unknown pre-migration base does not discard seq=1 needed by the next keyframe', () => {
  const statuses = [];
  const reader = new SnapshotReader();
  reader.onSync(status => statuses.push(status));

  // A newly joined room has only its seeded empty seq=1 base. The first client
  // delta may still refer to a base from the source room and must be ignored.
  const stale = Buffer.from([0xAA, 0xBB, 0xCC]);
  assert.deepEqual(reader.read({ sequence: 0, base: 120, checksum: fnv1a8(stale), payload: stale }), {
    ok: false,
    reason: 'missing_base'
  });
  assert.equal(reader.latestSequence(), 1, 'unknown base must not erase the seed keyframe base');
  assert.equal(reader.waitingForKeyframe, true);

  // This is the exact recovery shape seen after migration in the official
  // capture: save_seq=2, base_seq=1. A fresh sender's first saved keyframe is
  // encoded against its empty seq=1 seed, so the payload is the complete state.
  const state = Buffer.from([0x01, 0x02, 0x03, 0x04]);
  const writer = new SnapshotWriter();
  const keyframe = writer.write(state);
  assert.ok(keyframe);
  assert.equal(keyframe[0], 2);
  assert.equal(keyframe[1], 1);
  assert.deepEqual(reader.read(keyframe), {
    ok: true,
    data: state,
    ack: 2,
    raw: false
  });
  assert.equal(reader.latestSequence(), 2);
  assert.equal(reader.waitingForKeyframe, false);
  assert.ok(statuses.includes('resyncstart'));
  assert.ok(statuses.includes('resyncsuccess'));

  const nextState = Buffer.from([0x01, 0x02, 0x09, 0x04]);
  const delta = writer.write(nextState);
  assert.ok(delta);
  assert.equal(delta[0], 0, 'the next frame can resume as a delta');
  assert.deepEqual(reader.read(delta).data, nextState);
});

test('missing middle-stream base preserves the last known snapshot', () => {
  const reader = new SnapshotReader();
  const writer = new SnapshotWriter();
  const initial = Buffer.from([1, 2, 3]);
  const raw = writer.write(initial);
  assert.deepEqual(reader.read(raw).data, initial);

  const unknownBase = Buffer.from([0xA1]);
  assert.deepEqual(reader.read({ sequence: 0, base: 200, checksum: fnv1a8(unknownBase), payload: unknownBase }), {
    ok: false,
    reason: 'missing_base'
  });
  assert.equal(reader.latestSequence(), 2);
  assert.equal(reader.waitingForKeyframe, true);
});

test('an RLE-expanded diff stays a base-referencing frame instead of a raw reset', () => {
  const writer = new SnapshotWriter();
  writer.write(Buffer.from([0xAA, 0x00, 0xAA, 0x00]));
  // Isolated zero bytes make the XOR-RLE payload larger than the raw diff.
  const frame = writer.write(Buffer.from([0xAA, 0x01, 0xAA, 0x00, 0xAA]));
  assert.ok(frame);
  assert.equal(frame[0], 0, 'delta frame (save_seq 0)');
  assert.notEqual(frame[1], 0, 'still references the base instead of resetting');
});

test('SnapshotWriter refuses oversized input instead of truncating it', () => {
  const statuses = [];
  const writer = new SnapshotWriter({ maxDataLength: 16, maxFrameLength: 32 });
  writer.onSync(status => statuses.push(status));

  assert.equal(writer.write(Buffer.alloc(32)), undefined);
  assert.equal(writer.stats.dropped, 1);
  assert.ok(statuses.includes('oversize'));

  const frame = writer.write(Buffer.from([1, 2, 3]));
  assert.ok(frame);
  assert.equal(frame[0] !== 0 || frame[1] !== 0, true);
  assert.equal(writer.stats.emitted, 1);
});
