import { PacketIds } from '../../PacketIds.ts';

export class CancelMovePacket {
  static id = PacketIds.CancelMove;
  static name = 'CancelMovePacket';

  static decode(reader: any) {
    return {
      reason: reader.readUInt8(),
      payloadBytes: reader.readBytes(reader.remaining)
    };
  }

  static encode(writer: any, packet: any) {
    writer.writeUInt8(packet.reason ?? packet.payloadBytes?.[0] ?? 0);
    if (packet.payloadBytes?.length > 1) {
      writer.writeBytes(packet.payloadBytes.subarray(1));
    }
  }
}
