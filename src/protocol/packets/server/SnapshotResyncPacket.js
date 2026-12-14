import { PacketIds } from '../../PacketIds.js'

/**
 * kNetMsg snapshot resync (id 5), zero payload.
 *
 * Legacy/register-only: Sky 0.35.6's Active and Pending server dispatchers
 * (0x140ED1130 / `sub_121FD54`) route both id 0 and id 5 to their
 * "Unknown message" branch. Snapshot recovery therefore does NOT depend on
 * this packet; the node resets its own SnapshotWriter and forces a
 * raw/keyframe on the next write. The packet stays registered so an unknown
 * id-5 packet still decodes as a known zero-payload message for older builds.
 */
export class SnapshotResyncPacket {
  static id = PacketIds.SnapshotResync
  static name = 'SnapshotResyncPacket'

  static decode () {
    return {}
  }

  static encode () {
    // zero payload
  }
}
