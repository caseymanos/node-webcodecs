/**
 * webcodecs-node - Native WebCodecs API implementation for Node.js
 *
 * This package provides a native implementation of the W3C WebCodecs API
 * for Node.js, using FFmpeg for encoding and decoding.
 */

// Core frame types
export { VideoFrame, type VideoFrameInit, type VideoFrameBufferInit, type VideoPixelFormat, type PlaneLayout, type VideoFrameCopyToOptions } from './VideoFrame';
export { AudioData, type AudioDataInit, type AudioDataCopyToOptions, type AudioSampleFormat } from './AudioData';

// Encoded chunk types
export { EncodedVideoChunk, type EncodedVideoChunkInit, type EncodedVideoChunkType } from './EncodedVideoChunk';
export { EncodedAudioChunk, type EncodedAudioChunkInit, type EncodedAudioChunkType } from './EncodedAudioChunk';

// Color space
export { VideoColorSpace, type VideoColorSpaceInit, type VideoColorPrimaries, type VideoTransferCharacteristics, type VideoMatrixCoefficients } from './VideoColorSpace';

// Image decoder
export { ImageDecoder, type ImageDecoderInit, type ImageDecodeResult, type ImageDecodeOptions } from './ImageDecoder';

// Video encoder/decoder
export {
  VideoEncoder,
  type VideoEncoderConfig,
  type VideoEncoderInit,
  type VideoEncoderSupport,
  type VideoEncoderOutputMetadata,
  type VideoEncoderEncodeOptions,
  type LatencyMode,
  type BitrateMode,
  type AlphaOption,
} from './VideoEncoder';

export {
  VideoDecoder,
  type VideoDecoderConfig,
  type VideoDecoderInit,
  type VideoDecoderSupport,
} from './VideoDecoder';

// Audio encoder/decoder
export {
  AudioEncoder,
  type AudioEncoderConfig,
  type AudioEncoderInit,
  type AudioEncoderSupport,
  type AudioEncoderOutputMetadata,
  type AudioBitrateMode,
} from './AudioEncoder';

export {
  AudioDecoder,
  type AudioDecoderConfig,
  type AudioDecoderInit,
  type AudioDecoderSupport,
} from './AudioDecoder';

// Codec registry utilities
export {
  isVideoCodecSupported,
  isAudioCodecSupported,
  getFFmpegVideoCodec,
  getFFmpegAudioCodec,
  parseAvcCodecString,
  parseAacCodecString,
  parseVp9CodecString,
} from './codec-registry';

// Type exports
export { type CodecState, type BufferSource, DOMRectReadOnly } from './types';

// Native utilities (if available)
import { native as _native } from './native';

export { getNativeVariant, type NativeVariant } from './native';

/**
 * Get FFmpeg version information
 */
export function getFFmpegVersion(): { avcodec: string; avcodecVersion: string } | null {
  if (_native && _native.getFFmpegVersion) {
    return _native.getFFmpegVersion();
  }
  return null;
}

/**
 * List available codecs
 */
export function listCodecs(): {
  encoders: Array<{ name: string; longName: string; type: string }>;
  decoders: Array<{ name: string; longName: string; type: string }>;
} | null {
  if (_native && _native.listCodecs) {
    return _native.listCodecs();
  }
  return null;
}

/**
 * Check if a specific codec is available
 */
export function hasCodec(codecName: string, type: 'encoder' | 'decoder'): boolean {
  if (_native && _native.hasCodec) {
    return _native.hasCodec(codecName, type);
  }
  return false;
}

/**
 * Check if native addon is available
 */
export function isNativeAvailable(): boolean {
  return _native !== null;
}
