export class BroadcastService {

  declare metrics: any;
  declare transport: any;
  declare packetDebug: any;
  declare sessions: any;
  declare codec: any;
  constructor({ codec, transport, sessions, metrics, packetDebug }: any) {
    this.codec = codec;
    this.transport = transport;
    this.sessions = sessions;
    this.metrics = metrics;
    this.packetDebug = packetDebug;
  }

  send(session: any, packet: any, options: any = { reliable: true }) {
    const buffer = this.codec.encodeServer(packet, session);
    this.metrics?.packetBytes?.inc({ direction: 'server' }, buffer.length);
    this.packetDebug?.log('s2c', packet, {
      peerId: session.peerId?.toString?.(),
      sessionId: session.id
    });
    return this.transport.send(session.peerId, buffer, options);
  }

  broadcast(packet: any, { exceptSession, playerOnly = true, includeMoving = false, channel = 0, reliable = true, onDeliver }: any = {}) {
    this._iterateSessions({ exceptSession, playerOnly, includeMoving }, (session: any) => {
      const result = this.send(session, packet, { channel, reliable });
      if (typeof result === 'number' && result < 0) return;
      onDeliver?.(session);
    });
  }

  broadcastEncoded(buffer: any, { exceptSession, playerOnly = true, includeMoving = false, channel = 0, reliable = true, onDeliver }: any = {}) {
    this.metrics?.packetBytes?.inc({ direction: 'server' }, buffer.length);
    this._iterateSessions({ exceptSession, playerOnly, includeMoving }, (session: any) => {
      const result = this.transport.send(session.peerId, buffer, { channel, reliable });
      if (typeof result === 'number' && result < 0) return;
      onDeliver?.(session);
    });
  }

  _iterateSessions({ exceptSession, playerOnly = true, includeMoving = false }: any, fn: any) {
    for (const session of this.sessions.list()) {
      if (session.closed || session === exceptSession) {
        continue;
      }
      if (playerOnly) {
        const eligible = includeMoving ? isPlayerSession(session) : isActiveSession(session);
        if (!eligible) continue;
      }
      fn(session);
    }
  }
}

function isPlayerSession(session: any) {
  return typeof session.isPlayerSession === 'function'
    ? session.isPlayerSession()
    : isActiveSession(session);
}

function isActiveSession(session: any) {
  return typeof session.isActive === 'function' ? session.isActive() : Boolean(session.player);
}
