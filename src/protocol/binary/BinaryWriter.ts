type Vector3 = readonly [number, number, number]

export class BinaryWriter {
  buffer: Buffer
  offset: number
  bitOffset: number

  constructor(initialSize = 256) {
    this.buffer = Buffer.allocUnsafe(initialSize);
    this.offset = 0;
    this.bitOffset = 0;
  }

  alignToByte(): void {
    if (this.bitOffset !== 0) {
      this.offset += 1;
      this.bitOffset = 0;
    }
  }

  /**
   * Byte-aligned little-endian write — the client's `sub_1400372F0`.
   *
   * Mirrors {@link BinaryReader.readAlignedUInt}: the field starts on a byte
   * boundary, so any partial byte is closed first. The profile record mixes
   * these with bit-stream writes, and treating the whole thing as one bit
   * stream is what produced drifting, undecodable payloads.
   *
   */
  writeAlignedUInt(value: number | bigint, bytes: number): void {
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > 8) {
      throw new RangeError(`invalid aligned width: ${bytes}`);
    }
    this.alignToByte();
    const numeric = BigInt.asUintN(
      bytes * 8,
      typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value) || 0))
    );
    this.ensure(bytes);
    let remaining = numeric;
    for (let index = 0; index < bytes; index += 1) {
      this.buffer[this.offset + index] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
    this.offset += bytes;
  }

  ensure(size: number): void {
    const required = this.offset + size;
    if (required <= this.buffer.length) {
      return;
    }

    let nextSize = this.buffer.length;
    while (nextSize < required) {
      nextSize *= 2;
    }

    const next = Buffer.allocUnsafe(nextSize);
    this.buffer.copy(next, 0, 0, this.offset);
    this.buffer = next;
  }

  writeUInt8(value: number): void {
    this.alignToByte();
    this.ensure(1);
    this.buffer.writeUInt8(value & 0xff, this.offset++);
  }

  writeUInt16(value: number): void {
    this.alignToByte();
    this.ensure(2);
    this.buffer.writeUInt16LE(value & 0xffff, this.offset);
    this.offset += 2;
  }

  writeInt8(value: number): void {
    this.alignToByte();
    this.ensure(1);
    this.buffer.writeInt8(Number(value), this.offset++);
  }

  writeInt16(value: number): void {
    this.alignToByte();
    this.ensure(2);
    this.buffer.writeInt16LE(Number(value), this.offset);
    this.offset += 2;
  }

  writeUInt32(value: number): void {
    this.alignToByte();
    this.ensure(4);
    this.buffer.writeUInt32LE(value >>> 0, this.offset);
    this.offset += 4;
  }

  writeUInt64(value: number | bigint): void {
    this.alignToByte();
    this.ensure(8);
    this.buffer.writeBigUInt64LE(BigInt(value), this.offset);
    this.offset += 8;
  }

  writeDouble(value: number): void {
    this.alignToByte();
    this.ensure(8);
    this.buffer.writeDoubleLE(Number(value), this.offset);
    this.offset += 8;
  }

  writeFloat(value: number): void {
    this.alignToByte();
    this.ensure(4);
    this.buffer.writeFloatLE(Number(value), this.offset);
    this.offset += 4;
  }

  writeInt32(value: number): void {
    this.alignToByte();
    this.ensure(4);
    this.buffer.writeInt32LE(Number(value) | 0, this.offset);
    this.offset += 4;
  }

  writeBounded(value: number, min: number, max: number): void {
    if (!Number.isInteger(value) || !Number.isInteger(min) ||
        !Number.isInteger(max) || min >= max || value < min || value > max) {
      throw new RangeError(`bounded value ${value} is outside [${min}, ${max}]`);
    }
    const bits = Math.ceil(Math.log2(max - min + 1));
    this.writeBits(value - min, bits);
  }

  writeQuantizedFloat(value: number, min: number, max: number, pivot: number, bits: number): void {
    this.writeBits(encodeQuantized(Number(value), min, max, pivot, bits), bits);
  }

  writeQuantizedVector3(value: readonly number[] | undefined, min: number | Vector3, max: number | Vector3, pivot: number | Vector3, bits: number): void {
    const vector = value ?? [0, 0, 0];
    for (let index = 0; index < 3; index += 1) {
      this.writeQuantizedFloat(
        vector[index] ?? 0,
        component(min, index),
        component(max, index),
        component(pivot, index),
        bits
      );
    }
  }

  writeBytes(value: Uint8Array): void {
    this.alignToByte();
    const buffer = Buffer.from(value);
    this.ensure(buffer.length);
    buffer.copy(this.buffer, this.offset);
    this.offset += buffer.length;
  }

  pad(size: number): void {
    this.alignToByte();
    this.ensure(size);
    this.buffer.fill(0, this.offset, this.offset + size);
    this.offset += size;
  }

  toBuffer(): Buffer {
    this.alignToByte();
    return Buffer.from(this.buffer.subarray(0, this.offset));
  }

  writeBits(value: number | bigint, count: number): void {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new RangeError(`invalid bit count: ${count}`);
    }
    const numeric = Number(value);
    if (!Number.isSafeInteger(numeric) || numeric < 0 || (count < 32 && numeric >= 2 ** count)) {
      throw new RangeError(`value ${value} does not fit in ${count} bits`);
    }
    if (count === 0) return;
    this.ensure(Math.ceil((this.bitOffset + count) / 8));
    for (let index = 0; index < count; index += 1) {
      if (this.bitOffset === 0) this.buffer[this.offset] = 0;
      if (Math.floor(numeric / (2 ** index)) % 2 === 1) {
        this.buffer[this.offset] |= 1 << this.bitOffset;
      }
      this.bitOffset += 1;
      if (this.bitOffset === 8) {
        this.bitOffset = 0;
        this.offset += 1;
      }
    }
  }

  writeBool(value: unknown): void {
    this.writeBits(value ? 1 : 0, 1);
  }

  writeCompressed(value: number, max = 0xff): void {
    if (!Number.isInteger(max) || max < 0 || max > 0xffffffff) {
      throw new RangeError(`invalid compressed maximum: ${max}`);
    }
    const bits = max === 0 ? 0 : Math.ceil(Math.log2(max + 1));
    if (!Number.isInteger(value) || value < 0 || value > max) {
      throw new RangeError(`compressed value ${value} exceeds ${max}`);
    }
    this.writeBits(value, bits);
  }
}

function component(value: number | Vector3, index: number): number {
  return typeof value === 'number' ? value : value[index] ?? 0;
}
function encodeQuantized(value: number, min: number, max: number, pivot: number, bits: number): number {
  if (!Number.isFinite(value)) value = 0;
  value = Math.max(min, Math.min(max, value));
  const levels = (2 ** bits) - 1;
  const pivotCode = Math.trunc(((pivot - min) * levels) / (max - min));
  if (value < pivot && pivot > min) {
    return Math.trunc(0.5 + ((value - min) / (pivot - min)) * pivotCode);
  }
  const upperLevels = levels - pivotCode;
  if (upperLevels === 0 || max === pivot) return pivotCode;
  return Math.trunc(0.5 + pivotCode + ((value - pivot) / (max - pivot)) * upperLevels);
}
