import { PacketIds } from '../../protocol/PacketIds.ts';
import { activePlayers, activePlayersInLevel } from '../../domain/playerQueries.ts';

/** GameMsg envelopes always use the recipient's generation, not the sender's. */
export class GameMessageDelivery {

  declare broadcaster: any;
  declare players: any;
  constructor({ players, broadcaster }: any) {
    this.players = players;
    this.broadcaster = broadcaster;
  }

  activePlayers() { return activePlayers(this.players); }
  activeInLevel(levelId: any) { return activePlayersInLevel(this.players, levelId); }

  send(target: any, payload: any) {
    return this.broadcaster.send(target.session, {
      id: PacketIds.GameMsg,
      payload: { ...payload, levelChangeCount: target.lvSeq }
    });
  }

  snapshot(target: any, type: any, frame: any, sourcePlayer = 0) {
    return this.send(target, {
      type,
      sourcePlayer,
      snapshot: { sequence: frame.sequence, base: frame.base, checksum: frame.checksum },
      payload: frame.payload
    });
  }

  relay(source: any, sourceSession: any, payload: any) {
    let forwarded = 0;
    for (const target of this.activeInLevel(source.levelId)) {
      if (target === source || target.session === sourceSession) continue;
      this.send(target, payload);
      forwarded++;
    }
    return forwarded;
  }
}
