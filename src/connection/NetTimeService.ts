import { performance } from 'node:perf_hooks';
import { PacketIds } from '../protocol/PacketIds.ts';
import { sendPacket } from '../features/broadcast/sendPacket.ts';
import type { ConnectionSession } from './ConnectionSession.ts';

const MAX_PENDING_PINGS = 16;
const unixSeconds = () => (performance.timeOrigin + performance.now()) / 1000;

export class NetTimeService {
  readonly broadcaster: any;
  readonly logger: any;
  readonly clock: () => number;

  constructor({ broadcaster, logger, clock = unixSeconds }: any) {
    this.broadcaster = broadcaster;
    this.logger = logger;
    this.clock = clock;
  }

  receive(session: ConnectionSession, requestId: number) {
    const queue = session.pendingPings;
    if (queue.length >= MAX_PENDING_PINGS) queue.shift();
    queue.push({ requestId, receivedAt: this.clock() });
  }

  flush(players: { session: ConnectionSession }[]) {
    const sentAt = this.clock();
    for (const { session } of players) {
      const queue = session.pendingPings;
      if (!queue.length) continue;
      for (const { requestId, receivedAt } of queue.splice(0)) {
        try {
          sendPacket(this.broadcaster, session, {
            id: PacketIds.NetTimePong,
            payload: { requestId, serverTime: receivedAt, offset: Math.max(0, sentAt - receivedAt) }
          }, undefined, 'NetTimePong send failed to queue');
        } catch (err) {
          this.logger?.warn?.({ sessionId: session.id, requestId, err }, 'NetTimePong send failed');
        }
      }
    }
  }
}
