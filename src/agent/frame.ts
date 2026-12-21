import { createHash } from 'node:crypto';
import { ImageDecoder } from '../ImageDecoder';
import { VideoFrame } from '../VideoFrame';

/** Coordinates are in pixels of the supplied image, relative to its top left. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type TargetState =
  | 'visible' | 'missing' | 'ambiguous' | 'disabled' | 'obscured' | 'unstable' | 'offscreen' | 'unknown';

export interface Target {
  readonly box?: Box;
  /** Application identity, e.g. a row ID and revision. Use an opaque, non-sensitive value. */
  readonly key?: string;
  /** Fingerprint of the page or application context, separate from record identity. */
  readonly scope?: string;
  readonly testId?: string;
  readonly state?: TargetState;
}

export interface Capture {
  readonly image: VideoFrame | Uint8Array;
  /** Original full viewport. Use only for a proportional full-screen resize, without padding. */
  readonly sourceSize?: Size;
  /** Media time in microseconds. Defaults to the VideoFrame timestamp or the local monotonic clock. */
  readonly timestamp?: number;
  readonly target?: Target;
  /** Opaque black rectangles applied before the image is exposed to the caller or stored. */
  readonly redact?: readonly Box[];
}

export type FrameInput = VideoFrame | Uint8Array | Capture;
export type ScreenInput = FrameInput | (() => FrameInput | Promise<FrameInput>);

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface FrameInfo extends Size {
  readonly timestamp: number;
  /** Dimensions of the original viewport before any resizing. */
  readonly sourceSize: Size;
  readonly mimeType: 'image/png' | 'image/jpeg';
  readonly sha256: string;
  readonly byteLength: number;
  readonly target?: Target;
  readonly redactions: readonly Box[];
}

export interface Observation extends FrameInfo {
  /** A copy of the model input. Send these bytes to ensure replay matches the request. */
  image(): Buffer;
}

export function digest(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function timestampUs(): number {
  return Number(process.hrtime.bigint() / 1000n);
}

export function textField(value: string, name: string, limit = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new TypeError(name + ' must be a nonempty string of at most ' + limit + ' characters');
  }
  return value;
}

export function validBox(box: Box): Box {
  const { x, y, width, height } = box;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new RangeError('Expected a finite rectangle with positive dimensions');
  }
  return Object.freeze({ x, y, width, height });
}

export function inside(b: Box, width: number, height: number): boolean {
  return b.x >= 0 && b.y >= 0 && b.x + b.width <= width && b.y + b.height <= height;
}

function size({ width, height }: Size): Size {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new RangeError('Expected positive integer viewport dimensions');
  }
  return Object.freeze({ width, height });
}

export function project(b: Box, from: Size, to: Size): Box {
  const sx = to.width / from.width, sy = to.height / from.height;
  return validBox({ x: b.x * sx, y: b.y * sy, width: b.width * sx, height: b.height * sy });
}

function normalizeTarget(t: Target): Target {
  const { key, testId, state } = t;
  if (state !== undefined && !['visible', 'missing', 'ambiguous', 'disabled', 'obscured',
    'unstable', 'offscreen', 'unknown'].includes(state)) throw new TypeError('Invalid target state');
  return Object.freeze({
    box: t.box === undefined ? undefined : validBox(t.box),
    key: key === undefined ? undefined : textField(key, 'key'),
    ...(t.scope === undefined ? {} : { scope: textField(t.scope, 'scope') }),
    testId: testId === undefined ? undefined : textField(testId, 'testId'),
    state,
  });
}

export function masks(boxes: readonly Box[]): readonly Box[] {
  return Object.freeze(boxes.map(box => {
    const { x, y, width, height } = validBox(box);
    return validBox({
      x: Math.floor(x), y: Math.floor(y),
      width: Math.ceil(x + width) - Math.floor(x),
      height: Math.ceil(y + height) - Math.floor(y),
    });
  }));
}

function applyMasks(rgba: Buffer, width: number, height: number, boxes: readonly Box[]) {
  for (const b of boxes) {
    if (!inside(b, width, height)) throw new RangeError('Redaction outside image');
    for (let y = b.y; y < b.y + b.height; y++) {
      const start = 4 * (width * y + b.x);
      rgba.fill(BLACK, start, start + b.width * 4);
    }
  }
}

const BLACK = Buffer.from([0, 0, 0, 255]);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
interface FrameData {
  bytes: Buffer;
  rgba?: Buffer;
  decoding?: Promise<Buffer>;
}
const frames = new WeakMap<Observation, FrameData>();

// Pixel buffers are owned by live observations only. Persistent records keep compressed bytes.
export function frameData(frame: Observation) {
  const data = frames.get(frame);
  if (!data) throw new TypeError('Expected an observation returned by agent.observe()');
  return data;
}

export function isObservation(value: unknown): value is Observation {
  return typeof value === 'object' && value !== null && frames.has(value as Observation);
}

export function frameInfo(frame: Observation): FrameInfo {
  const { image: _, ...info } = frame;
  return Object.freeze(info);
}

async function decode(bytes: Buffer, type: FrameInfo['mimeType']): Promise<VideoFrame> {
  const decoder = new ImageDecoder({ data: bytes, type });
  try {
    return (await decoder.decode()).image;
  } finally {
    decoder.close();
  }
}

async function pixels(frame: VideoFrame): Promise<Buffer> {
  try {
    const rgba = Buffer.alloc(frame.allocationSize({ format: 'RGBA' }));
    await frame.copyTo(rgba, { format: 'RGBA' });
    return rgba;
  } finally {
    frame.close();
  }
}

/** A loaded trace does not need pixel data until used in a new visual comparison. */
export function framePixels(observation: Observation): Buffer | Promise<Buffer> {
  const data = frameData(observation);
  if (data.rgba) return data.rgba;
  return data.decoding ??= decode(data.bytes, observation.mimeType).then(pixels);
}

function observation(info: FrameInfo, data: FrameData): Observation {
  const result = Object.freeze({ ...info, image: () => Buffer.from(data.bytes) });
  frames.set(result, data);
  return result;
}

export type TimedCapture = Capture & { readonly timestamp: number };

/** Pin the arrival time before sampling or queueing, not when model processing starts. */
export function timed(value: FrameInput): TimedCapture {
  const input: Capture = value instanceof VideoFrame || value instanceof Uint8Array
    ? { image: value } : value;
  if (!(input?.image instanceof VideoFrame || input?.image instanceof Uint8Array)) {
    throw new TypeError('Expected a VideoFrame or complete PNG or JPEG bytes');
  }
  const { image } = input;
  const timestamp = input.timestamp ?? (image instanceof VideoFrame ? image.timestamp : timestampUs());
  if (!Number.isSafeInteger(timestamp)) throw new RangeError('Expected integer microseconds');
  if (image instanceof VideoFrame && !image.codedWidth) throw new Error('Frame closed');
  return { image, timestamp, sourceSize: input.sourceSize, target: input.target, redact: input.redact };
}

/** Copy pending byte buffers and metadata, since a producer may reuse them on its next yield. */
export function retain(input: TimedCapture): TimedCapture {
  return {
    timestamp: input.timestamp, sourceSize: input.sourceSize && size(input.sourceSize),
    target: input.target && normalizeTarget(input.target), redact: input.redact && masks(input.redact),
    image: input.image instanceof VideoFrame ? input.image.clone() : Buffer.from(input.image),
  };
}

export async function capture(
  source: ScreenInput, redact: readonly Box[] = [], maxWidth = Infinity, owned = false,
  previous?: Observation,
): Promise<Observation> {
  const input = timed(typeof source === 'function' ? await source() : source);
  const { image, timestamp } = input;
  let target = input.target === undefined ? undefined : normalizeTarget(input.target);
  const extra = masks(input.redact ?? []);
  const original = input.sourceSize && size(input.sourceSize);

  // Only reuse validated pixel data. Never reuse the previous target identity or time.
  // Requiring byte equality avoids treating a visually similar screen as unchanged.
  if (previous && image instanceof Uint8Array && !redact.length && !extra.length &&
      !previous.redactions.length && previous.width <= maxWidth && frameData(previous).bytes.equals(image)) {
    const { width, height, mimeType, sha256, byteLength } = previous;
    if (original && Math.abs(original.height * width / original.width - height) > 1) {
      throw new RangeError('sourceSize must describe a proportional full-screen resize');
    }
    return observation({ timestamp, width, height, sourceSize: original ?? size(previous),
      mimeType, sha256, byteLength, target, redactions: extra }, frameData(previous));
  }

  let bytes: Buffer | undefined;
  let mimeType: FrameInfo['mimeType'] = 'image/png';
  let frame: VideoFrame;
  if (image instanceof VideoFrame) {
    frame = image.clone();
  } else {
    if (!(image instanceof Uint8Array)) throw new TypeError('Expected a VideoFrame, PNG or JPEG');
    bytes = owned && Buffer.isBuffer(image) ? image : Buffer.from(image);
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mimeType = 'image/jpeg';
    else if (!bytes.subarray(0, 8).equals(PNG)) throw new TypeError('Expected PNG or JPEG bytes');
    frame = await decode(bytes, mimeType);
  }

  const inputSize = { width: frame.codedWidth, height: frame.codedHeight };
  const sourceSize = original ?? size(inputSize);
  const width = Math.min(inputSize.width, maxWidth);
  const height = Math.max(1, Math.round(width * inputSize.height / inputSize.width));
  const scaled = width !== inputSize.width;
  const outputSize = { width, height };
  let redactions: readonly Box[], rgba: Buffer;
  try {
    if (original && Math.abs(original.height * inputSize.width / original.width - inputSize.height) > 1) {
      throw new RangeError('sourceSize must describe a proportional full-screen resize');
    }
    redactions = masks([...redact.map(b => project(b, sourceSize, inputSize)), ...extra]);
    if (scaled && target?.box) {
      target = normalizeTarget({ ...target, box: project(target.box, inputSize, outputSize) });
    }
    if (scaled && !redactions.length) {
      // Let the native scaler work in the decoder's pixel format before expanding to RGBA.
      rgba = await pixels(frame._scale(width, height));
    } else {
      rgba = await pixels(frame);
      if (scaled) {
        // Remove sensitive pixels before interpolation and black out the output region again.
        applyMasks(rgba, inputSize.width, inputSize.height, redactions);
        const sharp = require('sharp') as typeof import('sharp');
        rgba = await sharp(rgba, { raw: { ...inputSize, channels: 4 } })
          .resize(width, height, { fit: 'fill' }).raw().toBuffer();
        redactions = masks(redactions.map(b => project(b, inputSize, outputSize)));
      }
    }
  } finally {
    frame.close();
  }

  if (!bytes || redactions.length || scaled) {
    applyMasks(rgba, width, height, redactions);
    // Compressed screenshots stay byte-identical unless the user asks for redaction.
    const sharp = require('sharp') as typeof import('sharp');
    bytes = await sharp(rgba, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 }).toBuffer();
    mimeType = 'image/png';
  }

  return observation({ timestamp, width, height, sourceSize, mimeType, sha256: digest(bytes),
    byteLength: bytes.byteLength, target, redactions }, { bytes, rgba });
}

/** Validate bytes without re-encoding them or applying the original redactions a second time. */
export async function restore(info: FrameInfo, bytes: Buffer): Promise<Observation> {
  if (bytes.length !== info.byteLength || digest(bytes) !== info.sha256) {
    throw new Error('Trace image checksum mismatch');
  }
  if (!Number.isSafeInteger(info.timestamp)) throw new TypeError('Invalid trace timestamp');
  const sourceSize = size(info.sourceSize ?? info);
  const target = info.target === undefined ? undefined : normalizeTarget(info.target);
  const redactions = masks(info.redactions);
  if (redactions.some(b => !inside(b, info.width, info.height))) throw new RangeError('Invalid redaction');
  if (info.mimeType === 'image/png') {
    // IHDR contains dimensions at fixed offsets. These bytes were decoded or
    // encoded at capture and have just passed a full payload checksum.
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG) || bytes.readUInt32BE(12) !== 0x49484452 ||
        bytes.readUInt32BE(16) !== info.width || bytes.readUInt32BE(20) !== info.height) {
      throw new Error('Trace image dimensions or format mismatch');
    }
    return observation({ ...info, sourceSize, target, redactions }, { bytes });
  }
  // JPEG dimensions are variable-offset. Use the existing decoder as the authority.
  const decoded = await capture({ image: bytes, timestamp: info.timestamp, target: info.target });
  if (decoded.width !== info.width || decoded.height !== info.height || decoded.mimeType !== info.mimeType) {
    throw new Error('Trace image dimensions or format mismatch');
  }
  return observation({ ...info, sourceSize, target, redactions }, frameData(decoded));
}
