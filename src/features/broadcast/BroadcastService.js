export class BroadcastService {
  constructor({ codec, transport, sessions, metrics, packetDebug }) {
    this.codec = codec;
    this.transport = transport;
    this.sessions = sessions;
    this.metrics = metrics;
    this.packetDebug = packetDebug;
  }

  send(session, packet, options = { reliable: true }) {
    const buffer = this.codec.encodeServer(packet, session);
    this.metrics?.packetBytes?.inc({ direction: 'server' }, buffer.length);
    this.packetDebug?.log('s2c', packet, {
      peerId: session.peerId?.toString?.(),
      sessionId: session.id
    });
    return this.transport.send(session.peerId, buffer, options);
  }

  broadcast(packet, { exceptSession, playerOnly = true, includeMoving = false, channel = 0, reliable = true, onDeliver } = {}) {
    this._iterateSessions({ exceptSession, playerOnly, includeMoving }, session => {
      const result = this.send(session, packet, { channel, reliable });
      if (typeof result === 'number' && result < 0) return;
      onDeliver?.(session);
    });
  }

  broadcastEncoded(buffer, { exceptSession, playerOnly = true, includeMoving = false, channel = 0, reliable = true, onDeliver } = {}) {
    this.metrics?.packetBytes?.inc({ direction: 'server' }, buffer.length);
    this._iterateSessions({ exceptSession, playerOnly, includeMoving }, session => {
      const result = this.transport.send(session.peerId, buffer, { channel, reliable });
      if (typeof result === 'number' && result < 0) return;
      onDeliver?.(session);
    });
  }

  _iterateSessions({ exceptSession, playerOnly = true, includeMoving = false }, fn) {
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

function isPlayerSession(session) {
  return typeof session.isPlayerSession === 'function'
    ? session.isPlayerSession()
    : isActiveSession(session);
}

function isActiveSession(session) {
  return typeof session.isActive === 'function' ? session.isActive() : Boolean(session.player);
}
