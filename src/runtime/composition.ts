import { PacketCodec } from '../protocol/PacketCodec.ts'
import { ConnectionManager } from '../connection/ConnectionManager.ts'
import { NetTimeService } from '../connection/NetTimeService.ts'
import { PacketDispatcher } from '../connection/PacketDispatcher.ts'
import { registerAllHandlers } from '../connection/handlers/index.ts'
import { PlayerStore } from '../domain/PlayerStore.ts'
import { LevelStateStore } from '../domain/LevelStateStore.ts'
import { RoomDirectory } from '../domain/RoomDirectory.ts'
import { EnetServer } from '../transport/EnetServer.ts'
import { BroadcastService } from '../features/broadcast/BroadcastService.ts'
import { JoinService } from '../features/join/JoinService.ts'
import { LevelService } from '../features/level/LevelService.ts'
import { GameMessageService } from '../features/gamemsg/GameMessageService.ts'
import { MoveService } from '../features/move/MoveService.ts'
import { QwdClient } from '../qwd/QwdClient.ts'
import { RoomIdentity } from '../qwd/RoomIdentity.ts'
import { QwdTelemetry } from '../qwd/QwdTelemetry.ts'
import { RoomReservations } from '../qwd/RoomReservations.ts'
import { MigrationRosters } from '../qwd/MigrationRosters.ts'
import { PacketDebugLog } from '../observability/debugPackets.ts'
import { PeerEventHandler } from './PeerEventHandler.ts'
import { TickLoop } from './TickLoop.ts'
import { RoomTick } from './RoomTick.ts'
import { RoomServer } from './RoomServer.ts'
import { AuthorityElectionGate } from './AuthorityElectionCoordinator.ts'
import { dispatchQwdCommand } from './QwdCommands.ts'
import { createPlayerLifecycle } from './playerLifecycle.ts'
import { ROOM_CAPACITY } from '@that-sky/qwd-protocol'

export function createRoomApplication ({ config, logger, metrics, onFatalError }: any) {
  const identity = new RoomIdentity()
  const room = config.room
  const codec = new PacketCodec()
  const packetDebug = new PacketDebugLog({ logger, enabled: config.debug.packets, channels: config.debug.channels })
  const sessions = new ConnectionManager({ roomId: identity.id })
  const players = new PlayerStore({ maxPlayers: ROOM_CAPACITY })
  const levels = new LevelStateStore({ roomId: identity.id, logger })
  const rooms = new RoomDirectory()
  const transport = new EnetServer({ ...room, logger })
  const broadcaster = new BroadcastService({ codec, transport, sessions, metrics, packetDebug })
  // QWD callbacks are deferred until start; all domain services are complete then.
  let qwd: any
  const telemetry = new QwdTelemetry({ players, levels, publishTelemetry: (...args: any[]) => qwd.publishTelemetry(...args) })
  const pushRoster = () => { try { telemetry.pushNow() } catch {} }
  const levelService = new LevelService({
    players, levels, broadcaster, logger,
    onLevelChanged: pushRoster,
    pendingResetTtlMs: room.moveTimeoutMs + 10_000
  })
  // Roster changes publish a fresh mirror revision instead of a wire event.
  const publish = (event: any, data: any) => {
    if (event === 'player.join' || event === 'player.leave') return pushRoster()
    return qwd.publish(event, data)
  }
  const reservations = new RoomReservations({ players, identity, publish })
  const migrationRosters = new MigrationRosters({ players, reservations, logger })
  const moveService = new MoveService({
    players, rooms, broadcaster, transport, levelService, logger,
    moveTimeoutMs: room.moveTimeoutMs,
    onSessionActive: (session: any) => joinService.resyncRoster(session),
    onMoveResult: (move: any, accepted: any) => {
      if (!move.transactionId) return
      publish('move.result', {
        roomId: identity.id, moveId: move.transactionId,
        phase: 'source_ack', accepted,
        movedPlayerIds: accepted ? [move.playerUuid] : [],
        failedPlayerIds: accepted ? [] : [move.playerUuid],
        ...(accepted ? {} : { reason: (move.recovery === 'timeout' ? 'move_timeout' : `client_move_result_${move.result}`).slice(0, 128) })
      })
    }
  })
  const playerLifecycle = createPlayerLifecycle({
    identity, publish, sessions, players, levelService, transport, broadcaster, moveService, reservations, metrics, logger
  })
  moveService.finalizeSession = playerLifecycle.finalizeSession
  const joinService = new JoinService({
    players, levels, levelService, broadcaster, logger, metrics, migration: migrationRosters,
    onPlayerJoined: playerLifecycle.joined, onEvict: playerLifecycle.evicted
  })
  const gameMessageService = new GameMessageService({
    players, levels, broadcaster, logger, stateDecode: room.playerStateDecode, packetDebug, metrics
  })
  const authorityElectionGate = new AuthorityElectionGate()
  levels.onAuthorityElected((levelId: any, authority: any, targetPlayer: any) => {
    if (authorityElectionGate.isSuppressed(levelId)) return
    const targets = targetPlayer ? [targetPlayer] : players.listActiveInLevel(levelId).filter(player => player.levelReady)
    for (const player of targets) {
      gameMessageService.sendElect(player, authority, levels.loadLevelData(levelId))
      player.lastAuthoritySync = `${levelId}:${player.lvSeq}:${authority.id}:${levels.getAuthorityVersion(levelId)}`
    }
  })
  const netTime = new NetTimeService({ broadcaster, logger })
  const dispatcher = new PacketDispatcher({ context: Object.freeze({
    joinService, levelService, gameMessageService, moveService,
    broadcaster, logger, netTime, transport,
    finalizeSession: playerLifecycle.finalizeSession
  }) })
  registerAllHandlers(dispatcher)
  const peerHandler = new PeerEventHandler({
    config: room, sessions, codec, dispatcher, players, levelService, moveService,
    broadcaster, transport, metrics, logger, packetDebug,
    onPlayerLeft: playerLifecycle.notifyLeft, finalizeSession: playerLifecycle.finalizeSession
  })
  const commands = Object.freeze({
    identity, players, reservations, telemetry, migrationRosters, moveService,
    qwd: { publish }
  })
  qwd = new QwdClient({
    url: config.qwd.url, room, identity, logger,
    token: config.qwd.token ?? '',
    snapshot: () => ({ players: players.size, ...reservations.facts(telemetry.version) }),
    onCommand: (command: any) => {
      packetDebug.logChannel('qwdCommand', { cmd: command?.cmd, roomId: command?.data?.roomId }, 'qwd command')
      reservations.expire()
      return dispatchQwdCommand(command, commands)
    },
    onRoomIdConflict: (roomId: any) => {
      identity.id = roomId
      sessions.setRoomId(roomId)
      levels.roomId = roomId
    },
    onConnected: () => {
      logger.info({ roomId: identity.id, players: players.size }, 'qwd connected; publishing full snapshot')
      telemetry.forceFull()
    },
    onTransportDropped: () => reservations.transportDropped()
  })
  const tick = new RoomTick({
    players, sessions, metrics, netTime, gameMessageService, moveService, levelService,
    reservations, migrationRosters, telemetry
  })
  const snapshotLoop = room.snapshotIntervalMs
    ? new TickLoop({ intervalMs: room.snapshotIntervalMs, onTick: () => tick.syncSnapshots(), logger })
    : null
  const tickLoop = new TickLoop({ tickRate: room.tickRate, onTick: () => tick.tick(!snapshotLoop), logger })
  return new RoomServer({
    identity, transport, qwd, tickLoop, snapshotLoop, tick, peerHandler,
    sessions, players, reservations, migrationRosters, logger, onFatalError
  })
}
