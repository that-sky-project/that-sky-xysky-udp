export const RESERVATION_TTL_MS = 35_000
export const ALLOCATION_RESERVATION_TTL_MS = 30_000
export const DROPPED_TRANSPORT_RESERVATION_TTL_MS = 15_000

export class RoomReservations {

  declare publish: any;
  declare players: any;
  declare identity: any;
  declare capacity: any;
  declare now: any;
  #reservations = new Map()

  constructor ({ players, capacity = players.maxPlayers, identity, publish, now = Date.now }: any) {
    Object.assign(this, { players, capacity, identity, publish, now })
  }

  get size () { return this.#reservations.size }
  get (id: any) { return this.#reservations.get(id) }
  entries () { return this.#reservations.entries() }

  reservedSlots () {
    let total = 0
    for (const reservation of this.#reservations.values()) total += reservation.playerIds.size - reservation.joined.size
    return total
  }

  facts (version: any) {
    return { capacity: this.capacity, physicalPlayers: this.players.size,
      activePlayers: this.players.listActive?.().length ?? this.players.size,
      reservedSlots: this.reservedSlots(), version }
  }

  hasCapacity (count: any, replacementCredit = 0) {
    return this.players.size - replacementCredit + this.reservedSlots() + count <= this.capacity
  }

  findByPlayer (playerId: any, { outstandingOnly = false } = {}) {
    const wanted = String(playerId)
    for (const [id, reservation] of this.#reservations) {
      if (reservation.playerIds.has(wanted) && (!outstandingOnly || !reservation.joined.has(wanted))) return id
    }
  }

  create (id: any, playerIds: any, ttlMs = RESERVATION_TTL_MS, { reservationToken, internal = false }: any = {}) {
    const reservation = { playerIds: new Set(playerIds.map(String)), joined: new Set(),
      expiresAt: this.now() + ttlMs, reservationToken, internal }
    this.#reservations.set(id, reservation)
    return reservation
  }

  matchesToken (id: any, reservationToken: any) {
    return this.get(id)?.reservationToken === reservationToken
  }

  renew (id: any, ttlMs = RESERVATION_TTL_MS) {
    const reservation = this.get(id)
    if (reservation) reservation.expiresAt = this.now() + ttlMs
    return reservation
  }

  cancel (id: any) { return this.#reservations.delete(id) }

  transportDropped () {
    const deadline = this.now() + DROPPED_TRANSPORT_RESERVATION_TTL_MS
    for (const reservation of this.#reservations.values()) reservation.expiresAt = Math.min(reservation.expiresAt, deadline)
  }

  expire (now = this.now()) {
    for (const [moveId, reservation] of this.#reservations) {
      if (reservation.expiresAt > now) continue
      this.cancel(moveId)
      if (!reservation.internal) this.publish?.('reservation.expired', {
        roomId: this.identity.id, moveId, reservationToken: reservation.reservationToken,
        playerIds: [...reservation.playerIds], admittedPlayerIds: [...reservation.joined], expiresAt: reservation.expiresAt
      })
    }
  }

  consume (playerId: any) {
    const wanted = String(playerId)
    const moveId = this.findByPlayer(wanted, { outstandingOnly: true })
    const reservation = this.get(moveId)
    if (!reservation) return false
    reservation.joined.add(wanted)
    if (reservation.joined.size === reservation.playerIds.size) {
      this.cancel(moveId)
      if (!reservation.internal) this.publish?.('move.completed', {
        roomId: this.identity.id, moveId, reservationToken: reservation.reservationToken,
        playerIds: [...reservation.joined], admittedPlayerIds: [...reservation.joined], expiresAt: reservation.expiresAt
      })
    }
    return true
  }

  clear () { this.#reservations.clear() }
}
