import { PacketIds } from '../../PacketIds.ts';

export class MoveResultPacket {
  static id = PacketIds.MoveResult;
  static name = 'MoveResultPacket';

  static decode(reader: any) {
    return {
      result: reader.readUInt8(),
      payloadBytes: reader.readBytes(reader.remaining)
    };
  }

  static encode(writer: any, packet: any) {
    writer.writeUInt8(packet.result ?? packet.payloadBytes?.[0] ?? 0);
    if (packet.payloadBytes?.length > 1) {
      writer.writeBytes(packet.payloadBytes.subarray(1));
    }
  }
}
