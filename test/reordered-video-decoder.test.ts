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

describe.each([
  ['h264', 'avc1.64001f'],
  ['hevc', 'hev1.1.6.L93.B0'],
] as const)('%s reordered video timing', (fixture, codec) => {
  it.each([false, true])('preserves decoded picture timing with useWorkerThread=%s', async (useWorkerThread) => {
    if (useWorkerThread) expect(typeof native.VideoDecoderAsync).toBe('function');
    const bytes = readFileSync(path.join(data, `${fixture}.bin`));
    const { sizes, displayOrder } = inventory[fixture];
    // Use signed, sometimes equal timestamps in decode order and give every packet
    // a distinct duration so the fixture also detects swaps between equal timestamps.
    const inputTiming = sizes.map((_, index): [number, number] => [
      (Math.floor(index / 2) - 5) * 1000,
      index + 101,
    ]);
    const expected = displayOrder.map(index => inputTiming[index]);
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
      let offset = 0;
      for (const [index, size] of sizes.entries()) {
        const [timestamp, duration] = inputTiming[index];
        decoder.decode(new EncodedVideoChunk({
          type: index === 0 ? 'key' : 'delta',
          timestamp,
          duration,
          data: bytes.subarray(offset, offset + size),
        }));
        offset += size;
      }
      expect(offset).toBe(bytes.length);
      // Demand an output from decode() before sending any flush request. Drain was
      // already using the frame metadata, so a drain-only test would miss the bug.
      await hasOutput;
      const beforeDrain = output.slice();
      expect(beforeDrain).toEqual(expected.slice(0, beforeDrain.length));

      await decoder.flush();
      expect(errors).toEqual([]);
      expect(beforeDrain.length).toBeLessThan(output.length);
      expect(output).toEqual(expected);
    } finally {
      decoder.close();
    }
  }, 15000);
});
