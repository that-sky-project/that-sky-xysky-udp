import { Player } from './Player.ts';
import { StateError } from '../errors.ts';

export class PlayerStore {

  declare playersByUuid: Map<string, any>;
  declare playersBySession: Map<any, any>;
  declare maxPlayers: any;
  declare netIdCount: any;
  declare playersById: Map<number, any>;
  declare reservedIds: Set<number>;
  constructor({ maxPlayers = 8 }: any = {}) {
    this.maxPlayers = maxPlayers;
    this.playersById = new Map();
    this.playersBySession = new Map();
    this.playersByUuid = new Map();
    this.reservedIds = new Set();
    this.netIdCount = 0;
  }

  get size() {
    return this.playersById.size;
  }

  add({ session, uuid, levelId, netVersion, levelChangeCount, id, clientInfo }: any) {
    if (this.size >= this.maxPlayers) {
      throw new StateError('room player limit reached', { maxPlayers: this.maxPlayers });
    }
    if (this.playersBySession.has(session.id)) {
      throw new StateError('session already has a player', { sessionId: session.id });
    }
    const uuidKey = uuid.toString();
    if (this.playersByUuid.has(uuidKey)) {
      throw new StateError('uuid already has an active player', { uuid: uuidKey });
    }

    const playerId = id === undefined ? this.allocateId() : this.claimId(id);
    const player = new Player({ id: playerId, uuid, session, levelId, netVersion, levelChangeCount, clientInfo });

    this.playersById.set(playerId, player);
    this.playersBySession.set(session.id, player);
    this.playersByUuid.set(uuidKey, player);

    return player;
  }

  allocateId() {
    const start = this.netIdCount === 0 ? 1 : this.netIdCount;
    for (let offset = 0; offset < 0xff; offset += 1) {
      const id = ((start - 1 + offset) % 0xff) + 1;
      if (this.playersById.has(id) || this.reservedIds.has(id)) {
        continue;
      }

      this.netIdCount = (id % 0xff) + 1;
      return id;
    }

    throw new StateError('no player IDs available', { maxIds: 0xff });
  }

  reserveId(id: any) {
    const value = Number(id);
    if (!Number.isInteger(value) || value < 1 || value > 0xff || this.playersById.has(value)) {
      throw new StateError('player ID cannot be reserved', { id });
    }
    this.reservedIds.add(value);
    return value;
  }

  releaseReservedId(id: any) {
    this.reservedIds.delete(Number(id));
  }

  claimId(id: any) {
    const value = Number(id);
    if (!Number.isInteger(value) || value < 1 || value > 0xff || this.playersById.has(value)) {
      throw new StateError('player ID is unavailable', { id });
    }
    this.reservedIds.delete(value);
    this.netIdCount = (value % 0xff) + 1;
    return value;
  }

  getBySession(session: any) {
    return this.playersBySession.get(session.id);
  }

  getById(id: any) {
    return this.playersById.get(id);
  }

  getByUuid(uuid: any) {
    return this.playersByUuid.get(String(uuid));
  }

  removeBySession(session: any) {
    const player = this.getBySession(session);
    if (!player) {
      return undefined;
    }

    if (this.playersById.get(player.id) === player) {
      this.playersById.delete(player.id);
    }
    if (this.playersBySession.get(session.id) === player) {
      this.playersBySession.delete(session.id);
    }
    const uuidKey = player.uuid.toString();
    if (this.playersByUuid.get(uuidKey) === player) {
      this.playersByUuid.delete(uuidKey);
    }
    return player;
  }

  list() {
    return Array.from(this.playersById.values());
  }

  listInLevel(levelId: any) {
    return this.list().filter(player => player.levelId === levelId);
  }

  listActive() {
    return this.list().filter(isActivePlayer);
  }

  listActiveInLevel(levelId: any) {
    return this.listInLevel(levelId).filter(isActivePlayer);
  }
}

function isActivePlayer(player: any) {
  return typeof player.session?.isActive === 'function'
    ? player.session.isActive()
    : !player.session?.closed;
}
