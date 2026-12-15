import { randomUUID } from 'node:crypto'
import { createRoomId } from '../domain/RoomId.ts'
import { ErrorCode } from './errorCodes.ts'
import { websocketImpl as productionWebsocketImpl, websocketImplWithToken } from './WebSocketAdapter.ts'

const OPEN = 1
const QUEUE_LIMIT = 256
const COMMAND_CACHE_LIMIT = 512
const LIVENESS_TICK_MS = 5000
const MANAGER_SILENCE_LIMIT_MS = 20_000

/**
 * Floor for `physicalPlayers` on one telemetry frame.
 *
 * A full frame lists the whole roster, so its player count is the floor. A delta
 * only carries changed players, so its count says nothing about the roster size;
 * the caller's snapshot stays authoritative there.
 */
function currentRosterSize (client: any, players: any, delta: boolean, removed: any): number {
  if (delta) {
    const previous = client.lastPublishedRosterSize
    return Math.max(0, (previous ?? 0) - (Array.isArray(removed) ? removed.length : 0))
  }
  const size = Array.isArray(players) ? players.length : 0
  client.lastPublishedRosterSize = size
  return size
}

export class QwdClient {  declare transport: any;
  declare url: any;

  declare onConnected: any;
  declare stopped: any;
  declare room: any;
  declare startedAt: any;
  declare everConnected: any;
  declare identity: any;
  declare socket: any;
  declare connected: any;
  declare commandChain: any;
  declare lastActivityAt: any;
  declare commandResults: any;
  declare pendingCommandTasks: any;
  declare connectionEpoch: any;
  declare onRoomIdConflict: any;
  declare lastOfflineWarnAt: any;
  declare websocketImpl: any;
  declare nodeId: any;
  declare stopPromise: any;
  declare queuedCommands: any;
  declare onTransportDropped: any;
  declare onCommand: any;
  declare logger: any;
  declare snapshot: any;
  declare listeners: any;
  declare stopping: any;
  declare queue: any;
  declare offlineLogged: any;
  declare droppedFrames: any;
  declare livenessTimer: any;
  declare backpressureLimitBytes: any;
  constructor ({
    url,
    room,
    identity,
    logger,
    onCommand,
    onRoomIdConflict,
    onConnected,
    onTransportDropped,
    snapshot,
    token = '',
    websocketImpl = productionWebsocketImpl,
    backpressureLimitBytes = 1024 * 1024
  }: any) {
    // A token switches to the authenticating adapter unless a caller injected
    // its own transport for tests.
    this.websocketImpl =
      token === '' || websocketImpl !== productionWebsocketImpl
        ? websocketImpl
        : websocketImplWithToken(token)
    this.backpressureLimitBytes = backpressureLimitBytes
    this.commandResults = new Map()
    this.queuedCommands = 0
    this.connectionEpoch = 0
    this.url = url
    this.room = room
    // Runtime owns this mutable identity. Configuration is never an id fallback.
    this.identity = identity
    this.nodeId = randomUUID()
    this.logger = logger
    this.onCommand = onCommand
    this.onRoomIdConflict = onRoomIdConflict
    this.onConnected = onConnected
    this.onTransportDropped = onTransportDropped
    this.snapshot = snapshot
    this.socket = null
    this.transport = null
    this.listeners = null
    this.queue = []
    this.droppedFrames = 0
    this.connected = false
    this.stopped = true
    this.commandChain = Promise.resolve()
    this.pendingCommandTasks = new Set()
    this.stopPromise = null
    this.stopping = false
    this.lastActivityAt = 0
    this.livenessTimer = null
    this.lastOfflineWarnAt = 0
    this.startedAt = 0
    this.everConnected = false
    this.offlineLogged = false
  }

  start () {
    if (!this.url || !this.stopped || this.stopping) return
    this.stopPromise = null
    this.stopped = false
    this.startedAt = Date.now()
    try {
      const endpoint = new URL(this.url)
      endpoint.searchParams.set('v', '1')
      endpoint.searchParams.set('node', this.nodeId)
      const transport = this.websocketImpl({
        url: endpoint.toString(),
        onActivity: () => { if (!this.stopped && this.transport === transport) this.markAlive() },
        onAttempt: () => {
          if (this.stopped || this.transport !== transport) return
          this.connected = false
          this.stopLivenessWatch()
          this.nextEpoch()
        }
      })
      this.transport = transport
      const socket = this.socket = transport.socket
      const current = () => !this.stopped && this.transport === transport
      this.listeners = {
        open: () => {
          if (!current()) return
          this.nextEpoch()
          this.connected = true
          this.markAlive()
          this.logger.info?.({ endpoint: endpoint.toString(), roomId: this.identity.id }, 'qwd websocket connected')
          const discardedQueuedFrames = this.queue.length
          this.queue.length = 0
          if (discardedQueuedFrames > 0) {
            const fields = { roomId: this.identity.id, discardedQueuedFrames }
            if (this.everConnected) this.logger.warn?.(fields, 'qwd reconnected; discarded queued frames, full resync follows')
            else this.logger.debug?.(fields, 'discarded frames queued before the first connection; full resync follows')
          }
          this.everConnected = true
          this.offlineLogged = false
          this.publish('node.ready', { roomId: this.identity.id, ...this.occupancy(), timestamp: Date.now() })
          this.announceRoom()
          if (this.connected) {
            this.startLivenessWatch(endpoint.toString())
            this.onConnected?.()
          }
        },
        message: (event: any) => {
          if (!current() || !this.connected) return
          this.markAlive()
          this.receiveCommand(event.data, transport, this.connectionEpoch)
        },
        close: (event: any) => {
          if (!current()) return
          this.connected = false
          this.nextEpoch()
          this.stopLivenessWatch()
          this.onTransportDropped?.()
          this.logger.warn?.({ code: event.code, reason: event.reason, endpoint: endpoint.toString() }, 'qwd websocket closed')
          // RW alone owns retries and backoff; retain the same RW object.
        },
        error: (event: any) => {
          if (!current()) return
          this.logger.warn?.({ err: event.error ?? event, endpoint: endpoint.toString() }, 'qwd websocket error')
          // RW may have called close() on a failed handshake. Bound that native
          // close even when the remote peer never completes the handshake.
          transport.terminate()
        }
      }
      for (const [type, listener] of Object.entries(this.listeners)) socket.addEventListener(type, listener)
      socket.reconnect()
    } catch (error) {
      void this.stop().catch((cleanupError: any) => this.logger.error?.({ err: cleanupError }, 'qwd startup cleanup failed'))
      throw error
    }
  }

  stop () {
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    this.stopped = true
    this.connected = false
    this.nextEpoch()
    this.stopLivenessWatch()
    const transport = this.transport
    if (this.socket && this.listeners) {
      for (const [type, listener] of Object.entries(this.listeners)) this.socket.removeEventListener(type, listener)
    }
    this.listeners = null
    this.transport = null
    this.socket = null
    this.queue.length = 0
    transport?.dispose()
    // Include commands from retired connection epochs, not only the current
    // commandChain. Runtime awaits this before clearing its domain stores.
    this.stopPromise = Promise.allSettled([...this.pendingCommandTasks]).then(() => {
      this.stopping = false
    })
    return this.stopPromise
  }

  nextEpoch () {
    this.connectionEpoch++
    this.commandResults.clear()
    this.queuedCommands = 0
    this.commandChain = Promise.resolve()
  }

  isCurrent (transport: any, epoch: any) {
    return !this.stopped && this.connected && this.transport === transport && this.connectionEpoch === epoch && this.socket?.readyState === OPEN
  }

  dropTransport (transport = this.transport) {
    if (!transport || transport !== this.transport || this.stopped) return
    this.connected = false
    this.nextEpoch()
    this.stopLivenessWatch()
    transport.terminate()
  }

  publish (event: any, data: any) {
    // Protocol event envelope: { v: 1, event: { _tag, ...fields } }.
    const envelope = { v: 1, event: { _tag: event, ...data } }
    const message = JSON.stringify(envelope)
    const online = this.connected && this.socket?.readyState === OPEN
    if (online && this.socket.bufferedAmount + Buffer.byteLength(message) > this.backpressureLimitBytes) {
      this.logger.warn?.({ event }, 'QWD send rejected: backpressure')
      return false
    }
    if (!online) {
      const at = Date.now()
      const worthWarning = this.everConnected || (this.startedAt > 0 && at - this.startedAt >= 10_000)
      if (this.url && !this.stopped && worthWarning && at - this.lastOfflineWarnAt >= 30_000) {
        this.lastOfflineWarnAt = at
        this.logger.warn?.({ roomId: this.identity.id, event, queued: this.queue.length }, 'qwd offline; frames are queued and the manager will be resynced on reconnect')
      } else if (!this.everConnected && !this.offlineLogged) {
        this.offlineLogged = true
        this.logger.debug?.({ roomId: this.identity.id, event }, 'waiting for the qwd connection')
      }
      // Queue a deep copy of the serialized payload, not the caller's object: a
      // caller that mutates its payload afterwards must not change a queued frame.
      const entry = { event, data: (JSON.parse(message) as { event: any }).event }
      if (event === 'room.telemetry') {
        const index = this.queue.findIndex((entry: any) => entry.event === event)
        if (index >= 0) { this.queue[index] = entry; return true }
      }
      if (this.queue.length >= QUEUE_LIMIT) {
        this.droppedFrames++
        if (this.droppedFrames === 1 || this.droppedFrames % 100 === 0) this.logger.warn?.({ dropped: this.droppedFrames, event }, 'qwd publish queue full; frame dropped')
        return false
      }
      this.queue.push(entry)
      return true
    }
    return this.send(message, { event })
  }

  send (message: any, fields: any, transport = this.transport, epoch = this.connectionEpoch) {
    if (!this.isCurrent(transport, epoch)) return false
    let failed = false
    try {
      const accepted = transport.send(message, (error: any) => {
        if (!error || !this.isCurrent(transport, epoch)) return
        failed = true
        this.logger.warn?.({ err: error, ...fields }, 'QWD send failed')
        this.dropTransport(transport)
      })
      if (accepted === false) {
        this.logger.warn?.(fields, 'QWD send rejected: native socket offline')
        this.dropTransport(transport)
        return false
      }
      return !failed
    } catch (error) {
      this.logger.warn?.({ err: error, ...fields }, 'QWD send failed')
      this.dropTransport(transport)
      return false
    }
  }

  publishTelemetry (players: any, seq = 0, framing: any = null) {
    const delta = framing?.kind === 'delta'
    const occupancy = this.occupancy()
    const data: Record<string, any> = {
      roomId: this.identity.id,
      seq,
      kind: delta ? 'delta' : 'full',
      players,
      timestamp: Date.now(),
      ...occupancy,
      // The roster in this frame is authoritative for the floor: a frame that
      // claims fewer physical players than it lists is rejected by the manager,
      // so physicalPlayers can never be below the payload's player count.
      physicalPlayers: Math.max(occupancy.physicalPlayers, currentRosterSize(this, players, delta, framing?.removedPlayers))
    }
    if (delta) {
      data.baseSeq = framing.baseSeq
      data.removedPlayers = framing.removedPlayers ?? []
    }
    return this.publish('room.telemetry', { telemetry: data })
  }

  occupancy () {
    const state: any = this.snapshot?.() ?? {}
    const capacity = state.capacity ?? this.room.maxPeers ?? 8
    const players = state.players ?? 0
    return { capacity, physicalPlayers: state.physicalPlayers ?? players,
      activePlayers: state.activePlayers ?? players, reservedSlots: state.reservedSlots ?? 0,
      version: state.version ?? 0, load: capacity > 0 ? Math.min(1, (state.physicalPlayers ?? players) / capacity) : 0 }
  }

  announceRoom () {
    const state = this.snapshot?.() ?? {}
    return this.publish('room.created', {
      roomId: this.identity.id,
      udpHost: this.room.publicHost,
      udpPort: this.room.publicPort,
      capacity: state.capacity ?? 8,
      players: state.players ?? 0,
      version: state.version ?? 1
    })
  }

  receiveCommand (data: any, transport: any, epoch: any) {
    let command
    try {
      const parsed = JSON.parse(data.toString())
      if (!parsed?.cmd) return
      // Protocol command envelope: { v: 1, id, cmd: { _tag, ...fields } }.
      // The handler receives the normalized { v, id, cmd, data } shape.
      const cmd = parsed.cmd
      if (typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1 ||
        typeof cmd !== 'object' || cmd === null || Array.isArray(cmd) ||
        typeof cmd._tag !== 'string' || !cmd._tag.trim() ||
        !Number.isSafeInteger(parsed.id) || parsed.id < 1) {
        throw new Error('invalid QWD command envelope')
      }
      const { _tag, ...fields } = cmd
      command = { v: parsed.v, id: parsed.id, cmd: _tag, data: fields }
    } catch (error) {
      this.logger.warn?.({ err: error }, 'invalid qwd command')
      return
    }
    if (this.queuedCommands >= QUEUE_LIMIT) {
      this.sendAck(command.id, ErrorCode.INTERNAL, { message: 'command queue full' }, this.socket, epoch)
      return
    }
    this.queuedCommands++
    const task = this.commandChain.then(async () => {
      if (!this.isCurrent(transport, epoch)) return
      const fingerprint = JSON.stringify(command)
      let cached = this.commandResults.get(command.id)
      if (cached && cached.fingerprint !== fingerprint) throw new Error('command id reused with different content')
      if (!cached) {
        let result
        try {
          if (command.cmd === 'room.id_conflict') {
            const previousId = this.identity.id
            const newId = createRoomId()
            // The runtime callback is the sole identity writer.
            await this.onRoomIdConflict?.(newId, previousId)
            if (!this.isCurrent(transport, epoch)) return
            this.logger.warn?.({ previousRoomId: previousId, roomId: this.identity.id }, 'qwd room id conflict; regenerated room id')
            this.announceRoom()
            result = { code: ErrorCode.OK }
          } else result = await this.onCommand?.(command)
        } catch (error) {
          result = { code: ErrorCode.INTERNAL, data: { message: error?.message ?? String(error) } }
        }
        if (!this.isCurrent(transport, epoch)) return
        cached = { fingerprint, code: result?.code ?? 0, data: result?.data }
        this.commandResults.set(command.id, cached)
        while (this.commandResults.size > COMMAND_CACHE_LIMIT) this.commandResults.delete(this.commandResults.keys().next().value)
      }
      this.sendAck(command.id, cached.code, cached.data, this.socket, epoch)
    }).catch((error: any) => {
      this.sendAck(command.id, ErrorCode.INTERNAL, { message: error.message }, this.socket, epoch)
    }).finally(() => {
      if (epoch === this.connectionEpoch) this.queuedCommands--
      this.pendingCommandTasks.delete(task)
    })
    this.pendingCommandTasks.add(task)
    this.commandChain = task
  }

  startLivenessWatch (endpoint: any) {
    this.stopLivenessWatch()
    this.livenessTimer = setInterval(() => {
      if (!this.connected || this.socket?.readyState !== OPEN) return
      const silentFor = Date.now() - this.lastActivityAt
      if (silentFor > MANAGER_SILENCE_LIMIT_MS) {
        this.logger.warn?.({ endpoint, silentForMs: silentFor }, 'qwd silent too long; dropping connection')
        this.dropTransport()
        return
      }
      try { this.transport.ping() } catch (error) {
        this.logger.debug?.({ err: error, endpoint }, 'qwd heartbeat ping failed')
        this.dropTransport()
      }
    }, LIVENESS_TICK_MS)
    this.livenessTimer.unref?.()
  }

  stopLivenessWatch () {
    if (this.livenessTimer) clearInterval(this.livenessTimer)
    this.livenessTimer = null
  }

  markAlive (now = Date.now()) { this.lastActivityAt = now }

  sendAck (id: any, code: any, data: any, socket = this.socket, epoch = this.connectionEpoch) {
    if (socket !== this.socket || !this.isCurrent(this.transport, epoch) || !Number.isSafeInteger(id) || id < 0) return false
    const message = JSON.stringify({ v: 1, id, code, data })
    if (socket.bufferedAmount + Buffer.byteLength(message) > this.backpressureLimitBytes) {
      this.logger.warn?.({ id }, 'QWD ACK rejected: backpressure')
      this.dropTransport()
      return false
    }
    return this.send(message, { id }, this.transport, epoch)
  }
}
