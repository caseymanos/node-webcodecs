/**
 * One-line Mediabunny integration:
 *
 *   require('node-webcodecs/mediabunny');
 *   // or: import 'node-webcodecs/mediabunny';
 *
 * Installs the WebCodecs globals (see ./register) and registers a
 * VideoSample transformer so Mediabunny's resize paths (e.g. Conversion
 * with width/height) work in Node without a canvas.
 *
 * Requires `mediabunny` to be installed alongside this package.
 */
import './register';
import { bindExactSink } from './exact';
import { registerTransform } from './transform';

// Mediabunny is an optional peer.
registerTransform(require('mediabunny'));

// Keep this entry point usable as a side-effect import. Referencing the peer
// in emitted declarations loads its ambient browser types even for consumers
// who do not use exactSink. Keep the full peer-specific types in ./exact.
export interface ExactVideoTrack {
  getDecoderConfig(): Promise<{ codec: string } | null>;
  canBeTransparent(): Promise<boolean>;
  getRotation(): Promise<number>;
  getFlip(): Promise<boolean>;
}

/** The common subset of Mediabunny VideoSample used for exact replay. */
export interface ExactVideoSample {
  readonly timestamp: number;
  readonly duration: number;
  readonly microsecondTimestamp: number;
  readonly microsecondDuration: number;
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  toVideoFrame(): import('./VideoFrame').VideoFrame;
  close(): void;
}

export interface ExactSink {
  /** Time in seconds. The caller owns and must close each returned sample. */
  getSample(time: number): Promise<ExactVideoSample | null>;
  close(): void;
}

/** Use an InputVideoTrack from the same Mediabunny module instance. */
export const exactSink = bindExactSink(require('mediabunny')) as unknown as
  (track: ExactVideoTrack) => Promise<ExactSink>;
