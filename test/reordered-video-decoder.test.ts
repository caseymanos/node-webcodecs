/** Native decoder regression for per-picture timing through reordering and drain. */
import { readFileSync } from 'fs';
import path from 'path';
import { EncodedVideoChunk } from '../src/EncodedVideoChunk';
import { VideoDecoder } from '../src/VideoDecoder';
import { native } from '../src/native';

type Inventory = Record<'h264' | 'hevc', { sizes: number[]; displayOrder: number[] }>;
type Timing = [timestamp: number, duration: number | null];

const data = path.join(__dirname, 'fixtures', 'reordered-video');
const inventory: Inventory = JSON.parse(readFileSync(path.join(data, 'inventory.json'), 'utf8'));

function decode(fixture: keyof Inventory, codec: string, useWorkerThread: boolean, runs = 1) {
  if (useWorkerThread) expect(typeof native.VideoDecoderAsync).toBe('function');
  const bytes = readFileSync(path.join(data, `${fixture}.bin`));
  const { sizes, displayOrder } = inventory[fixture];
  // Include negative and equal timestamps. Distinct durations distinguish
  // pictures with the same timestamp and catch metadata from the wrong packet.
  const timing = (index: number): [number, number] => [
    (Math.floor(index / 2) - 5) * 1000,
    index + 101,
  ];
  const expected = Array.from({ length: runs }, (_, run) =>
    displayOrder.map(index => timing(run * sizes.length + index)),
  ).flat();
  const output: Timing[] = [];
  const errors: Error[] = [];
  let firstFrame!: () => void;
  const hasOutput = new Promise<void>(resolve => { firstFrame = resolve; });
  const decoder = new VideoDecoder({
    output(frame) {
      output.push([frame.timestamp, frame.duration]);
      frame.close();
      firstFrame();
    },
    error(error) {
      errors.push(error);
    },
  });

  try {
    decoder.configure({ codec, useWorkerThread });
    for (let run = 0; run < runs; run++) {
      let offset = 0;
      for (const [index, size] of sizes.entries()) {
        const [timestamp, duration] = timing(run * sizes.length + index);
        decoder.decode(new EncodedVideoChunk({
          type: index === 0 ? 'key' : 'delta',
          timestamp,
          duration,
          data: bytes.subarray(offset, offset + size),
        }));
        offset += size;
      }
      expect(offset).toBe(bytes.length);
    }
    return { decoder, output, errors, expected, hasOutput };
  } catch (error) {
    decoder.close();
    throw error;
  }
}

describe.each([
  ['h264', 'avc1.64001f'],
  ['hevc', 'hev1.1.6.L93.B0'],
] as const)('%s reordered video timing', (fixture, codec) => {
  it('keeps picture metadata during normal output and drain in both decoders', async () => {
    const sync = decode(fixture, codec, false);
    const drainStart = sync.output.length;
    try {
      expect(drainStart).toBeGreaterThan(0);
      expect(drainStart).toBeLessThan(sync.expected.length);
      expect(sync.output).toEqual(sync.expected.slice(0, drainStart));
      await sync.decoder.flush();
      expect(sync.output).toEqual(sync.expected);
      expect(sync.errors).toEqual([]);
    } finally {
      sync.decoder.close();
    }

    const worker = decode(fixture, codec, true);
    try {
      // Require a normal output before requesting flush.
      await worker.hasOutput;
      expect(worker.output).toEqual(worker.expected.slice(0, worker.output.length));
      await worker.decoder.flush();
      // Use the synchronous decode/drain boundary to identify the delayed suffix,
      // independently of when the JS thread happens to observe worker callbacks.
      expect(worker.output.slice(drainStart)).toEqual(sync.output.slice(drainStart));
      expect(worker.output).toEqual(worker.expected);
      expect(worker.errors).toEqual([]);
    } finally {
      worker.decoder.close();
    }
  }, 15000);

  it('delivers all worker frames before each flush resolves with a busy queue', async () => {
    // More output events than one Node TSFN dispatch turn can consume. Multiple
    // pending flushes also exercise ownership of the individual completion handles.
    const { decoder, output, errors, expected } = decode(fixture, codec, true, 48);
    try {
      const first = decoder.flush().then(() => {
        expect(output).toEqual(expected);
      });
      const second = decoder.flush().then(() => {
        expect(output).toEqual(expected);
      });
      await Promise.all([first, second]);
      expect(errors).toEqual([]);
    } finally {
      decoder.close();
    }
  }, 15000);
});
