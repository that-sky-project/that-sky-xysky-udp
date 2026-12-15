import { PacketIds } from '../../PacketIds.ts';
import { ProtocolError } from '../../../errors.ts';

const MAX_CSTRING_BYTES = 0x100;

export class KickPacket {
  static id = PacketIds.Kick;
  static name = 'KickPacket';

  static decode(reader: any) {
    const length = reader.readUInt32();
    if (length < 1 || length > MAX_CSTRING_BYTES) {
      throw new ProtocolError('invalid kick string length', { length, max: MAX_CSTRING_BYTES });
    }
    const data = reader.readBytes(length);
    if (data[length - 1] !== 0) {
      throw new ProtocolError('kick string is not NUL terminated', { length });
    }
    return { reason: data.subarray(0, length - 1).toString('utf8') };
  }

  static encode(writer: any, packet: any) {
    const reason = Buffer.from(String(packet.reason ?? ''), 'utf8')
      .subarray(0, MAX_CSTRING_BYTES - 1);
    writer.writeUInt32(reason.length + 1);
    writer.writeBytes(reason);
    writer.writeUInt8(0);
  }
}
