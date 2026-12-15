import { createRoomId } from '../domain/RoomId.ts'

// Runtime identity is deliberately mutable; deployment configuration is not.
export class RoomIdentity {

  declare id: any;
  constructor () {
    this.id = createRoomId()
  }
}
