import test from 'node:test';
import assert from 'node:assert/strict';

import { KickPacket } from '../src/protocol/packets/shared/KickPacket.ts';
import { NetTimePongPacket } from '../src/protocol/packets/shared/NetTimePongPacket.ts';
import { BinaryWriter } from '../src/protocol/binary/BinaryWriter.ts';
import { BinaryReader } from '../src/protocol/binary/BinaryReader.ts';
import { PlayerStore } from '../src/domain/PlayerStore.ts';
import { LevelStateStore } from '../src/domain/LevelStateStore.ts';
import { JoinService } from '../src/features/join/JoinService.ts';

const logger = { info () {}, warn () {}, debug () {} };

function encodeKick (reason) {
  const writer = new BinaryWriter();
  KickPacket.encode(writer, { reason });
  return writer.toBuffer();
}

test('Kick uses the native CString framing with an included NUL', () => {
  const wire = encodeKick('bye');
  assert.equal(wire.readUInt32LE(0), 4, 'length includes the terminator');
  assert.deepEqual(wire.subarray(4), Buffer.from('bye\0'));

  const decoded = KickPacket.decode(new BinaryReader(wire));
  assert.equal(decoded.reason, 'bye');

  const empty = encodeKick('');
  assert.equal(empty.readUInt32LE(0), 1);
  assert.deepEqual(empty.subarray(4), Buffer.from([0]));
  assert.equal(KickPacket.decode(new BinaryReader(empty)).reason, '');
});

test('Kick rejects a missing terminator', () => {
  const writer = new BinaryWriter();
  writer.writeUInt32(3);
  writer.writeBytes(Buffer.from('abc'));
  assert.throws(() => KickPacket.decode(new BinaryReader(writer.toBuffer())), /NUL terminated/);
});

test('NetTimePong third field is the f64 offset the client adds', () => {
  const writer = new BinaryWriter();
  NetTimePongPacket.encode(writer, { requestId: 7, serverTime: 1234.5, offset: 0 });
  const wire = writer.toBuffer();
  assert.equal(wire.length, 18);

  const decoded = NetTimePongPacket.decode(new BinaryReader(wire));
  assert.equal(decoded.requestId, 7);
  assert.equal(decoded.serverTime, 1234.5);
  assert.equal(decoded.offset, 0);
});

function makeSession (id) {
  return {
    id,
    peerId: { toString: () => `peer-${id}` },
    state: 'PENDING',
    player: null,
    closed: false,
    isActive: () => true,
    isPlayerSession: () => true,
    transition (state) { this.state = state; },
    attachPlayer (player) { this.player = player; }
  };
}

function joinFixture () {
  const players = new PlayerStore({ maxPlayers: 8 });
  const levels = new LevelStateStore({ roomId: 1, logger });
  const sent = [];
  const broadcaster = {
    send (session, packet) { sent.push({ session, packet }); return 0; },
    broadcast () {}
  };
  const service = new JoinService({
    players,
    levels,
    broadcaster,
    logger,
    metrics: { onlinePlayers: { set () {} } }
  });
  return { players, levels, service, sent };
}

test('JoinGame level blob seeds an empty level and never overrides a cache', () => {
  const f = joinFixture();
  const first = makeSession('s1');
  const player = f.service.join(first, {
    uuid: { toString: () => 'u1' },
    levelId: 70,
    levelChangeCount: 0,
    levelData: Buffer.from([1, 2, 3]),
    mergeState: 22,
    netVersion: { levelHash: 0x1234 },
    serverVersion: 1,
    clientVersion: 35,
    rpcHash: 0xabc,
    localPlayerId: 11,
    currentPlayerId: 12,
    levelSummary: Buffer.alloc(64, 7),
    moving: true,
    hasTransferAddress: true,
    transferAddress: { host: '203.0.113.9', port: 7777 },
    moveResult: 2
  });

  const api = player.toApi().client;
  assert.equal(api.serverVersion, 1);
  assert.equal(api.clientVersion, 35);
  assert.equal(api.rpcHash, 0xabc);
  assert.equal(api.localPlayerId, 11);
  assert.equal(api.currentPlayerId, 12);
  assert.equal(api.levelSummaryBytes, 64);
  assert.equal(api.moving, true);
  assert.equal(api.hasTransferAddress, true);
  assert.deepEqual(api.transferAddress, { host: '203.0.113.9', port: 7777 });
  assert.equal(api.moveResult, 2);

  const seeded = f.levels.loadLevelData(70);
  assert.deepEqual(seeded.payload, Buffer.from([1, 2, 3]));
  assert.equal(seeded.mergeState, 22);
  assert.equal(seeded.levelHash, 0x1234);

  const second = makeSession('s2');
  f.service.join(second, {
    uuid: { toString: () => 'u2' },
    levelId: 70,
    levelChangeCount: 0,
    levelData: Buffer.from([9, 9])
  });
  assert.deepEqual(f.levels.loadLevelData(70).payload, Buffer.from([1, 2, 3]), 'existing cache wins');
});
