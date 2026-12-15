/**
 * EncodedAudioChunk - Represents a chunk of encoded audio data
 * Implements the W3C WebCodecs EncodedAudioChunk interface
 */

import { snapshot, readBytes, view } from './buffers';
import { BufferSource } from './types';

export type EncodedAudioChunkType = 'key' | 'delta';

export interface EncodedAudioChunkInit {
  type: EncodedAudioChunkType;
  timestamp: number;  // microseconds
  duration?: number;  // microseconds
  data: BufferSource;
}

export class EncodedAudioChunk {
  private readonly _data: Buffer;

  [readBytes](): Buffer { return this._data; }

  readonly type: EncodedAudioChunkType;
  readonly timestamp: number;
  readonly duration: number | null;
  readonly byteLength: number;

  constructor(init: EncodedAudioChunkInit) {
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
