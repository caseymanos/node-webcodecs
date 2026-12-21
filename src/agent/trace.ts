import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  digest, frameData, FrameInfo, frameInfo, Observation, restore, textField,
} from './frame';
import { ClickCheck, Decision, decisionInfo } from './verify';
import { Regression, validateRegression } from './regression';
import { renderReplay } from './viewer';

export type Outcome = 'succeeded' | 'failed' | 'skipped' | 'unknown';
/** Explicitly opted-in fields, e.g. a run ID, proposed operation or measured model latency. */
export type ActionMetadata = Readonly<Record<string, string | number | boolean | null>>;

export type ActionInput = {
  readonly id: string;
  readonly label?: string;
  readonly metadata?: ActionMetadata;
  /** Optional SHA-256 computed independently from the exact bytes in the model request. */
  readonly modelInputSha256?: string;
  /** An application-supplied outcome. A visual match does not imply success. */
  readonly outcome?: Outcome;
  readonly after?: Observation;
  readonly regression?: Regression;
} & (
  | { readonly planned: Observation; readonly check?: never }
  | { readonly check: ClickCheck; readonly planned?: never }
);

export interface Action {
  readonly id: string;
  readonly label?: string;
  readonly metadata?: ActionMetadata;
  readonly modelInputSha256?: string;
  readonly outcome: Outcome;
  readonly planned: FrameInfo;
  readonly current?: FrameInfo;
  readonly decision?: Decision;
  readonly after?: FrameInfo;
  readonly regression?: Regression;
}

export interface Replay {
  readonly action: Action;
  readonly planned: Observation;
  readonly current?: Observation;
  readonly after?: Observation;
  /** Standalone, offline, contains the full recorded images. No actions are performed. */
  toHTML(): string;
}

interface RecordData {
  readonly action: Action;
  readonly images: Map<string, Buffer>;
  readonly size: number;
}

function metadata(fields?: ActionMetadata): ActionMetadata | undefined {
  if (fields === undefined) return undefined;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(fields))) {
    throw new TypeError('Expected a plain metadata object');
  }
  const entries = Object.entries(fields);
  if (entries.length > 32) throw new RangeError('Expected at most 32 metadata fields');
  for (const [key, value] of entries) {
    textField(key, 'metadata key', 64);
    if (value !== null && typeof value !== 'boolean' &&
        !(typeof value === 'string' && value.length <= 1024) && !Number.isFinite(value)) {
      throw new TypeError('Expected short strings, finite numbers, booleans or null in metadata');
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

function prepare(input: ActionInput): RecordData {
  const { check, after, outcome = 'unknown' } = input;
  if (!['succeeded', 'failed', 'skipped', 'unknown'].includes(outcome)) {
    throw new TypeError('Unknown action outcome');
  }
  if (check && input.planned) throw new TypeError('Supply a check or a planned observation');
  const decision = check && decisionInfo(check);
  const planned = check?.planned ?? input.planned;
  const current = check?.current;
  if (!planned) throw new TypeError('A check or a planned observation is required');
  if (input.modelInputSha256 !== undefined && input.modelInputSha256 !== planned.sha256) {
    throw new Error('Model input checksum does not match the planning image');
  }
  if (input.regression?.kind === 'playwright' && !input.regression.click && !planned.target?.testId) {
    throw new TypeError('Provide a click test ID or record a Playwright target');
  }
  if (after && after.timestamp < (current ?? planned).timestamp) {
    throw new RangeError('Outcome frame precedes the action');
  }
  const images = new Map<string, Buffer>();
  let size = 0;
  for (const frame of [planned, current, after]) {
    if (!frame) continue;
    const { bytes } = frameData(frame);
    if (!images.has(frame.sha256)) {
      images.set(frame.sha256, bytes);
      size += bytes.byteLength;
    }
  }
  const action: Action = Object.freeze({
    id: textField(input.id, 'id'),
    label: input.label === undefined ? undefined : textField(input.label, 'label', 1024),
    metadata: metadata(input.metadata), modelInputSha256: input.modelInputSha256,
    outcome, planned: frameInfo(planned), current: current && frameInfo(current),
    decision, after: after && frameInfo(after),
    regression: input.regression === undefined ? undefined : validateRegression(input.regression, !!check),
  });
  return { action, images, size };
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

// Publish only complete files. A hard link makes competing writers fail on duplicate IDs
// without exposing a partial record or replacing another writer's action.
async function publish(path: string, data: Buffer, expectedDigest?: string) {
  // An unchanged screen can appear in hundreds of actions. Check the durable
  // copy first, retaining the link-time check for racing writers.
  if (expectedDigest) {
    try {
      if (digest(await readFile(path)) !== expectedDigest) throw new Error('Trace image checksum mismatch');
      return;
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error;
    }
  }
  const tmp = path + '.' + randomUUID() + '.tmp';
  const file = await open(tmp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(tmp, path);
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error;
      if (!expectedDigest) throw new Error('Duplicate action ID');
      if (digest(await readFile(path)) !== expectedDigest) throw new Error('Trace image checksum mismatch');
    }
  } finally {
    await unlink(tmp);
  }
}

function freeze<T>(object: T): T {
  if (object && typeof object === 'object') {
    for (const value of Object.values(object)) freeze(value);
    Object.freeze(object);
  }
  return object;
}

async function readAction(dir: string, file: string): Promise<Action> {
  const envelope = JSON.parse(await readFile(join(dir, file), 'utf8'));
  if (envelope.version !== 1 || !envelope.action ||
      digest(JSON.stringify(envelope.action)) !== envelope.sha256 ||
      digest(textField(envelope.action.id, 'id')) + '.json' !== file) {
    throw new Error('Invalid trace record or checksum');
  }
  return freeze(envelope.action as Action);
}

export interface StorageOptions {
  /** Use one private local directory per run. Omit for in-memory storage only. */
  readonly directory?: string;
  /** Compressed image budget for the in-memory action history, or maximum single disk action. */
  readonly maxBytes?: number;
  /** Maximum number of retained in-memory actions. */
  readonly maxActions?: number;
}

export class TraceStore {
  private readonly directory?: string;
  private readonly maxBytes: number;
  private readonly maxActions: number;
  private readonly memory = new Map<string, RecordData>();
  private ready?: Promise<unknown>;
  private size = 0;

  constructor({ directory, maxBytes = 64 * 1024 * 1024, maxActions = 256 }: StorageOptions) {
    if (directory !== undefined) this.directory = resolve(textField(directory, 'directory', 4096));
    if (![maxBytes, maxActions].every(n => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError('Expected positive integer storage limits');
    }
    this.maxBytes = maxBytes;
    this.maxActions = maxActions;
  }

  async remember(input: ActionInput): Promise<Action> {
    const record = prepare(input);
    const { action, size, images } = record;
    if (size > this.maxBytes) throw new RangeError('Action exceeds maxBytes');
    if (this.directory) {
      const dir = this.directory;
      this.ready ??= Promise.all(['frames', 'actions'].map(name =>
        mkdir(join(dir, name), { recursive: true, mode: 0o700 }))).catch(error => {
        this.ready = undefined;
        throw error;
      });
      await this.ready;
      const path = join(dir, 'actions', digest(action.id) + '.json');
      try {
        await stat(path);
        throw new Error('Duplicate action ID');
      } catch (error) {
        if (code(error) !== 'ENOENT') throw error;
      }
      await Promise.all([...images].map(([hash, bytes]) =>
        publish(join(dir, 'frames', hash), bytes, hash)));
      const envelope = { version: 1, action, sha256: digest(JSON.stringify(action)) };
      await publish(path, Buffer.from(JSON.stringify(envelope)));
    } else {
      if (this.memory.has(action.id)) throw new Error('Duplicate action ID');
      while (this.size + size > this.maxBytes || this.memory.size >= this.maxActions) {
        const oldest: RecordData = this.memory.values().next().value!;
        this.size -= oldest.size;
        this.memory.delete(oldest.action.id);
      }
      this.memory.set(action.id, record);
      this.size += size;
    }
    return action;
  }

  async list(): Promise<readonly Action[]> {
    const results: Action[] = [];
    if (this.directory) {
      const dir = join(this.directory, 'actions');
      let files: string[];
      try {
        files = await readdir(dir);
      } catch (error) {
        if (code(error) === 'ENOENT') return [];
        throw error;
      }
      const names = files.filter(name => /^[a-f0-9]{64}\.json$/.test(name));
      for (let i = 0; i < names.length; i += 16) {
        results.push(...await Promise.all(names.slice(i, i + 16).map(name => readAction(dir, name))));
      }
    } else {
      for (const { action } of this.memory.values()) results.push(action);
    }
    return results.sort((a, b) => a.planned.timestamp - b.planned.timestamp ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async replay(ref: string | Action): Promise<Replay> {
    const id = textField(typeof ref === 'string' ? ref : ref.id, 'id');
    const record = this.memory.get(id);
    const dir = this.directory;
    let action = record?.action;
    if (dir) {
      try {
        action = await readAction(join(dir, 'actions'), digest(id) + '.json');
      } catch (error) {
        if (code(error) !== 'ENOENT') throw error;
      }
    }
    if (!action) throw new Error('Unknown or evicted action: ' + id);

    const pending = new Map<string, Promise<Buffer>>();
    const read = async (frame: FrameInfo) => {
      const hash = frame.sha256;
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid frame reference');
      let data = pending.get(hash);
      if (!data) {
        data = dir ? readFile(join(dir, 'frames', hash)) : Promise.resolve(record!.images.get(hash)!);
        pending.set(hash, data);
      }
      return restore(frame, await data);
    };
    const original = read(action.planned);
    const [planned, current, after] = await Promise.all([
      original, action.decision?.reason === 'same-observation' ? original : action.current && read(action.current),
      action.after && read(action.after),
    ]);
    return Object.freeze({
      action, planned, current, after,
      toHTML() { return renderReplay(this); },
    });
  }
}
