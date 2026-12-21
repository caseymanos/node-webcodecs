'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const {
  VideoFrame,
  VideoEncoder,
  VideoDecoder,
  AudioData,
  AudioEncoder,
  AudioDecoder,
  EncodedVideoChunk,
  ImageDecoder,
} = require('../../dist');
const config = {
  codec: 'avc1.42E01E',
  hardwareAcceleration: 'prefer-software',
  width: 320,
  height: 180,
  framerate: 30,
  bitrate: 500000,
  avc: { format: 'annexb' },
};
function feed(encoder, i) {
  const format = i % 2 ? 'RGBA' : 'I420';
  const frame = new VideoFrame(Buffer.alloc(320 * 180 * 4, i + 40), {
    codedWidth: 320,
    codedHeight: 180,
    format,
    timestamp: i * 33333,
  });
  encoder.encode(frame, { keyFrame: i % 10 === 0 });
  frame.close();
}
test('odd plane layouts, alpha, 10-bit and input snapshots', async () => {
  for (const [format, bytes] of Object.entries({
    I420: 27,
    I420A: 42,
    I420P10: 54,
    I422: 33,
    I444: 45,
    NV12: 27,
    RGBA: 60,
  })) {
    const data = Uint8Array.from({ length: bytes + 4 }, (_, i) => i);
    const init = { codedWidth: 5, codedHeight: 3, format, timestamp: 1 };
    assert.throws(() => new VideoFrame(data.subarray(0, bytes - 1), init));
    const f = new VideoFrame(data.subarray(2, 2 + bytes), init);
    const expected = data.slice(2, 2 + bytes);
    data.fill(0);
    assert.equal(f.allocationSize(), bytes, format);
    const copy = f.clone();
    f.close();
    await assert.rejects(copy.copyTo(data.subarray(0, bytes - 1)));
    const layout = await copy.copyTo(data.subarray(2, 2 + bytes));
    assert.deepEqual(data.subarray(2, 2 + bytes), expected, format);
    if (format === 'I420P10')
      assert.deepEqual(layout, [
        { offset: 0, stride: 10 },
        { offset: 30, stride: 6 },
        { offset: 42, stride: 6 },
      ]);
    assert.equal(data.at(-1), 0);
    copy.close();
  }
});
test('decoded 10-bit frames keep the 1.x I420 view and allow a lossless 10-bit copy', async () => {
  const w = 32, h = 16;
  const planes = new Uint16Array(w * h * 3 / 2);
  planes.fill(320, 0, w * h);
  planes.fill(512, w * h);
  const raw = new VideoFrame(planes, {
    format: 'I420P10', codedWidth: w, codedHeight: h, timestamp: 42,
  });
  const decoded = VideoFrame._adopt(raw._getNative().clone(), 42);
  try {
    assert.equal(raw.format, 'I420P10');
    assert.equal(decoded.format, 'I420');
    assert.equal(decoded.allocationSize(), planes.length);
    const out8 = new Uint8Array(planes.length);
    await decoded.copyTo(out8);
    assert.equal(out8[2], 80);
    assert.equal(out8[w * h], 128);
    const opt = { format: 'I420P10' };
    const out10 = new Uint8Array(decoded.allocationSize(opt));
    await decoded.copyTo(out10, opt);
    assert.deepEqual(out10, new Uint8Array(planes.buffer));
  } finally {
    decoded.close();
    raw.close();
  }
});
test('subview packet snapshots and writable destination bounds', () => {
  const b = Buffer.from([0, 1, 2, 3]);
  const chunk = new EncodedVideoChunk({ type: 'key', timestamp: 0, data: b.subarray(1, 3) });
  b.fill(9);
  chunk.copyTo(b.subarray(1, 3));
  assert.deepEqual([...b], [9, 1, 2, 9]);
});
test('cropping and cached scaling with changing input', async () => {
  for (const w of [32, 64, 32]) {
    const b = Buffer.alloc(w * 32 * 4);
    b.fill(255, w * 4 * 16);
    const f = new VideoFrame(b, { timestamp: 12, format: 'RGBA', codedWidth: w, codedHeight: 32 });
    const out = Buffer.alloc(36);
    await f.copyTo(out, { rect: { x: 1, y: 16, width: 3, height: 3 } });
    assert.ok(out.every((x) => x === 255));
    await assert.rejects(f.copyTo(out, { rect: { x: w, y: 0, width: 3, height: 3 } }));
    const crop = f._scale(8, 8, { left: 0, top: 16, width: 16, height: 16 });
    const selected = Buffer.alloc(256);
    await crop.copyTo(selected);
    crop.close();
    assert.ok(selected.every((x) => x === 255));
    const small = f._scale(16, 16);
    const rgba = Buffer.alloc(16 * 16 * 4);
    await small.copyTo(rgba);
    assert.equal(rgba[0], 0);
    assert.equal(rgba.at(-1), 255);
    f.close();
    small.close();
  }
});
test('audio views, offset ranges, independent clone lifetime and planar conversions', () => {
  const a = Int16Array.from([0, 32767, 8192, -16384, -32768, 0]);
  const d = new AudioData({
    format: 's16',
    numberOfFrames: 3,
    numberOfChannels: 2,
    sampleRate: 48000,
    timestamp: 0,
    data: a,
  });
  const copy = d.clone();
  d.close();
  a.fill(0);
  const dest = new Float32Array(2);
  copy.copyTo(dest, { format: 'f32-planar', planeIndex: 1, frameOffset: 1 });
  assert.deepEqual([...dest], [-0.5, 0]);
  copy.copyTo(dest, { format: 'f32-planar', planeIndex: 0, frameOffset: 1 });
  assert.deepEqual([...dest], [0.25, -1]);
  assert.throws(() => copy.copyTo(dest, { planeIndex: 0, frameOffset: 2, frameCount: 2 }));
  copy.close();
});
test('stereo planar S16 Opus input preserves the active channel', async () => {
  const errors = [],
    packets = [],
    samples = [];
  let dc;
  const config = { codec: 'opus', numberOfChannels: 2, sampleRate: 48000, bitrate: 128000 };
  const enc = new AudioEncoder({
    output: (p, m) => {
      packets.push(p);
      dc ||= m?.decoderConfig;
    },
    error: (e) => errors.push(e),
  });
  const data = new Int16Array(1920);
  for (let i = 0; i < 960; i++) data[960 + i] = 16000 * Math.sin((i * Math.PI) / 60);
  enc.configure(config);
  for (let i = 0; i < 5; i++) {
    const pcm = new AudioData({
      ...config,
      data,
      numberOfFrames: 960,
      format: 's16-planar',
      timestamp: i * 20000,
    });
    enc.encode(pcm);
    pcm.close();
  }
  await enc.flush();
  enc.close();
  const dec = new AudioDecoder({
    output: (d) => {
      const b = new Float32Array(2 * d.numberOfFrames);
      d.copyTo(b, { planeIndex: 0 });
      samples.push(...b);
      d.close();
    },
    error: (e) => errors.push(e),
  });
  dec.configure(dc);
  for (const p of packets) dec.decode(p);
  await dec.flush();
  dec.close();
  assert.deepEqual(errors, []);
  const energy = (ch) => samples.reduce((x, v, i) => x + (i % 2 === ch ? v * v : 0), 0);
  assert.ok(energy(1) > 20 && energy(1) > 10 * energy(0));
});
for (const useWorkerThread of [true, false]) {
  test(
    'ordered drains, mixed sources, accurate delayed PTS and reuse, async=' + useWorkerThread,
    async () => {
      const errors = [],
        chunks = [],
        times = [];
      const enc = new VideoEncoder({ output: (c) => chunks.push(c), error: (e) => errors.push(e) });
      enc.configure({ ...config, useWorkerThread });
      for (let i = 0; i < 40; i++) feed(enc, i);
      assert.ok(enc.encodeQueueSize > 0);
      await Promise.all([enc.flush(), enc.flush()]);
      assert.equal(chunks.length, 40);
      assert.equal(enc.encodeQueueSize, 0);
      for (let i = 40; i < 60; i++) feed(enc, i);
      await enc.flush();
      enc.close();
      assert.deepEqual(errors, []);
      assert.equal(chunks.length, 60);
      const dec = new VideoDecoder({
        output: (f) => {
          times.push(f.timestamp);
          f.close();
        },
        error: (e) => errors.push(e),
      });
      dec.configure({ codec: config.codec, useWorkerThread });
      for (const p of chunks) dec.decode(p);
      await Promise.all([dec.flush(), dec.flush()]);
      assert.equal(dec.decodeQueueSize, 0);
      assert.deepEqual(
        times,
        Array.from({ length: 60 }, (_, i) => i * 33333),
      );
      dec.close();
      assert.deepEqual(errors, []);
    },
  );
}
test('reset rejects queued barriers and prevents stale callbacks', async () => {
  const got = [];
  const enc = new VideoEncoder({ output: (c) => got.push(c.timestamp), error: (e) => got.push(e) });
  enc.configure(config);
  feed(enc, 0);
  const pending = enc.flush();
  enc.reset();
  await assert.rejects(pending, { name: 'AbortError' });
  enc.configure(config);
  feed(enc, 2);
  await enc.flush();
  enc.close();
  assert.deepEqual(got, [66666]);
});
test('decoded RGB24 PNG exposes a true RGBA view', async () => {
  // FFmpeg RGB24, 32x32 red.
  const data = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAKklEQVR4nO3NMQ0AAAgEMUjwr5gBE/zWE3DtrWwT/gMAAAAAAAAAAIC3DvdWAXo0rlssAAAAAElFTkSuQmCC',
    'base64',
  );
  const dec = new ImageDecoder({ type: 'image/png', data });
  const { image } = await dec.decode();
  dec.close();
  assert.equal(image.format, 'RGBA');
  assert.equal(image.allocationSize(), 4096);
  const pixels = Buffer.alloc(4096);
  await image.copyTo(pixels);
  assert.ok(pixels[0] >= 250 && pixels[1] < 5 && pixels[2] < 5 && pixels[3] === 255);
  image.close();
});
test('independent worker environments and shutdown with queued jobs', { timeout: 15000 }, async () => {
  const script = `
    const {parentPort,workerData}=require('node:worker_threads');
    const {VideoEncoder,VideoFrame}=require(workerData);
    const enc=new VideoEncoder({output:()=>{},error:e=>{throw e}});
    enc.configure(${JSON.stringify(config)});
    for(let i=0;i<16;i++){
      const f=new VideoFrame(Buffer.alloc(320*180*4),{codedWidth:320,codedHeight:180,format:'RGBA',timestamp:i*33333});
      f.clone().close();f._scale(160,90).close();enc.encode(f);f.close();
    }
    parentPort.postMessage('started');
    enc.flush().then(()=>enc.close());
  `;
  await Promise.all(
    Array.from(
      { length: 6 },
      (_, i) =>
        new Promise((resolve, reject) => {
          const worker = new Worker(script, { eval: true, workerData: require.resolve('../../dist') });
          worker.on('error', reject);
          worker.on('message', () => {
            if (i % 2) worker.terminate();
          });
          worker.on('exit', (code) => (code && !(i % 2) ? reject(Error('worker failed')) : resolve()));
        }),
    ),
  );
  const f = new VideoFrame(Buffer.alloc(64), {
    format: 'RGBA',
    codedWidth: 4,
    codedHeight: 4,
    timestamp: 0,
  });
  f.clone().close();
  f.close();
});
