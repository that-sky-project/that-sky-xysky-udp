import { StateError } from '../errors.ts';
import { ConnectionState, TRANSITIONS } from './states.ts';

let nextSessionId = 1;

export { ConnectionState };

export class ConnectionSession {
  declare connectedAt: any;
  declare roomId: any;
  declare id: any;
  declare rosterIds: any;
  declare lastPacketAt: any;
  declare peerId: any;
  declare state: any;
  declare badPackets: any;
  readonly pendingPings: { requestId: number; receivedAt: number }[] = [];

  declare player: any;
  declare connMagic: any;
  declare closed: any;
  constructor({ peerId, roomId }: any) {
    this.id = nextSessionId++;
    this.peerId = peerId;
    this.roomId = roomId;
    this.connectedAt = Date.now();
    this.lastPacketAt = this.connectedAt;
    this.player = null;
    this.state = ConnectionState.CONNECTED;
    this.closed = false;
    this.badPackets = 0;
    this.connMagic = null;
    this.rosterIds = new Set();
  }

  markPacket(now = Date.now()) {
    this.lastPacketAt = now;
  }

  attachPlayer(player: any) {
    this.player = player;
  }

  transition(nextState: any) {
    if (nextState === this.state) {
      return this.state;
    }
    if (!TRANSITIONS[this.state as keyof typeof TRANSITIONS]?.has(nextState)) {
      throw new StateError('invalid connection state transition', {
        sessionId: this.id,
        from: this.state,
        to: nextState
      });
    }
    this.state = nextState;
    if (nextState !== ConnectionState.ACTIVE) this.pendingPings.length = 0;
    this.closed = nextState === ConnectionState.CLOSED;
    return this.state;
  }

  is(state: any) {
    return this.state === state;
  }

  isActive() {
    return this.state === ConnectionState.ACTIVE;
  }

  isPlayerSession() {
    return this.state === ConnectionState.ACTIVE || this.state === ConnectionState.MOVING;
  }

  close() {
    if (this.state !== ConnectionState.CLOSED) {
      this.transition(ConnectionState.CLOSED);
    }
  }

  registerBadPacket() {
    this.badPackets += 1;
    return this.badPackets;
  }

  toApi() {
    return {
      id: this.id,
      roomId: this.roomId,
      peerId: this.peerId.toString(),
      state: this.state,
      connectedAt: this.connectedAt,
      lastPacketAt: this.lastPacketAt,
      playerId: this.player?.id,
      badPackets: this.badPackets,
      rosterIds: Array.from(this.rosterIds)
    };
  }
}
