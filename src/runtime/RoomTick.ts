import { activePlayers } from '../domain/playerQueries.ts'
import type { NetTimeService } from '../connection/NetTimeService.ts'

export class RoomTick {
  declare netTime: NetTimeService;

  declare metrics: any;
  declare levelService: any;
  declare reservations: any;
  declare players: any;
  declare migrationRosters: any;
  declare gameMessageService: any;
  declare sessions: any;
  declare telemetry: any;
  declare moveService: any;
  #closed = false

  constructor ({ players, sessions, metrics, netTime, gameMessageService, moveService, levelService,
    reservations, migrationRosters, telemetry }: any) {
    this.netTime = netTime
    this.players = players
    this.sessions = sessions
    this.metrics = metrics
    this.gameMessageService = gameMessageService
    this.moveService = moveService
    this.levelService = levelService
    this.reservations = reservations
    this.migrationRosters = migrationRosters
    this.telemetry = telemetry
  }

  syncSnapshots () {
    if (this.#closed) return
    const players = activePlayers(this.players)
    this.netTime.flush(players)
    this.gameMessageService.syncPlayerStates(players)
    this.gameMessageService.sendSnapshotAcks(players)
  }

  tick (includeSnapshots = true) {
    if (this.#closed) return
    this.migrationRosters.expire()
    this.reservations.expire()
    this.moveService.expireStuckMoves()
    this.levelService?.expirePendingLevelResets()
    this.metrics.connectedPeers.set(this.sessions.size)
    this.metrics.onlinePlayers.set(this.players.size)
    if (includeSnapshots) this.syncSnapshots()
    this.gameMessageService.syncLevelData()
    this.telemetry.publish()
  }

  async stop () {
    this.#closed = true
  }
}
