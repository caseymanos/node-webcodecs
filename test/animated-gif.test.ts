import { ImageDecoder } from '../src/ImageDecoder';

// Four 16×16 images with a one-pixel highlight at (1 + 3 * index, 2).
// The last three pictures update a 4×1 subrectangle. Delays are not uniform.
const gif = Buffer.from(
  'R0lGODlhEAAQAIEAAExpcfj4+AgICAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFAwAAACwAAAAAEAAQAAACD5SPqZvBD6OctNqLs965AAAh+QQFDwAAACwBAAIABAABAAACApRTACH5BAUGAAAALAQAAgAEAAEAAAIClFMAIfkEBQkAAAAsBwACAAQAAQAAAgKUUwA7',
  'base64',
);
async function check(decoder: ImageDecoder, frameIndex: number) {
  const { image, complete } = await decoder.decode({ frameIndex });
  try {
    expect(complete).toBe(true);
    expect(image.timestamp).toBe([0, 30000, 180000, 240000][frameIndex]);
    expect(image.duration).toBe([30000, 150000, 60000, 90000][frameIndex]);
    const bytes = new Uint8Array(image.allocationSize());
    const [plane] = await image.copyTo(bytes);
    const row = plane.offset + 2 * plane.stride;
    expect(Array.from({length: 4}, (_, i) => bytes[row + (1 + 3 * i) * 4]))
      .toEqual([0, 1, 2, 3].map(i => i === frameIndex ? 248 : 8));
  } finally {
    image.close();
  }
}

test('indexed GIFs preserve accumulated pixels and timing across seeks and reset', async () => {
  const data = new Uint8Array(gif);
  const d = new ImageDecoder({ data, type: 'image/gif', preferAnimation: true });
  data.fill(0);
  try {
    for (const i of [0, 1, 2, 3, 3, 0, 2, 1]) await check(d, i);
    d.reset();
    await check(d, 3);
    for (const i of [-1, 4, 2 ** 32, 1.2, NaN]) {
      await expect(d.decode({frameIndex: i})).rejects.toBeInstanceOf(RangeError);
    }
    await check(d, 0);
  } finally {
    d.close();
  }
});

test('a truncated trailing GIF picture cannot repeat the poster', async () => {
  const d = new ImageDecoder({ data: gif.subarray(0, -5), type: 'image/gif' });
  try {
    await check(d, 0);
    await expect(d.decode({ frameIndex: 3 })).rejects.toMatchObject({ name: 'EncodingError' });
    await check(d, 1);
  } finally {
    d.close();
  }
});
