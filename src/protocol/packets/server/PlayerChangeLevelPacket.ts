import { PacketIds } from '../../PacketIds.ts';

export class PlayerChangeLevelPacket {
  static id = PacketIds.PlayerChangedLevel;
  static name = 'PlayerChangeLevelPacket';

  static encode(writer: any, packet: any) {
    writer.writeUInt8(packet.playerId);
    writer.writeUInt32(packet.levelId);
  }
}
