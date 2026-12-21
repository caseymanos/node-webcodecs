/**
 * VideoFrame - Represents a single frame of video
 * Implements the W3C WebCodecs VideoFrame interface
 */

import { VideoColorSpace, VideoColorSpaceInit } from './VideoColorSpace';
import { BufferSource, DOMRectReadOnly, DOMException } from './types';

export type VideoPixelFormat =
  | 'I420'
  | 'I420A'
  | 'I422'
  | 'I444'
  | 'NV12'
  | 'RGBA'
  | 'RGBX'
  | 'BGRA'
  | 'BGRX';

export interface PlaneLayout {
  offset: number;
  stride: number;
}

export interface VideoFrameInit {
  timestamp: number;  // microseconds
  duration?: number;  // microseconds
  format?: VideoPixelFormat;
  codedWidth?: number;
  codedHeight?: number;
  displayWidth?: number;
  displayHeight?: number;
  visibleRect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  colorSpace?: VideoColorSpaceInit;
}

export interface VideoFrameBufferInit extends VideoFrameInit {
  format: VideoPixelFormat;
  codedWidth: number;
  codedHeight: number;
}

export interface VideoFrameCopyToOptions {
  rect?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  layout?: PlaneLayout[];
  format?: VideoPixelFormat;
}

// Load native addon
import { native, getNativeVariant } from './native';
import { view } from './buffers';

// Keep 1.x's exhaustive VideoPixelFormat and the default decoder view stable.
// A raw 10-bit constructor opts into the extra format without widening the
// return type of format for existing users.
type Raw10Init<F extends 'I420P10'> = Omit<VideoFrameBufferInit, 'format'> & { format: F };
type Copy10 = Omit<VideoFrameCopyToOptions, 'format'> & { format: 'I420P10' };

export class VideoFrame<Extra extends 'I420P10' = never> {
  private _native: any;
  private _closed: boolean = false;
  private _buffer: Uint8Array | null = null;

  private _format: VideoPixelFormat | Extra | null;
  private _codedWidth: number;
  private _codedHeight: number;
  private _displayWidth: number;
  private _displayHeight: number;
  private _timestamp: number;
  private _duration: number | null;
  private _colorSpace: VideoColorSpace;
  private _visibleRect: DOMRectReadOnly | null;

  // Per WebCodecs spec, after close() these should return null/0
  // Note: timestamp is preserved after close per spec
  get format(): VideoPixelFormat | Extra | null {
    return this._closed ? null : this._format;
  }
  get codedWidth(): number {
    return this._closed ? 0 : this._codedWidth;
  }
  get codedHeight(): number {
    return this._closed ? 0 : this._codedHeight;
  }
  get displayWidth(): number {
    return this._closed ? 0 : this._displayWidth;
  }
  get displayHeight(): number {
    return this._closed ? 0 : this._displayHeight;
  }
  get timestamp(): number {
    return this._timestamp;  // Preserved after close
  }
  get duration(): number | null {
    return this._closed ? null : this._duration;
  }
  get colorSpace(): VideoColorSpace {
    return this._colorSpace;
  }
  get visibleRect(): DOMRectReadOnly | null {
    return this._closed ? null : this._visibleRect;
  }

  constructor(data: BufferSource, init: VideoFrameBufferInit);
  constructor(data: BufferSource, init: Raw10Init<Extra>);
  constructor(image: VideoFrame<Extra>, init?: VideoFrameInit);
  constructor(dataOrImage: BufferSource | VideoFrame<Extra>, init?: VideoFrameInit | VideoFrameBufferInit | Raw10Init<Extra>) {
    if (dataOrImage instanceof VideoFrame) {
      // Clone from existing frame
      if (dataOrImage._closed) {
        throw new DOMException('Source VideoFrame is closed', 'InvalidStateError');
      }

      this._native = dataOrImage._native ? dataOrImage._native.clone() : null;
      this._buffer = dataOrImage._buffer ? new Uint8Array(dataOrImage._buffer) : null;
      this._format = dataOrImage._format;
      this._codedWidth = dataOrImage._codedWidth;
      this._codedHeight = dataOrImage._codedHeight;
      this._displayWidth = init?.displayWidth ?? dataOrImage._displayWidth;
      this._displayHeight = init?.displayHeight ?? dataOrImage._displayHeight;
      this._timestamp = init?.timestamp ?? dataOrImage._timestamp;
      this._duration = init?.duration ?? dataOrImage._duration;
      this._colorSpace = dataOrImage._colorSpace;
      this._visibleRect = dataOrImage._visibleRect;
    } else {
      // Create from buffer
      const bufferInit = init as VideoFrameBufferInit | Raw10Init<Extra>;
      if (!bufferInit?.format || !bufferInit.codedWidth || !bufferInit.codedHeight) {
        throw new TypeError('format, codedWidth, and codedHeight are required');
      }

      if (bufferInit.timestamp === undefined) {
        throw new TypeError('timestamp is required');
      }

      const buffer = view(dataOrImage);
      const { codedWidth: w, codedHeight: h, format } = bufferInit;
      if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1 ||
          w > 0x7fffffff || h > 0x7fffffff ||
          buffer.length < this._calculateFormatSize(format, w, h)) {
        throw new TypeError('Invalid dimensions or insufficient frame data');
      }
      this._native = getNativeVariant() ? native.createVideoFrame(buffer, format, w, h) : null;
      this._buffer = this._native ? null : new Uint8Array(buffer);

      this._format = bufferInit.format;
      this._codedWidth = bufferInit.codedWidth;
      this._codedHeight = bufferInit.codedHeight;
      this._displayWidth = bufferInit.displayWidth ?? bufferInit.codedWidth;
      this._displayHeight = bufferInit.displayHeight ?? bufferInit.codedHeight;
      this._timestamp = bufferInit.timestamp;
      this._duration = bufferInit.duration ?? null;

      // Set default color space based on pixel format per WebCodecs spec
      // RGB formats default to sRGB, YUV formats default to BT.709
      const isRgbFormat = ['RGBA', 'RGBX', 'BGRA', 'BGRX'].includes(bufferInit.format);
      const defaultColorSpace = isRgbFormat
        ? { primaries: 'bt709' as const, transfer: 'iec61966-2-1' as const, matrix: 'rgb' as const, fullRange: true }
        : { primaries: 'bt709' as const, transfer: 'bt709' as const, matrix: 'bt709' as const, fullRange: false };

      this._colorSpace = new VideoColorSpace({
        primaries: bufferInit.colorSpace?.primaries ?? defaultColorSpace.primaries,
        transfer: bufferInit.colorSpace?.transfer ?? defaultColorSpace.transfer,
        matrix: bufferInit.colorSpace?.matrix ?? defaultColorSpace.matrix,
        fullRange: bufferInit.colorSpace?.fullRange ?? defaultColorSpace.fullRange,
      });
      this._visibleRect = bufferInit.visibleRect
        ? new DOMRectReadOnly(
            bufferInit.visibleRect.x,
            bufferInit.visibleRect.y,
            bufferInit.visibleRect.width,
            bufferInit.visibleRect.height
          )
        : new DOMRectReadOnly(0, 0, bufferInit.codedWidth, bufferInit.codedHeight);
    }
  }

  /**
   * Wrap a decoder-owned native frame without copying (internal use only).
   * The native frame owns its AVFrame; the returned VideoFrame takes ownership.
   */
  static _adopt(nativeFrame: any, timestamp: number, duration?: number): VideoFrame {
    const frame: VideoFrame = Object.create(VideoFrame.prototype);
    frame._native = nativeFrame;
    frame._buffer = null;
    frame._closed = false;
    const format = nativeFrame.format;
    frame._format = format === 'I420P10' ? 'I420' : format || 'RGBA';
    frame._codedWidth = nativeFrame.width;
    frame._codedHeight = nativeFrame.height;
    frame._displayWidth = frame._codedWidth;
    frame._displayHeight = frame._codedHeight;
    frame._timestamp = timestamp;
    frame._duration = duration ?? null;
    frame._colorSpace = new VideoColorSpace({
      primaries: 'bt709',
      transfer: 'bt709',
      matrix: 'bt709',
      fullRange: nativeFrame.fullRange,
    });
    frame._visibleRect = new DOMRectReadOnly(0, 0, frame._codedWidth, frame._codedHeight);
    return frame;
  }

  /**
   * Scale to new dimensions with FFmpeg's threaded scaler, preserving pixel
   * format and color space (internal use only).
   */
  _scale(width: number, height: number, crop?: {
    left: number; top: number; width: number; height: number;
  }): VideoFrame<Extra> {
    this._assertNotClosed();
    if (!this._native) {
      throw new DOMException('No native frame to scale', 'InvalidStateError');
    }
    if (!crop && width === this.codedWidth && height === this.codedHeight) return this.clone();
    const scaled: VideoFrame<Extra> = VideoFrame._adopt(
      crop ? this._native.scale(width, height, crop.left, crop.top, crop.width, crop.height)
        : this._native.scale(width, height),
      this._timestamp,
      this._duration ?? undefined
    );
    scaled._colorSpace = this._colorSpace;
    scaled._format = this._format;
    return scaled;
  }

  /**
   * Get the native frame handle (internal use only)
   */
  _getNative(): any {
    this._assertNotClosed();
    return this._native;
  }

  /**
   * Calculate the size in bytes needed to hold the frame data
   */
  allocationSize(options: Copy10): number;
  allocationSize(options?: VideoFrameCopyToOptions): number;
  allocationSize(options?: VideoFrameCopyToOptions | Copy10): number {
    this._assertNotClosed();

    // Calculate size based on target format and dimensions
    const width = options?.rect?.width ?? this.codedWidth;
    const height = options?.rect?.height ?? this.codedHeight;
    const targetFormat = options?.format ?? this.format;

    return this._calculateFormatSize(targetFormat, width, height);
  }

  private _calculateFormatSize(format: VideoPixelFormat | 'I420P10' | null, width: number, height: number): number {
    switch (format) {
      case 'RGBA':
      case 'RGBX':
      case 'BGRA':
      case 'BGRX':
        return width * height * 4;
      case 'I420':
      case 'NV12':
        return width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2);
      case 'I420P10':
        return 2 * (width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2));
      case 'I420A':
        return 2 * width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2);
      case 'I422':
        return (width + 2 * Math.ceil(width / 2)) * height;
      case 'I444':
        return width * height * 3;
      default:
        return width * height * 4;
    }
  }

  /**
   * Copy the frame data to a destination buffer
   */
  copyTo(destination: BufferSource, options: Copy10): Promise<PlaneLayout[]>;
  copyTo(destination: BufferSource, options?: VideoFrameCopyToOptions): Promise<PlaneLayout[]>;
  async copyTo(destination: BufferSource, options?: VideoFrameCopyToOptions | Copy10): Promise<PlaneLayout[]> {
    this._assertNotClosed();

    const dest = view(destination);
    if (this._native) {
      // Honor the public view even if the storage is e.g. RGB24 or 10-bit.
      // Passing I420 explicitly also preserves full-range JPEG samples.
      const viewFormat = this._format === 'RGBA' || this._format === 'I420';
      this._native.copyTo(dest, viewFormat && !options?.format
        ? { ...options, format: this._format } : options);
    } else if (this._buffer) {
      // Copy from stored buffer
      const size = Math.min(dest.byteLength, this._buffer.byteLength);
      dest.set(this._buffer.subarray(0, size));
    }

    // Return plane layouts based on format
    return this._getPlaneLayouts(options);
  }

  /**
   * Create a clone of this frame
   */
  clone(): VideoFrame<Extra> {
    this._assertNotClosed();
    return new VideoFrame(this);
  }

  /**
   * Close the frame and release resources
   */
  close(): void {
    if (!this._closed) {
      if (this._native) {
        this._native.close();
        this._native = null;
      }
      this._buffer = null;
      this._closed = true;
    }
  }

  private _assertNotClosed(): void {
    if (this._closed) {
      throw new DOMException('VideoFrame is closed', 'InvalidStateError');
    }
  }

  private _getPlaneLayouts(options?: VideoFrameCopyToOptions | Copy10): PlaneLayout[] {
    const width = options?.rect?.width ?? this.codedWidth;
    const height = options?.rect?.height ?? this.codedHeight;
    const targetFormat = options?.format ?? this.format;

    switch (targetFormat) {
      case 'RGBA':
      case 'RGBX':
      case 'BGRA':
      case 'BGRX':
        return [{ offset: 0, stride: width * 4 }];
      case 'I420P10': {
        const ySize = 2 * width * height;
        const stride = 2 * Math.ceil(width / 2);
        return [
          { offset: 0, stride: width * 2 },
          { offset: ySize, stride },
          { offset: ySize + stride * Math.ceil(height / 2), stride },
        ];
      }
      case 'I420': {
        const ySize = width * height;
        const uvSize = Math.ceil(width / 2) * Math.ceil(height / 2);
        return [
          { offset: 0, stride: width },
          { offset: ySize, stride: Math.ceil(width / 2) },
          { offset: ySize + uvSize, stride: Math.ceil(width / 2) },
        ];
      }
      case 'I420A': {
        const ySize = width * height;
        const uvSize = Math.ceil(width / 2) * Math.ceil(height / 2);
        return [
          { offset: 0, stride: width },
          { offset: ySize, stride: Math.ceil(width / 2) },
          { offset: ySize + uvSize, stride: Math.ceil(width / 2) },
          { offset: ySize + 2 * uvSize, stride: width },
        ];
      }
      case 'I422': {
        const ySize = width * height;
        const uvSize = Math.ceil(width / 2) * height;
        return [
          { offset: 0, stride: width },
          { offset: ySize, stride: Math.ceil(width / 2) },
          { offset: ySize + uvSize, stride: Math.ceil(width / 2) },
        ];
      }
      case 'I444': {
        const planeSize = width * height;
        return [
          { offset: 0, stride: width },
          { offset: planeSize, stride: width },
          { offset: planeSize * 2, stride: width },
        ];
      }
      case 'NV12': {
        const ySize = width * height;
        return [
          { offset: 0, stride: width },
          { offset: ySize, stride: 2 * Math.ceil(width / 2) },
        ];
      }
      default:
        return [{ offset: 0, stride: width * 4 }];
    }
  }
}
