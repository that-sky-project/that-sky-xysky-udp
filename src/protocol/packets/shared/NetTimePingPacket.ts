import { PacketIds } from '../../PacketIds.ts';

export class NetTimePingPacket {
  static id = PacketIds.NetTimePing;
  static name = 'NetTimePingPacket';

  static decode(reader: any) {
    return {
      requestId: reader.readUInt16()
    };
  }

  static encode(writer: any, packet: any) {
    writer.writeUInt16(packet.requestId);
  }
}
