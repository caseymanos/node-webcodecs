/**
 * EncodedVideoChunk - Represents a chunk of encoded video data
 * Implements the W3C WebCodecs EncodedVideoChunk interface
 */

import { snapshot, readBytes, view } from './buffers';
import { BufferSource } from './types';

export type EncodedVideoChunkType = 'key' | 'delta';

export interface EncodedVideoChunkInit {
  type: EncodedVideoChunkType;
  timestamp: number;  // microseconds
  duration?: number;  // microseconds
  data: BufferSource;
}

export class EncodedVideoChunk {
  private readonly _data: Buffer;

  [readBytes](): Buffer { return this._data; }

  readonly type: EncodedVideoChunkType;
  readonly timestamp: number;
  readonly duration: number | null;
  readonly byteLength: number;

  constructor(init: EncodedVideoChunkInit) {
    if (!init.type) {
      throw new TypeError('type is required');
    }
    if (init.type !== 'key' && init.type !== 'delta') {
      throw new TypeError('type must be "key" or "delta"');
    }
    if (init.timestamp === undefined) {
      throw new TypeError('timestamp is required');
    }
    if (!init.data) {
      throw new TypeError('data is required');
    }

    this.type = init.type;
    this.timestamp = init.timestamp;
    this.duration = init.duration ?? null;

    this._data = snapshot(init);
    this.byteLength = this._data.byteLength;
  }

  /**
   * Copy the encoded data to a destination buffer
   */
  copyTo(destination: BufferSource): void {
    const dest = view(destination);
    if (dest.byteLength < this._data.byteLength) {
      throw new TypeError('Destination buffer is too small');
    }

    dest.set(this._data);
  }
}
