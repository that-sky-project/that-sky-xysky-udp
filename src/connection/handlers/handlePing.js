import { PacketIds } from '../../protocol/PacketIds.js';

export function handlePing(session, payload, { broadcaster, clock }) {
  const now = clock();
  broadcaster.send(session, {
    id: PacketIds.NetTimePong,
    payload: {
      requestId: payload.requestId,
      serverTime: now,
      offset: 0
    }
  });
}
