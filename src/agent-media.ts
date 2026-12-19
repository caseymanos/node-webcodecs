import type { AudioData } from './AudioData';
import type { VideoFrame } from './VideoFrame';

function checkTime(timestamp: number, previous: number) {
  if (!Number.isSafeInteger(timestamp) || timestamp < previous) {
    throw new RangeError('Expected nondecreasing integer timestamps in microseconds');
  }
}

/** One inference in progress, one replaceable waiting frame. */
export class LatestFrameQueue {
  private pending?: VideoFrame;
  private active?: Promise<void>;
  private last = -Infinity;
  private next = -Infinity;
  private readonly interval: number;
  private closed = false;
  private failure?: Error;
  private counts = { submitted: 0, sampledOut: 0, replaced: 0, processed: 0, discarded: 0, failed: 0 };

  constructor(
    private readonly consume: (frame: VideoFrame) => void | Promise<void>,
    { fps = 4 }: { fps?: number } = {},
  ) {
    if (!(fps > 0)) throw new RangeError('fps must be positive');
    this.interval = 1e6 / fps;
  }

  get stats() {
    return { ...this.counts, active: !!this.active, pending: !!this.pending };
  }

  /** Copies the handle immediately. The caller still owns the input frame. */
  submit(frame: VideoFrame): boolean {
    if (this.failure) throw this.failure;
    if (this.closed) throw new Error('Queue closed');
    if (!frame.codedWidth) throw new Error('Frame closed');
    const t = frame.timestamp;
    checkTime(t, this.last);
    this.last = t;
    this.counts.submitted++;
    if (t < Math.round(this.next)) {
      this.counts.sampledOut++;
      return false;
    }
    const copy = frame.clone();
    this.next = t + this.interval;
    if (this.pending) {
      this.pending.close();
      this.counts.replaced++;
    }
    this.pending = copy;
    if (!this.active) this.start();
    return true;
  }

  private start() {
    const frame = this.pending!;
    this.pending = undefined;
    // Install the promise before invoking user code, including reentrant submit().
    this.active = Promise.resolve().then(async () => {
      try {
        await this.consume(frame);
        this.counts.processed++;
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
        this.counts.failed++;
        this.discard();
      } finally {
        frame.close();
        this.active = undefined;
        if (this.pending) this.start();
      }
    });
  }

  private discard() {
    if (this.pending) {
      this.pending.close();
      this.pending = undefined;
      this.counts.discarded++;
    }
  }

  async flush(): Promise<void> {
    while (this.active) await this.active;
    if (this.failure) throw this.failure;
  }

  /** Stop accepting input. Finish active work and optionally discard the waiting frame. */
  close({ discardPending = false } = {}): Promise<void> {
    this.closed = true;
    if (discardPending) this.discard();
    return this.flush();
  }
}

export interface ScreenMemoryOptions {
  /** Maximum width of background JPEGs. */
  width?: number;
  /** Fraction of pixels that must change relative to the last stored screen. */
  changeThreshold?: number;
  /** Maximum interval between captures on static screens, in us. Infinity disables. */
  heartbeatUs?: number;
  /** Limit on retained compressed image bytes. */
  maxBytes?: number;
  maxEntries?: number;
}

export interface ScreenSnapshot {
  readonly timestamp: number;
  readonly actionId?: string;
  readonly reason: 'action' | 'initial' | 'heartbeat' | 'change';
  readonly width: number;
  readonly height: number;
  readonly mimeType: 'image/jpeg' | 'image/png';
  /** Treat the shared image as read-only. */
  readonly data: Buffer;
}

async function rgba(frame: VideoFrame, width: number, height: number) {
  const scaled = frame.codedWidth === width && frame.codedHeight === height
    ? frame : frame._scale(width, height);
  try {
    const pixels = Buffer.alloc(width * height * 4);
    await scaled.copyTo(pixels, { format: 'RGBA' });
    return pixels;
  } finally {
    if (scaled !== frame) scaled.close();
  }
}

function changed(before: Buffer, after: Buffer, threshold: number) {
  const limit = threshold * after.length / 4;
  let count = 0;
  for (let i = 0; i < after.length; i += 4) {
    const delta = Math.abs(before[i] - after[i]) + Math.abs(before[i + 1] - after[i + 1])
      + Math.abs(before[i + 2] - after[i + 2]);
    if (delta > 72 && ++count >= limit) return true;
  }
  return threshold === 0;
}

/** In-memory rolling screen history. Only record() requires the optional sharp peer. */
export class ScreenMemory {
  private readonly options: Required<ScreenMemoryOptions>;
  private readonly history: ScreenSnapshot[] = [];
  private readonly actions = new Map<string, ScreenSnapshot>();
  private previous?: Buffer;
  private last = -Infinity;
  private busy = false;
  private size = 0;

  constructor({
    width = 640, changeThreshold = 0.005, heartbeatUs = 500000,
    maxBytes = 64 * 1024 * 1024, maxEntries = 2048,
  }: ScreenMemoryOptions = {}) {
    for (const n of [width, maxBytes, maxEntries]) {
      if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('Expected positive integer limits');
    }
    if (!(changeThreshold >= 0 && changeThreshold <= 1) || !(heartbeatUs > 0)) {
      throw new RangeError('Invalid change threshold or heartbeat interval');
    }
    this.options = { width, changeThreshold, heartbeatUs, maxBytes, maxEntries };
  }

  get bytes() { return this.size; }
  get entries(): readonly ScreenSnapshot[] { return this.history.slice(); }
  byAction(id: string) { return this.actions.get(id); }

  /** Last retained observation at or before timestamp. Never looks into the future. */
  at(timestamp: number): ScreenSnapshot | undefined {
    let lo = 0, hi = this.history.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.history[mid].timestamp <= timestamp) lo = mid + 1;
      else hi = mid;
    }
    return this.history[lo - 1];
  }

  clear() {
    if (this.busy) throw new Error('Await record before clearing');
    this.history.length = 0;
    this.actions.clear();
    this.previous = undefined;
    this.size = 0;
    this.last = -Infinity;
  }

  /** Await each write. Action IDs bypass all sampling and must be unique while retained. */
  async record(input: VideoFrame, actionId?: string): Promise<ScreenSnapshot | null> {
    if (this.busy) throw new Error('Await the previous record before writing');
    const timestamp = input.timestamp;
    checkTime(timestamp, this.last);
    if (actionId !== undefined && (!actionId || this.actions.has(actionId))) {
      throw new Error('Expected a unique, nonempty action ID');
    }
    const frame = input.clone();
    this.busy = true;
    try {
      const { width: limit, changeThreshold, heartbeatUs, maxBytes, maxEntries } = this.options;
      const last = this.history[this.history.length - 1];
      const thumbnail = await rgba(frame, 160, 90);
      const reason = actionId ? 'action' : !last ? 'initial'
        : timestamp - last.timestamp >= heartbeatUs ? 'heartbeat' : 'change';
      if (reason === 'change' && !changed(this.previous!, thumbnail, changeThreshold)) {
        this.last = timestamp;
        return null;
      }

      const width = actionId ? frame.codedWidth : Math.min(limit, frame.codedWidth);
      const height = Math.max(1, Math.round(width * frame.codedHeight / frame.codedWidth));
      const pixels = await rgba(frame, width, height);
      const sharp = require('sharp') as typeof import('sharp');
      const image = sharp(pixels, { raw: { width, height, channels: 4 } });
      const data = await (actionId ? image.png({ compressionLevel: 1 })
        : image.removeAlpha().jpeg({ quality: 80 })).toBuffer();
      if (data.length > maxBytes) throw new RangeError('Snapshot exceeds maxBytes');
      const entry: ScreenSnapshot = Object.freeze({
        timestamp, actionId, reason, width, height, data,
        mimeType: actionId ? 'image/png' : 'image/jpeg',
      });
      while (this.history.length >= maxEntries || this.size + data.length > maxBytes) {
        const old = this.history.shift()!;
        if (old.actionId) this.actions.delete(old.actionId);
        this.size -= old.data.length;
      }
      this.history.push(entry);
      if (actionId) this.actions.set(actionId, entry);
      this.size += data.length;
      this.previous = thumbnail;
      this.last = timestamp;
      return entry;
    } finally {
      frame.close();
      this.busy = false;
    }
  }
}

export interface AudioSlice {
  /** Time of the first sample in microseconds. */
  timestamp: number;
  sampleRate: number;
  channels: number;
  /** Interleaved PCM in channel order. */
  samples: Float32Array;
}

/** A rolling PCM buffer on the decoder's clock, independent of video backpressure. */
export class AudioWindow {
  private readonly chunks: AudioSlice[] = [];
  private size = 0;
  private last = -Infinity;
  private readonly maxBytes: number;

  constructor({ maxBytes = 4 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid maxBytes');
    this.maxBytes = maxBytes;
  }

  get bytes() { return this.size; }

  /** Copy immediately. Optionally return an independent slice for a live audio consumer. */
  push(audio: AudioData): void;
  push(audio: AudioData, copy: boolean): AudioSlice | undefined;
  push(audio: AudioData, copy = false): AudioSlice | undefined {
    if (!audio.format) throw new Error('Audio closed');
    const { timestamp, sampleRate, numberOfChannels: channels, numberOfFrames } = audio;
    checkTime(timestamp, this.last);
    const length = channels * numberOfFrames;
    if (length * 4 > this.maxBytes) throw new RangeError('Audio chunk exceeds maxBytes');
    const samples = new Float32Array(length);
    audio.copyTo(samples, { format: 'f32', planeIndex: 0 });
    while (this.size + samples.byteLength > this.maxBytes) {
      this.size -= this.chunks.shift()!.samples.byteLength;
    }
    this.chunks.push({ timestamp, sampleRate, channels, samples });
    this.last = timestamp;
    this.size += samples.byteLength;
    return copy ? { timestamp, sampleRate, channels, samples: samples.slice() } : undefined;
  }

  /** Copies the available samples in [startUs, endUs). Missing time remains a gap. */
  read(startUs: number, endUs: number): AudioSlice[] {
    checkTime(startUs, -Infinity);
    checkTime(endUs, startUs);
    const result: AudioSlice[] = [];
    for (const { timestamp, sampleRate, channels, samples } of this.chunks) {
      if (timestamp >= endUs) break;
      const first = Math.max(0, Math.ceil((startUs - timestamp) * sampleRate / 1e6));
      const end = Math.min(samples.length / channels, Math.ceil((endUs - timestamp) * sampleRate / 1e6));
      if (first < end) {
        result.push({
          timestamp: timestamp + first * 1e6 / sampleRate,
          sampleRate, channels, samples: samples.slice(first * channels, end * channels),
        });
      }
    }
    return result;
  }

  clear() {
    this.chunks.length = 0;
    this.size = 0;
    this.last = -Infinity;
  }
}
