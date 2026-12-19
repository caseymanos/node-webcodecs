export function checkTime(timestamp: number, previous: number) {
  if (!Number.isSafeInteger(timestamp) || timestamp < previous) {
    throw new RangeError('Expected nondecreasing integer timestamps in microseconds');
  }
}

/** One inference in progress, one replaceable waiting frame. */
export class LatestQueue<T extends { readonly timestamp: number }> {
  private pending?: T;
  private active?: Promise<void>;
  private last = -Infinity;
  private next = -Infinity;
  private readonly interval: number;
  private closed = false;
  private failure?: Error;
  private counts = { submitted: 0, sampledOut: 0, replaced: 0, processed: 0, discarded: 0, failed: 0 };

  constructor(
    private readonly consume: (frame: T) => void | Promise<void>,
    private readonly retain: (frame: T) => T,
    private readonly release: (frame: T) => void,
    { fps = 4 }: { fps?: number } = {},
  ) {
    if (typeof fps !== 'number' || !(fps > 0)) throw new RangeError('fps must be positive');
    this.interval = 1e6 / fps;
  }

  get stats() {
    return { ...this.counts, active: !!this.active, pending: !!this.pending };
  }

  /** Retains only accepted frames. The caller still owns the input frame. */
  submit(frame: T): boolean {
    if (this.failure) throw this.failure;
    if (this.closed) throw new Error('Queue closed');
    const t = frame.timestamp;
    checkTime(t, this.last);
    this.last = t;
    this.counts.submitted++;
    if (t < Math.round(this.next)) {
      this.counts.sampledOut++;
      return false;
    }
    const copy = this.retain(frame);
    this.next = t + this.interval;
    if (this.pending) {
      this.release(this.pending);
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
        this.release(frame);
        this.active = undefined;
        if (this.pending) this.start();
      }
    });
  }

  private discard() {
    if (this.pending) {
      this.release(this.pending);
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
