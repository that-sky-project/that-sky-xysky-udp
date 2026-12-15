import { PacketIds } from '../../protocol/PacketIds.ts';

export function handlePing(session: any, payload: any, { broadcaster, clock }: any) {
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
