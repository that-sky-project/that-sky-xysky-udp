import { SnapshotReader } from '../../protocol/snapshot/SnapshotReader.ts';
import { SnapshotWriter } from '../../protocol/snapshot/SnapshotWriter.ts';
import { decodePlayerState } from '../../protocol/types/PlayerState.ts';

export class PlayerSnapshotState {
  declare readAckSequence: any;
  declare reader: any;
  declare writer: any;

  declare resyncRequired: any;
  declare rawState: any;
  declare decodedState: any;
  declare onResyncRequired: any;
  declare stats: any;
  declare lastSampleAt: number | undefined;
  declare decodeFields: any;
  constructor({ decodeFields = false, onResyncRequired }: any = {}) {
    this.decodeFields = decodeFields;
    this.onResyncRequired = onResyncRequired;
    this.resyncRequired = false;
    this.clearSample();
    this.readAckSequence = undefined;
    this.stats = {
      lastReadAt: undefined,
      lastReadSequence: undefined,
      lastReadPayloadBytes: 0,
      lastReadDataBytes: 0,
      lastReadError: undefined,
      lastReadStatus: undefined,
      lastWriteAt: undefined,
      lastWriteSequence: undefined,
      lastWritePayloadBytes: 0,
      lastWriteDataBytes: 0,
      lastWriteStatus: undefined,
      droppedWrites: 0
    };
    this._initReaderWriter();
  }

  _initReaderWriter() {
    this.reader = new SnapshotReader();
    this.writer = new SnapshotWriter();
    this.reader.onSync((status: any) => { this.stats.lastReadStatus = status; });
    this.writer.onSync((status: any) => {
      this.stats.lastWriteStatus = status;
      if (status === 'resyncfailed') {
        this.resyncRequired = true;
        this.onResyncRequired?.();
      }
    });
  }

  clearSample() {
    this.lastSampleAt = undefined;
    this.rawState = null;
    this.decodedState = null;
  }

  read(snapshot: any, payload: any) {
    const result = this.reader.read({ ...snapshot, payload });
    this.stats.lastReadAt = Date.now();
    this.stats.lastReadSequence = snapshot?.sequence;
    this.stats.lastReadPayloadBytes = payload?.length ?? 0;
    this.stats.lastReadDataBytes = result.ok ? result.data.length : 0;
    this.stats.lastReadError = result.ok ? undefined : result.reason;
    if (!result.ok && result.reason === 'missing_base') {
      this.clearSample();
      this.readAckSequence = undefined;
    }
    if (result.ok) {
      this.lastSampleAt = this.stats.lastReadAt;
      this.rawState = result.data;
      if (this.decodeFields) {
        try {
          this.decodedState = decodePlayerState(result.data);
        } catch {
          this.decodedState = null;
        }
      } else {
        this.decodedState = null;
      }
      if (result.ack) {
        this.readAckSequence = result.ack;
      }
    }
    return result;
  }

  get needsRawSnapshot() {
    return this.writer.window.length === 0;
  }

  write(data: Buffer, options?: { continuation?: boolean }) {
    const frameBuf = this.writer.write(data, options);
    if (!frameBuf) {
      this.stats.droppedWrites += 1;
      return undefined;
    }

    const frame = {
      sequence: frameBuf[0],
      base:     frameBuf[1],
      checksum: frameBuf[2],
      payload:  frameBuf.subarray(3)
    };

    this.stats.lastWriteAt = Date.now();
    this.stats.lastWriteSequence = frame.sequence;
    this.stats.lastWritePayloadBytes = frame.payload.length;
    this.stats.lastWriteDataBytes = data.length;
    return frame;
  }

  ack(sequence: any) {
    this.writer.ack(sequence);
  }

  latestSequence() {
    return this.reader.latestSequence();
  }

  reset() {
    this.stats.lastReadAt = undefined;
    this.stats.lastReadSequence = undefined;
    this.stats.lastReadPayloadBytes = 0;
    this.stats.lastReadDataBytes = 0;
    this.stats.lastReadError = undefined;
    this.stats.lastReadStatus = 'reset';
    this.stats.lastWriteAt = undefined;
    this.stats.lastWriteSequence = undefined;
    this.stats.lastWritePayloadBytes = 0;
    this.stats.lastWriteDataBytes = 0;
    this.stats.lastWriteStatus = 'reset';
    this.stats.droppedWrites = 0;
    this.resyncRequired = false;
    this.clearSample();
    this.readAckSequence = undefined;
    this._initReaderWriter();
  }

  toApi() {
    return {
      ...this.stats,
      readAckSequence: this.readAckSequence,
      writer: { ...(this.writer?.stats ?? {}) }
    };
  }
}
