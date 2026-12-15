/**
 * AudioData - Represents a segment of audio data
 * Implements the W3C WebCodecs AudioData interface
 */

import { snapshot, view, readBytes } from './buffers';
import { BufferSource, DOMException } from './types';

export type AudioSampleFormat =
  'u8' | 's16' | 's32' | 'f32' | 'u8-planar' | 's16-planar' | 's32-planar' | 'f32-planar';

export interface AudioDataInit {
  format: AudioSampleFormat;
  sampleRate: number;
  numberOfFrames: number;
  numberOfChannels: number;
  timestamp: number; // microseconds
  data: BufferSource;
}

export interface AudioDataCopyToOptions {
  planeIndex: number;
  frameOffset?: number;
  frameCount?: number;
  format?: AudioSampleFormat;
}

/**
 * Get bytes per sample for a given format
 */
function getBytesPerSample(format: AudioSampleFormat): number {
  switch (format) {
    case 'u8':
    case 'u8-planar':
      return 1;
    case 's16':
    case 's16-planar':
      return 2;
    case 's32':
    case 's32-planar':
    case 'f32':
    case 'f32-planar':
      return 4;
    default:
      return 4;
  }
}

/**
 * Check if format is planar
 */
function isPlanar(format: AudioSampleFormat): boolean {
  return format.endsWith('-planar');
}

export class AudioData {
  private _closed: boolean = false;
  private _buffer: Buffer | null = null;

  private _format: AudioSampleFormat | null;
  private _sampleRate: number;
  private _numberOfFrames: number;
  private _numberOfChannels: number;
  private _duration: number; // microseconds
  private _timestamp: number;

  // Per WebCodecs spec, after close() these should return null/0
  get format(): AudioSampleFormat | null {
    return this._closed ? null : this._format;
  }
  get sampleRate(): number {
    return this._closed ? 0 : this._sampleRate;
  }
  get numberOfFrames(): number {
    return this._closed ? 0 : this._numberOfFrames;
  }
  get numberOfChannels(): number {
    return this._closed ? 0 : this._numberOfChannels;
  }
  get duration(): number {
    return this._closed ? 0 : this._duration;
  }
  get timestamp(): number {
    return this._closed ? 0 : this._timestamp;
  }

  constructor(init: AudioDataInit) {
    if (!init.format) {
      throw new TypeError('format is required');
    }
    if (!init.sampleRate || init.sampleRate <= 0) {
      throw new TypeError('sampleRate must be positive');
    }
    if (!init.numberOfFrames || init.numberOfFrames <= 0) {
      throw new TypeError('numberOfFrames must be positive');
    }
    if (!init.numberOfChannels || init.numberOfChannels <= 0) {
      throw new TypeError('numberOfChannels must be positive');
    }
    if (init.timestamp === undefined) {
      throw new TypeError('timestamp is required');
    }
    if (!init.data) {
      throw new TypeError('data is required');
    }

    const bytes = init.numberOfFrames * init.numberOfChannels * getBytesPerSample(init.format);
    if (
      !Number.isInteger(init.numberOfFrames) ||
      !Number.isInteger(init.numberOfChannels) ||
      !Number.isSafeInteger(bytes) ||
      bytes > init.data.byteLength
    ) {
      throw new TypeError('Invalid audio dimensions or insufficient data');
    }
    this._buffer = snapshot(init);

    this._format = init.format;
    this._sampleRate = init.sampleRate;
    this._numberOfFrames = init.numberOfFrames;
    this._numberOfChannels = init.numberOfChannels;
    this._timestamp = init.timestamp;
    // Duration in microseconds: (frames / sampleRate) * 1,000,000
    this._duration = Math.floor((init.numberOfFrames / init.sampleRate) * 1_000_000);
  }

  /**
   * Calculate the size in bytes needed to hold the audio data for a plane
   */
  allocationSize(options: AudioDataCopyToOptions): number {
    this._assertNotClosed();

    const frameOffset = options.frameOffset ?? 0;
    const frameCount = options.frameCount ?? this.numberOfFrames - frameOffset;
    if (
      !Number.isInteger(frameOffset) ||
      frameOffset < 0 ||
      !Number.isInteger(frameCount) ||
      frameCount < 0 ||
      frameCount > this.numberOfFrames - frameOffset
    ) {
      throw new RangeError('Invalid audio frame range');
    }
    const format = options.format ?? this.format;

    if (!format) {
      throw new DOMException('No format available', 'InvalidStateError');
    }

    const bytesPerSample = getBytesPerSample(format);

    if (isPlanar(format)) {
      // Planar format: each plane contains samples for one channel
      return frameCount * bytesPerSample;
    } else {
      // Interleaved format: all channels in one plane
      return frameCount * this.numberOfChannels * bytesPerSample;
    }
  }

  /**
   * Copy audio data to a destination buffer
   */
  copyTo(destination: BufferSource, options: AudioDataCopyToOptions): void {
    this._assertNotClosed();

    if (options.planeIndex < 0) {
      throw new RangeError('planeIndex must be non-negative');
    }

    const format = options.format ?? this.format;
    if (!format) {
      throw new DOMException('No format available', 'InvalidStateError');
    }

    // Validate plane index
    if (isPlanar(format)) {
      if (options.planeIndex >= this.numberOfChannels) {
        throw new RangeError(
          `planeIndex ${options.planeIndex} out of range for ${this.numberOfChannels} channels`,
        );
      }
    } else {
      if (options.planeIndex !== 0) {
        throw new RangeError('planeIndex must be 0 for interleaved formats');
      }
    }

    const size = this.allocationSize(options);
    const dest = view(destination);
    if (dest.length < size) throw new RangeError('Destination buffer is too small');
    const src = this._buffer!;
    const input = this._format!;
    const offset = options.frameOffset ?? 0;
    const channels = this.numberOfChannels;
    const frames = this.numberOfFrames;
    const plane = options.planeIndex;
    if (!Number.isInteger(plane)) throw new RangeError('Invalid plane index');
    if (input === format) {
      const start =
        (isPlanar(input) ? plane * frames + offset : offset * channels) * getBytesPerSample(input);
      src.copy(dest, 0, start, start + size);
      return;
    }

    // Conversion between packed and planar layouts, including offset views.
    const planarIn = isPlanar(input),
      planarOut = isPlanar(format);
    const step = getBytesPerSample(input);
    const outStep = getBytesPerSample(format);
    const count = options.frameCount ?? frames - offset;
    const from = input.split('-')[0],
      to = format.split('-')[0];
    for (let i = 0; i < count; i++) {
      for (let ch = 0; ch < (planarOut ? 1 : channels); ch++) {
        const channel = planarOut ? plane : ch;
        const pos =
          step * (planarIn ? channel * frames + offset + i : (offset + i) * channels + channel);
        const dst = outStep * (planarOut ? i : i * channels + ch);
        const value =
          from === 'f32'
            ? src.readFloatLE(pos)
            : from === 's16'
              ? src.readInt16LE(pos) / 32768
              : from === 's32'
                ? src.readInt32LE(pos) / 2147483648
                : (src[pos] - 128) / 128;
        if (to === 'f32') dest.writeFloatLE(value, dst);
        else {
          const scale = 2 ** (8 * outStep - 1);
          const sample = Math.max(-scale, Math.min(scale - 1, Math.round(value * scale)));
          if (outStep === 1) dest[dst] = sample + 128;
          else dest.writeIntLE(sample, dst, outStep);
        }
      }
    }
  }

  [readBytes](): Buffer {
    this._assertNotClosed();
    return this._buffer!;
  }

  /**
   * Create a clone of this audio data
   */
  clone(): AudioData {
    this._assertNotClosed();

    // Backing PCM is immutable and close() only drops this wrapper's reference.
    return Object.assign(Object.create(AudioData.prototype), this);
  }

  /**
   * Close the audio data and release resources
   */
  close(): void {
    if (!this._closed) {
      this._buffer = null;
      this._closed = true;
    }
  }

  private _assertNotClosed(): void {
    if (this._closed) {
      throw new DOMException('AudioData is closed', 'InvalidStateError');
    }
  }
}
