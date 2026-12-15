import { PacketIds } from '../../PacketIds.ts';

export class DisconnectPacket {
  static id = PacketIds.Disconnect;
  static name = 'DisconnectPacket';

  // Wire format (payload): [reason: u08] — 1 byte.
  static decode(reader: any) {
    const reason = reader.remaining >= 1 ? reader.readUInt8() : 0;
    return { reason };
  }

  static encode(writer: any, packet: any) {
    writer.writeUInt8(packet.reason ?? 0);
  }
}
