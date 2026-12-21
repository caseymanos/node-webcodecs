import { Box, frameData, framePixels, inside, Observation, project, ScreenInput, validBox } from './frame';

export type Verdict = 'match' | 'changed' | 'review';
export type DecisionReason =
  | 'unchanged' | 'pixels' | 'context' | 'identity' | 'identity-unavailable'
  | 'moved' | 'document' | 'viewport' | 'unavailable' | 'masked' | 'too-old' | 'same-observation';

export interface ClickRequest {
  /** Pin the observation that was actually given to the planner. */
  readonly planned: Observation;
  /** Supply a fresh observation or a source to capture just in time. */
  readonly current: Observation | ScreenInput;
  /** The original target in image pixels. Defaults to planned.target.box. */
  readonly box?: Box;
  /** Fraction of changed pixels. Defaults to 0.005. */
  readonly threshold?: number;
  /** Treat changes near the target as review signals. Defaults to true. */
  readonly reviewContext?: boolean;
  /** Optional upper bound on the gap between the two capture timestamps. */
  readonly maxGapUs?: number;
}

export interface Decision {
  readonly status: Verdict;
  readonly reason: DecisionReason;
  readonly box: Box;
  /** Unrounded target mapped to original viewport pixels. */
  readonly sourceBox: Box;
  readonly gapUs: number;
  readonly threshold: number;
  readonly reviewContext: boolean;
  readonly maxGapUs?: number;
  /** Absent if the two views cannot be compared. */
  readonly targetDiff?: number;
  readonly contextDiff?: number;
}

export interface ClickCheck extends Decision {
  readonly planned: Observation;
  readonly current: Observation;
}

const checks = new WeakSet<ClickCheck>();

export function decisionInfo(value: ClickCheck): Decision {
  if (!checks.has(value)) throw new TypeError('Expected the result of verifyBeforeClick()');
  const { planned: _, current: __, ...info } = value;
  return Object.freeze(info);
}

// Use round-to-even for half-pixel ties. Keep small controls at least one pixel wide.
function round(n: number) {
  return n % 1 === 0.5 ? Math.round(n / 2) * 2 : Math.round(n);
}

function grid(box: Box): Box {
  const { x, y, width, height } = validBox(box);
  return Object.freeze({ x: round(x), y: round(y), width: Math.max(1, round(width)),
    height: Math.max(1, round(height)) });
}

function sameBox(a: Box, b: Box): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function intersects(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width &&
    a.y < b.y + b.height && b.y < a.y + a.height;
}

function contextBox(b: Box, w: number, h: number): Box {
  const x = Math.max(0, b.x - 64), y = Math.max(0, b.y - 16);
  return { x, y, width: Math.min(w, b.x + b.width + 64) - x,
    height: Math.min(h, b.y + b.height + 16) - y };
}

function luma(data: Buffer, i: number): number {
  return (19595 * data[i] + 38470 * data[i + 1] + 7471 * data[i + 2] + 32768) >>> 16;
}

function differences(a: Buffer, b: Buffer, stride: number, rect: Box, target: Box) {
  let contextCount = 0, targetCount = 0;
  const { x, y, width, height } = rect;
  // Most screens are static. A single word comparison skips unchanged pixels.
  // A Buffer need not be aligned, so keep a byte-wise fallback.
  const pa = a.byteOffset % 4 ? null : new Uint32Array(a.buffer, a.byteOffset, a.length / 4);
  const pb = b.byteOffset % 4 ? null : new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
  for (let row = y; row < y + height; row++) {
    const base = row * stride, start = base + x, end = start + width;
    const inBounds = row >= target.y && row < target.y + target.height;
    const left = base + target.x, right = left + target.width;
    for (let p = start; p < end; p++) {
      if (pa && pb && pa[p] === pb[p]) continue;
      const i = p * 4;
      // Equal-luminance color changes can reverse the meaning of a control.
      if (Math.abs(luma(a, i) - luma(b, i)) > 24 || Math.abs(a[i + 3] - b[i + 3]) > 24 ||
          Math.abs(a[i] - b[i]) > 72 || Math.abs(a[i + 1] - b[i + 1]) > 72 ||
          Math.abs(a[i + 2] - b[i + 2]) > 72) {
        contextCount++;
        if (inBounds && p >= left && p < right) targetCount++;
      }
    }
  }
  return { targetDiff: targetCount / (target.width * target.height),
    contextDiff: contextCount / (width * height) };
}

export async function verify(
  { planned, box, threshold = 0.005, reviewContext = true, maxGapUs }: ClickRequest,
  current: Observation,
): Promise<ClickCheck> {
  const left = frameData(planned), right = frameData(current);
  const gapUs = current.timestamp - planned.timestamp;
  if (gapUs < 0 || !Number.isSafeInteger(gapUs)) throw new RangeError('Invalid observation order');
  if (!(threshold > 0 && threshold <= 1) || typeof threshold !== 'number') {
    throw new RangeError('threshold must be in (0, 1]');
  }
  if (typeof reviewContext !== 'boolean') throw new TypeError('Expected a boolean reviewContext');
  if (maxGapUs !== undefined && (!Number.isSafeInteger(maxGapUs) || maxGapUs < 0)) {
    throw new RangeError('Invalid maxGapUs');
  }
  const from = planned.target, to = current.target;
  const raw = box ?? from?.box;
  if (!raw) throw new TypeError('Supply a planned target box');
  const target = grid(raw);
  if (!inside(raw, planned.width, planned.height) || !inside(target, planned.width, planned.height)) {
    throw new RangeError('Target outside planned image');
  }
  if (box && from?.box && !sameBox(target, grid(from.box))) {
    throw new RangeError('Explicit box conflicts with planned target');
  }

  let targetDiff: number | undefined, contextDiff: number | undefined;
  const finish = (status: Verdict, reason: DecisionReason): ClickCheck => {
    const result = Object.freeze({
      planned, current, status, reason, box: target, sourceBox: project(raw, planned, planned.sourceSize),
      gapUs, threshold, reviewContext, maxGapUs,
      targetDiff, contextDiff,
    });
    checks.add(result);
    return result;
  };

  if (planned === current) return finish('review', 'same-observation');
  if (planned.width !== current.width || planned.height !== current.height ||
      planned.sourceSize.width !== current.sourceSize.width || planned.sourceSize.height !== current.sourceSize.height) {
    return finish('review', 'viewport');
  }
  if ([...planned.redactions, ...current.redactions].some(mask => intersects(mask, target))) {
    return finish('review', 'masked');
  }
  if (planned.sha256 === current.sha256) {
    targetDiff = contextDiff = 0;
  } else {
    const a = left.rgba ?? await framePixels(planned);
    const b = right.rgba ?? await framePixels(current);
    ({ targetDiff, contextDiff } = differences(a, b, planned.width,
      contextBox(target, planned.width, planned.height), target));
  }

  // Pixel equality cannot establish identity. A row can be replaced by an identical-looking row.
  if ((from?.state && from.state !== 'visible') || (to?.state && to.state !== 'visible')) {
    return finish('review', 'unavailable');
  }
  if ((from?.state && !to?.state) || (from?.box && !to?.box && from.testId)) {
    return finish('review', 'identity-unavailable');
  }
  for (const field of ['testId', 'key'] as const) {
    if (from?.[field] !== undefined && to?.[field] === undefined) {
      return finish('review', 'identity-unavailable');
    }
    if (from?.[field] !== undefined && from[field] !== to?.[field]) {
      return finish('changed', 'identity');
    }
  }
  if (to?.box && !sameBox(target, grid(to.box))) return finish('changed', 'moved');
  if (from?.scope && !to?.scope) return finish('review', 'identity-unavailable');
  if (from?.scope && from.scope !== to?.scope) return finish('review', 'document');
  if (targetDiff >= threshold) return finish('changed', 'pixels');
  if (maxGapUs !== undefined && gapUs > maxGapUs) return finish('review', 'too-old');
  if (reviewContext && contextDiff >= threshold) return finish('review', 'context');
  return finish('match', 'unchanged');
}
