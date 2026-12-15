import { PacketIds } from '../../PacketIds.ts';

export class PlayerLeftPacket {
  static id = PacketIds.PlayerLeft;
  static name = 'PlayerLeftPacket';

  static decode(reader: any) {
    return {
      playerId: reader.readUInt8(),
      reason: reader.readUInt8()
    };
  }

  static encode(writer: any, packet: any) {
    writer.writeUInt8(packet.playerId);
    writer.writeUInt8(packet.reason ?? 0);
  }
}
