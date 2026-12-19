import { AudioData } from '../AudioData';
import { VideoFrame } from '../VideoFrame';
import { AudioSlice, AudioWindow } from '../agent-media';
import {
  Box, capture, FrameInput, isObservation, masks, Observation, project, retain, ScreenInput,
  timed, TimedCapture, validBox,
} from './frame';
import { checkTime, LatestQueue } from './latest';
import { generate, Regression } from './regression';
import { Action, ActionInput, Replay, StorageOptions, TraceStore } from './trace';
import { ClickCheck, ClickRequest, verify } from './verify';

export interface AgentOptions extends StorageOptions {
  /** Fixed redactions in original viewport pixels, applied before resizing. */
  readonly redact?: readonly Box[];
  /** Downscale model inputs to this maximum width while preserving the original viewport. */
  readonly maxWidth?: number;
}

export interface StreamOptions {
  /** Live mode replaces waiting frames. All mode applies backpressure and preserves every frame. */
  readonly mode?: 'latest' | 'all';
  readonly fps?: number;
  readonly signal?: AbortSignal;
  /** Defaults to 250 ms of preceding PCM. No audio is written to the trace. */
  readonly audioWindowUs?: number;
  /** Every incoming audio chunk, even when video is being replaced. Awaited in input order. */
  readonly onAudio?: (audio: AudioSlice) => void | Promise<void>;
  readonly onFrame?: (observation: Observation, audio: readonly AudioSlice[]) => void | Promise<void>;
}

export interface StreamResult {
  readonly last?: Observation;
  readonly submitted: number;
  readonly processed: number;
  readonly sampledOut: number;
  readonly replaced: number;
  readonly audioChunks: number;
}

/** One complete screen image, video frame, or timestamped chunk of decoded PCM. */
export type StreamItem = FrameInput | AudioData;

function release(item: StreamItem) {
  if (item instanceof VideoFrame || item instanceof AudioData) item.close();
  else if (item && typeof item === 'object' && 'image' in item && item.image instanceof VideoFrame) item.image.close();
}

async function consume(
  stream: AsyncIterable<StreamItem>, redact: readonly Box[], maxWidth: number,
  { mode = 'latest', fps = 4, signal, audioWindowUs = 250000, onAudio, onFrame }: StreamOptions,
): Promise<StreamResult> {
  if (mode !== 'all' && mode !== 'latest') throw new TypeError('Invalid stream mode');
  if (!Number.isSafeInteger(audioWindowUs) || audioWindowUs < 0) throw new RangeError('Invalid audio window');
  signal?.throwIfAborted();
  const audio = new AudioWindow();
  let last: Observation | undefined;
  let audioChunks = 0, total = 0;
  let previous = -Infinity;
  // Keep one interruptible read, without retaining a handler per frame on a long-lived promise.
  let interrupt: ((error: unknown) => void) | undefined;
  let failure: { reason: unknown } | undefined;
  const stop = (reason: unknown) => {
    failure ??= { reason };
    interrupt?.(failure.reason);
  };
  const abort = () => stop(signal!.reason);
  const process = async (frame: TimedCapture) => {
    try {
      signal?.throwIfAborted();
      const t = frame.timestamp;
      const preceding = audio.read(t - audioWindowUs, t);
      const observation = await capture(frame, redact, maxWidth, mode === 'latest');
      signal?.throwIfAborted();
      await onFrame?.(observation, preceding);
      last = observation;
    } catch (error) {
      stop(error);
      throw error;
    }
  };
  const queue = mode === 'latest'
    ? new LatestQueue<TimedCapture>(process, retain, release, { fps }) : undefined;
  const iterator = stream[Symbol.asyncIterator]();
  let finished = false, abandoned = false;
  function read() {
    return new Promise<IteratorResult<StreamItem>>((resolve, reject) => {
      if (failure) return reject(failure.reason);
      interrupt = error => { abandoned = true; reject(error); };
      Promise.resolve(iterator.next()).then(item => {
        interrupt = undefined;
        if (!abandoned) resolve(item);
        else if (!item.done) release(item.value);
      }, reject);
    });
  }
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      const item = await read();
      if (item.done) { finished = true; break; }
      const media = item.value;
      try {
        if (failure) throw failure.reason;
        if (media instanceof AudioData) {
          const chunk = audio.push(media, !!onAudio);
          audioChunks++;
          if (onAudio) await onAudio(chunk!);
        } else {
          const frame = timed(media);
          if (queue) queue.submit(frame);
          else {
            checkTime(frame.timestamp, previous);
            previous = frame.timestamp;
            await process(frame);
            total++;
          }
        }
      } finally {
        release(media);
      }
    }
    await queue?.close();
    signal?.throwIfAborted();
    const stats = queue?.stats;
    return { last, audioChunks, submitted: stats?.submitted ?? total, processed: stats?.processed ?? total,
      sampledOut: stats?.sampledOut ?? 0, replaced: stats?.replaced ?? 0 };
  } catch (error) {
    if (!finished && iterator.return) {
      // An async generator can queue return() behind a stalled next(). Notify it but
      // do not let that read prevent the consumer from receiving its original error.
      const cleanup = (async () => { await iterator.return!(); })().catch(() => {});
      if (!abandoned) await cleanup;
    }
    // Wait for the active callback but keep the original input or consumer error.
    await queue?.close({ discardPending: true }).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

/** One recording session. All observations and decisions are explicit, never inferred by wall time. */
export class Agent {
  private readonly trace: TraceStore;
  private readonly redact: readonly Box[];
  private readonly maxWidth: number;

  constructor(options: AgentOptions = {}) {
    this.trace = new TraceStore(options);
    this.redact = masks(options.redact ?? []);
    this.maxWidth = options.maxWidth ?? Infinity;
    if (this.maxWidth !== Infinity && (!Number.isSafeInteger(this.maxWidth) || this.maxWidth < 1)) {
      throw new RangeError('maxWidth must be a positive integer');
    }
  }

  /** Single inputs are borrowed. Streams transfer ownership of VideoFrame and AudioData handles. */
  observe(source: ScreenInput): Promise<Observation>;
  observe(source: AsyncIterable<StreamItem>, options?: StreamOptions): Promise<StreamResult>;
  observe(source: ScreenInput | AsyncIterable<StreamItem>, options: StreamOptions = {}) {
    if (source && typeof source === 'object' && Symbol.asyncIterator in source) {
      return consume(source, this.redact, this.maxWidth, options);
    }
    return capture(source, this.redact, this.maxWidth);
  }

  private checkMasks(observation?: Observation) {
    if (!observation || !this.redact.length) return;
    for (const mask of masks(this.redact.map(b => project(b, observation.sourceSize, observation)))) {
      if (!observation.redactions.some(b => b.x <= mask.x && b.y <= mask.y &&
          b.x + b.width >= mask.x + mask.width && b.y + b.height >= mask.y + mask.height)) {
        throw new Error('Observation does not have the required redactions');
      }
    }
  }

  /** Advisory only. Never performs input, retries, or changes a target. */
  async verifyBeforeClick(request: ClickRequest): Promise<ClickCheck> {
    const args = { ...request, box: request.box && validBox(request.box) };
    this.checkMasks(args.planned);
    const current = isObservation(args.current) ? args.current
      : await capture(args.current, this.redact, this.maxWidth, false, args.planned);
    this.checkMasks(current);
    return verify(args, current);
  }

  /** Commit a complete action with its exact input, optional preflight and result. */
  async remember(action: ActionInput): Promise<Action> {
    this.checkMasks(action.planned ?? action.check?.planned);
    this.checkMasks(action.check?.current);
    this.checkMasks(action.after);
    return this.trace.remember(action);
  }

  /** Load and verify the recorded images. Does not repeat any application actions. */
  async replay(action: string | Action): Promise<Replay> {
    const replay = await this.trace.replay(action);
    this.checkMasks(replay.planned);
    this.checkMasks(replay.current);
    this.checkMasks(replay.after);
    return replay;
  }

  /** Discover recorded actions in media time order without loading the images. */
  actions(): Promise<readonly Action[]> {
    return this.trace.list();
  }

  /** Returns runnable source for review. The SDK never executes the generated test. */
  async generateRegressionTest(action: string | Action, regression?: Regression): Promise<string> {
    return generate(await this.replay(action), regression);
  }
}

export function createAgent(options: AgentOptions = {}): Agent {
  return new Agent(options);
}
