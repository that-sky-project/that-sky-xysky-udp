import { PacketIds } from '../protocol/PacketIds.ts';
import { ConnectionState } from './states.ts';

const ALLOWED_BY_STATE: Record<string, Set<any>> = Object.freeze({
  [ConnectionState.CONNECTED]: new Set(),
  [ConnectionState.PENDING]: new Set([PacketIds.JoinGame]),
  [ConnectionState.ACTIVE]: new Set([PacketIds.LevelUpdate, PacketIds.GameMsg, PacketIds.MoveResult, PacketIds.NetTimePing]),
  [ConnectionState.MOVING]: new Set([PacketIds.MoveResult]),
  [ConnectionState.CLOSED]: new Set()
});

export class PacketDispatcher {

  declare handlers: any;
  declare context: any;
  constructor({ context }: any) {
    this.handlers = new Map();
    this.context = context;
  }

  register(packetId: any, handlerFn: any) {
    this.handlers.set(packetId, handlerFn);
    return this;
  }

  dispatch(session: any, packet: any) {
    const allowed = ALLOWED_BY_STATE[session.state];
    if (allowed && !allowed.has(packet.id)) {
      this.context.logger.debug({ sessionId: session.id, state: session.state, id: packet.id, name: packet.name }, 'packet rejected by connection state');
      return false;
    }
    const handler = this.handlers.get(packet.id);
    if (!handler) {
      this.context.logger.debug({ id: packet.id, name: packet.name }, 'packet handler not implemented');
      return;
    }
    handler(session, packet.payload, this.context);
    return true;
  }
}
