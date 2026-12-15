import { ProtocolError } from '../../errors.ts';

type Vector3 = readonly [number, number, number]

export class BinaryReader {
  buffer: Buffer
  offset: number
  bitOffset: number

  constructor(buffer: Uint8Array | Buffer) {
    this.buffer = Buffer.from(buffer);
    this.offset = 0;
    this.bitOffset = 0;
  }

  get remaining() {
    return this.buffer.length - this.offset - (this.bitOffset ? 1 : 0);
  }

  get remainingBits() {
    return (this.buffer.length - this.offset) * 8 - this.bitOffset;
  }

  alignToByte(): void {
    if (this.bitOffset !== 0) {
      this.offset += 1;
      this.bitOffset = 0;
    }
  }

  ensure(size: number): void {
    this.alignToByte();
    if (this.remaining < size) {
      throw new ProtocolError('packet buffer underflow', {
        offset: this.offset,
        need: size,
        remaining: this.remaining
      });
    }
  }

  skip(size: number): void {
    this.alignToByte();
    this.ensure(size);
    this.offset += size;
  }

  readUInt8(): number {
    this.alignToByte();
    this.ensure(1);
    return this.buffer.readUInt8(this.offset++);
  }

  readUInt16(): number {
    this.alignToByte();
    this.ensure(2);
    const value = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  readInt8(): number {
    this.alignToByte();
    this.ensure(1);
    return this.buffer.readInt8(this.offset++);
  }

  readInt16(): number {
    this.alignToByte();
    this.ensure(2);
    const value = this.buffer.readInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  readUInt32(): number {
    this.alignToByte();
    this.ensure(4);
    const value = this.buffer.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  readUInt64(): bigint {
    this.alignToByte();
    this.ensure(8);
    const value = this.buffer.readBigUInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  readDouble(): number {
    this.alignToByte();
    this.ensure(8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  readFloat(): number {
    this.alignToByte();
    this.ensure(4);
    const value = this.buffer.readFloatLE(this.offset);
    this.offset += 4;
    return value;
  }

  readInt32(): number {
    this.alignToByte();
    this.ensure(4);
    const value = this.buffer.readInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  readBounded(min: number, max: number): number {
    if (!Number.isInteger(min) || !Number.isInteger(max) || min >= max) {
      throw new ProtocolError('invalid bounded integer range', { min, max });
    }
    const range = max - min;
    const bits = Math.ceil(Math.log2(range + 1));
    const encoded = this.readBits(bits);
    if (encoded > range) {
      throw new ProtocolError('bounded integer exceeds range', { encoded, min, max });
    }
    return min + encoded;
  }

  readQuantizedFloat(min: number, max: number, pivot: number, bits: number): number {
    return decodeQuantized(this.readBits(bits), min, max, pivot, bits);
  }

  readQuantizedVector3(min: number | Vector3, max: number | Vector3, pivot: number | Vector3, bits: number): Vector3 {
    const x = this.readQuantizedFloat(component(min, 0), component(max, 0), component(pivot, 0), bits);
    const y = this.readQuantizedFloat(component(min, 1), component(max, 1), component(pivot, 1), bits);
    const z = this.readQuantizedFloat(component(min, 2), component(max, 2), component(pivot, 2), bits);
    return [x, y, z];
  }

  readBytes(size: number): Buffer {
    this.alignToByte();
    this.ensure(size);
    const value = this.buffer.subarray(this.offset, this.offset + size);
    this.offset += size;
    return value;
  }

  readBits(count: number): number {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new ProtocolError('invalid bit count', { count });
    }
    if (this.remainingBits < count) {
      throw new ProtocolError('packet buffer underflow', {
        offset: this.offset,
        bitOffset: this.bitOffset,
        needBits: count,
        remainingBits: this.remainingBits
      });
    }
    let value = 0;
    for (let index = 0; index < count; index += 1) {
      const bit = (this.buffer[this.offset] >>> this.bitOffset) & 1;
      value += bit * (2 ** index);
      this.bitOffset += 1;
      if (this.bitOffset === 8) {
        this.bitOffset = 0;
        this.offset += 1;
      }
    }
    return value >>> 0;
  }


  /**
   * Byte-aligned little-endian read — the client's `sub_1400375A0`.
   *
     */
  readAlignedUInt(bytes: number): number {
    this.alignToByte();
    if (this.remaining < bytes) {
      throw new ProtocolError('packet buffer underflow', {
        offset: this.offset,
        needBytes: bytes,
        remaining: this.remaining
      });
    }
    let value = 0;
    for (let index = 0; index < bytes; index += 1) {
      value += this.buffer[this.offset + index] * (2 ** (8 * index));
    }
    this.offset += bytes;
    return value;
  }

  readAlignedBigUInt(bytes: number): bigint {
    this.alignToByte();
    if (this.remaining < bytes) {
      throw new ProtocolError('packet buffer underflow', {
        offset: this.offset,
        needBytes: bytes,
        remaining: this.remaining
      });
    }
    let value = 0n;
    for (let index = bytes - 1; index >= 0; index -= 1) {
      value = (value << 8n) | BigInt(this.buffer[this.offset + index]);
    }
    this.offset += bytes;
    return value;
  }

  readBool(): boolean {
    return this.readBits(1) !== 0;
  }

  readCompressed(max = 0xff): number {
    if (!Number.isInteger(max) || max < 0 || max > 0xffffffff) {
      throw new ProtocolError('invalid compressed maximum', { max });
    }
    const bits = max === 0 ? 0 : Math.ceil(Math.log2(max + 1));
    const value = bits === 0 ? 0 : this.readBits(bits);
    if (value > max) {
      throw new ProtocolError('compressed value exceeds maximum', { value, max });
    }
    return value;
  }
}

function component(value: number | Vector3, index: number): number {
  return typeof value === 'number' ? value : value[index] ?? 0;
}

function decodeQuantized(code: number, min: number, max: number, pivot: number, bits: number): number {
  const levels = (2 ** bits) - 1;
  const pivotCode = Math.trunc(((pivot - min) * levels) / (max - min));
  if (code <= pivotCode) {
    return pivotCode === 0 ? min : min + ((pivot - min) * code) / pivotCode;
  }
  const upperLevels = levels - pivotCode;
  return upperLevels === 0 ? max : pivot + ((max - pivot) * (code - pivotCode)) / upperLevels;
}
