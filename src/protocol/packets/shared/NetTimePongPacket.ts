import { PacketIds } from '../../PacketIds.ts';

/**
 * kNetMsg_NetTimePong (13)
 *
 *   [requestId: u16]
 *   [serverTime: f64]     Unix seconds; the client uses this as its clock base
 *   [offset: f64]         added to serverTime by NetTimeService::OnResponse
 *
 */
export class NetTimePongPacket {
  static id = PacketIds.NetTimePong;
  static name = 'NetTimePongPacket';

  static decode(reader: any) {
    return {
      requestId: reader.readUInt16(),
      serverTime: reader.readDouble(),
      offset: reader.readDouble()
    };
  }

  static encode(writer: any, packet: any) {
    writer.writeUInt16(packet.requestId ?? 0);
    writer.writeDouble(packet.serverTime ?? 0);
    writer.writeDouble(packet.offset ?? 0);
  }
}
