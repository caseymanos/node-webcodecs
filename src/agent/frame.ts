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
  readonly testId?: string;
  readonly state?: TargetState;
}

export interface Capture {
  readonly image: VideoFrame | Uint8Array;
  /** Media time in microseconds. Defaults to the VideoFrame timestamp or the local monotonic clock. */
  readonly timestamp?: number;
  readonly target?: Target;
  /** Opaque black rectangles applied before the image is exposed to the caller or stored. */
  readonly redact?: readonly Box[];
}

type FrameInput = VideoFrame | Uint8Array | Capture;
export type ScreenInput = FrameInput | (() => FrameInput | Promise<FrameInput>);

export interface FrameInfo {
  readonly timestamp: number;
  readonly width: number;
  readonly height: number;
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

function normalizeTarget(t: Target): Target {
  const { key, testId, state } = t;
  if (state !== undefined && !['visible', 'missing', 'ambiguous', 'disabled', 'obscured',
    'unstable', 'offscreen', 'unknown'].includes(state)) throw new TypeError('Invalid target state');
  return Object.freeze({
    box: t.box === undefined ? undefined : validBox(t.box),
    key: key === undefined ? undefined : textField(key, 'key'),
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
const frames = new WeakMap<Observation, { bytes: Buffer; rgba: Buffer }>();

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

export async function capture(source: ScreenInput, redact: readonly Box[] = []): Promise<Observation> {
  const value = typeof source === 'function' ? await source() : source;
  const input: Capture = value instanceof VideoFrame || value instanceof Uint8Array
    ? { image: value } : value;
  const { image } = input;
  const timestamp = input.timestamp ?? (image instanceof VideoFrame ? image.timestamp : timestampUs());
  if (!Number.isSafeInteger(timestamp)) throw new RangeError('Expected integer microseconds');
  const target = input.target === undefined ? undefined : normalizeTarget(input.target);
  const redactions = masks([...redact, ...(input.redact ?? [])]);

  let bytes: Buffer | undefined;
  let mimeType: FrameInfo['mimeType'] = 'image/png';
  let frame: VideoFrame;
  if (image instanceof VideoFrame) {
    frame = image.clone();
  } else {
    if (!(image instanceof Uint8Array)) throw new TypeError('Expected a VideoFrame, PNG or JPEG');
    bytes = Buffer.from(image);
    if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mimeType = 'image/jpeg';
    else if (!bytes.subarray(0, 8).equals(PNG)) throw new TypeError('Expected PNG or JPEG bytes');
    const decoder = new ImageDecoder({ data: bytes, type: mimeType });
    try {
      frame = (await decoder.decode()).image;
    } finally {
      decoder.close();
    }
  }

  const width = frame.codedWidth, height = frame.codedHeight;
  let rgba: Buffer;
  try {
    rgba = Buffer.alloc(frame.allocationSize({ format: 'RGBA' }));
    await frame.copyTo(rgba, { format: 'RGBA' });
  } finally {
    frame.close();
  }

  if (!bytes || redactions.length) {
    applyMasks(rgba, width, height, redactions);
    // Compressed screenshots stay byte-identical unless the user asks for redaction.
    const sharp = require('sharp') as typeof import('sharp');
    bytes = await sharp(rgba, { raw: { width, height, channels: 4 } })
      .png({ compressionLevel: 1 }).toBuffer();
    mimeType = 'image/png';
  }

  const encoded = bytes;
  const result: Observation = Object.freeze({
    timestamp, width, height, mimeType, sha256: digest(encoded), byteLength: encoded.byteLength,
    target, redactions, image: () => Buffer.from(encoded),
  });
  frames.set(result, { bytes: encoded, rgba });
  return result;
}

/** Decode the stored bytes without applying the original redactions a second time. */
export async function restore(info: FrameInfo, bytes: Buffer): Promise<Observation> {
  if (bytes.length !== info.byteLength || digest(bytes) !== info.sha256) {
    throw new Error('Trace image checksum mismatch');
  }
  const decoded = await capture({ image: bytes, timestamp: info.timestamp, target: info.target });
  if (decoded.width !== info.width || decoded.height !== info.height || decoded.mimeType !== info.mimeType) {
    throw new Error('Trace image dimensions or format mismatch');
  }
  const result = Object.freeze({ ...decoded, redactions: masks(info.redactions) });
  frames.set(result, frameData(decoded));
  return result;
}
