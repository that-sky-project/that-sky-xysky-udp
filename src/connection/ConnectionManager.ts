import { ConnectionSession } from './ConnectionSession.ts';

export class ConnectionManager {

  declare roomId: any;
  declare sessions: any;
  constructor({ roomId }: any = {}) {
    this.roomId = roomId;
    this.sessions = new Map();
  }

  get size() {
    return this.sessions.size;
  }

  add(peerId: any) {
    const session = new ConnectionSession({ peerId, roomId: this.roomId });
    this.sessions.set(peerId, session);
    return session;
  }

  get(peerId: any) {
    return this.sessions.get(peerId);
  }

  remove(peerId: any, expectedSession: any) {
    const session = this.sessions.get(peerId);
    if (expectedSession && session !== expectedSession) return undefined;
    if (session) {
      session.close();
      this.sessions.delete(peerId);
    }

    return session;
  }

  setRoomId(roomId: any) {
    this.roomId = roomId;
    for (const session of this.sessions.values()) {
      session.roomId = roomId;
    }
  }

  list() {
    return Array.from(this.sessions.values());
  }
}
