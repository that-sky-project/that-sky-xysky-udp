import type { ConnectionSession } from '../ConnectionSession.ts';
import type { NetTimeService } from '../NetTimeService.ts';

export function handlePing(session: ConnectionSession, payload: { requestId: number }, { netTime }: { netTime: NetTimeService }) {
  netTime.receive(session, payload.requestId);
}
