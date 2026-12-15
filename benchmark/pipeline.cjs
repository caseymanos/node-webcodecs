// Run on a release build. Set CODECS_ROOT to another already-built checkout for A/B tests.
'use strict';
const { performance } = require('node:perf_hooks');
const { resolve } = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const root = process.env.CODECS_ROOT || resolve(__dirname, '..');
const api = require(resolve(root, 'dist'));
const {
  VideoFrame,
  VideoEncoder,
  VideoDecoder,
  AudioData,
  AudioEncoder,
  AudioDecoder,
  EncodedVideoChunk,
  ImageDecoder,
} = api;
const filter = new RegExp(process.env.CASE || '.');
const stats = [];
const hash = (data) => createHash('sha256').update(data).digest('hex').slice(0, 16);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stamp = (i) => Math.round((i * 1e6) / 30);
function record(name, n) {
  const usage = process.cpuUsage();
  const start = performance.now();
  return (check = undefined) => {
    const ms = performance.now() - start;
    const { user, system } = process.cpuUsage(usage);
    const row = { name, n, ms, us: (ms * 1000) / n, cpuUs: (user + system) / n, check };
    stats.push(row);
    if (process.env.VERBOSE) console.error(name, row.us.toFixed(2), check);
    return row;
  };
}
async function bench(name, n, fn, check) {
  if (!filter.test(name)) return;
  for (let i = 0; i < Math.max(3, Math.floor(n / 10)); ++i) await fn();
  global.gc?.();
  const finish = record(name, n);
  for (let i = 0; i < n; ++i) await fn();
  finish(check?.());
}
function pattern(n) {
  const b = Buffer.allocUnsafe(n);
  for (let i = 0; i < n; i++) b[i] = (i * 11 + (i >> 8)) & 255;
  return b;
}
function frame(data, width, height, format, timestamp = 0) {
  return new VideoFrame(data, { format, codedWidth: width, codedHeight: height, timestamp });
}
async function frames() {
  for (const [w, h, n] of [
    [640, 360, 200],
    [1920, 1080, 48],
    [3840, 2160, 12],
  ]) {
    const rgba = pattern(w * h * 4),
      yuv = rgba.subarray(0, w * h * 1.5);
    const f = frame(rgba, w, h, 'RGBA'),
      y = frame(yuv, w, h, 'I420');
    const dest = Buffer.alloc(w * h * 4);
    await bench('createRGBA' + h, n, () => frame(rgba, w, h, 'RGBA').close());
    await bench('createI420' + h, n, () => frame(yuv, w, h, 'I420').close());
    await bench('clone' + h, 2000, () => f.clone().close());
    await bench(
      'copyRGBA' + h,
      n,
      () => f.copyTo(dest),
      () => hash(dest),
    );
    await bench(
      'cropRGBA' + h,
      n * 3,
      () => f.copyTo(dest, { rect: { x: 32, y: 64, width: 320, height: 180 } }),
      () => hash(dest.subarray(0, 320 * 180 * 4)),
    );
    await bench(
      'rgbaToI420' + h,
      n,
      () => f.copyTo(dest, { format: 'I420' }),
      () => hash(dest.subarray(0, yuv.length)),
    );
    await bench(
      'i420ToRGBA' + h,
      n,
      () => y.copyTo(dest, { format: 'RGBA' }),
      () => hash(dest),
    );
    await bench('resizeI420' + h, n, () => y._scale(320, 180).close());
    await bench('resizeRGBA' + h, n, () => f._scale(320, 180).close());
    await bench(
      'thumbnail' + h,
      n,
      async () => {
        const small = y._scale(160, 90);
        await small.copyTo(dest, { format: 'RGBA' });
        small.close();
      },
      () => hash(dest.subarray(0, 160 * 90 * 4)),
    );
    f.close();
    y.close();
  }
  const src = pattern(64 * 1024),
    out = Buffer.alloc(src.length);
  await bench(
    'packet64k',
    1600,
    () => {
      const c = new EncodedVideoChunk({ type: 'key', timestamp: 0, data: src });
      c.copyTo(out);
    },
    () => hash(out),
  );
  await bench('probeH264', 32, () =>
    VideoEncoder.isConfigSupported({
      codec: 'avc1.42E01E',
      width: 1280,
      height: 720,
      hardwareAcceleration: 'prefer-software',
    }),
  );
  if (filter.test('imagePNG')) {
    const data = execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=640x360',
      '-frames:v',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      '-',
    ]);
    await bench('imagePNG', 100, async () => {
      const dec = new ImageDecoder({ data, type: 'image/png' });
      try {
        const { image } = await dec.decode();
        assert.equal(image.codedWidth, 640);
        image.close();
      } finally {
        dec.close();
      }
    });
  }
}
async function audio() {
  const samples = new Float32Array(1920);
  for (let i = 0; i < samples.length; i++)
    samples[i] = Math.sin((Math.floor(i / 2) * Math.PI) / 60) * 0.25;
  const init = {
    sampleRate: 48000,
    numberOfChannels: 2,
    numberOfFrames: 960,
    timestamp: 0,
    format: 'f32',
    data: samples,
  };
  const a = new AudioData(init),
    out = Buffer.alloc(samples.byteLength);
  await bench('audioCreate', 5000, () => new AudioData(init).close());
  await bench('audioClone', 5000, () => a.clone().close());
  await bench(
    'audioCopy',
    10000,
    () => a.copyTo(out, { planeIndex: 0 }),
    () => hash(out),
  );
  a.close();
  for (const [name, codec, size] of [
    ['opus', 'opus', 960],
    ['aac', 'mp4a.40.2', 1024],
    ['mp3', 'mp3', 1152],
  ]) {
    if (!filter.test(name + 'Encode') && !filter.test(name + 'Decode')) continue;
    const pcm = new Float32Array(size * 2);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin((Math.floor(i / 2) * Math.PI) / 60) * 0.25;
    const packets = [],
      errors = [],
      n = 500;
    let config;
    const enc = new AudioEncoder({
      output(c, m) {
        packets.push(c);
        config ||= m?.decoderConfig;
      },
      error: (e) => errors.push(e),
    });
    enc.configure({ codec, sampleRate: 48000, numberOfChannels: 2, bitrate: 96000 });
    let end = record(name + 'Encode', n);
    for (let i = 0; i < n; i++) {
      const d = new AudioData({
        ...init,
        data: pcm,
        numberOfFrames: size,
        timestamp: Math.round((i * size * 1e6) / 48000),
      });
      enc.encode(d);
      d.close();
    }
    await enc.flush();
    end(packets.length);
    enc.close();
    assert.deepEqual(errors, []);
    assert.ok(packets.length >= n);
    let count = 0;
    const dec = new AudioDecoder({
      output(d) {
        count++;
        d.close();
      },
      error: (e) => errors.push(e),
    });
    dec.configure(config);
    end = record(name + 'Decode', packets.length);
    for (const p of packets) dec.decode(p);
    await dec.flush();
    end(count);
    dec.close();
    assert.deepEqual(errors, []);
    assert.ok(count >= n);
  }
}
// Deterministic moving pattern. Include allocation, submission and drain.
// Decoder timing uses the same pre-encoded H.264 reference across builds.
async function video() {
  for (const [name, codec, w, h, fmt, n] of [
    ['h264RGBA', 'avc1.42E01F', 1280, 720, 'RGBA', 90],
    ['h264I420', 'avc1.42E01F', 1280, 720, 'I420', 90],
    ['vp8RGBA', 'vp8', 640, 360, 'RGBA', 60],
    ['hwH264', 'avc1.42E028', 1920, 1080, 'RGBA', 60],
  ]) {
    if (!filter.test(name)) continue;
    const hardwareAcceleration = name === 'hwH264' ? 'prefer-hardware' : 'prefer-software';
    const data = Buffer.alloc(w * h * (fmt === 'RGBA' ? 4 : 1.5), 128);
    const errors = [],
      chunks = [];
    const enc = new VideoEncoder({ output: (c) => chunks.push(c), error: (e) => errors.push(e) });
    enc.configure({
      codec,
      width: w,
      height: h,
      hardwareAcceleration,
      framerate: 30,
      bitrate: 2e6,
      latencyMode: 'realtime',
      ...(codec === 'vp8' ? {} : { avc: { format: 'annexb' } }),
    });
    global.gc?.();
    const end = record(name, n);
    let maxSubmitMs = 0;
    for (let i = 0; i < n; i++) {
      const start = performance.now();
      data.fill(i * 7, i * 1024, i * 1024 + 8192);
      const f = frame(data, w, h, fmt, stamp(i));
      enc.encode(f, { keyFrame: i % 30 === 0 });
      f.close();
      maxSubmitMs = Math.max(maxSubmitMs, performance.now() - start);
      if (i % 8 === 7) await tick();
    }
    await enc.flush();
    const row = end(chunks.length);
    row.maxSubmitMs = maxSubmitMs;
    row.bytes = chunks.reduce((s, c) => s + c.byteLength, 0);
    enc.close();
    assert.deepEqual(errors, []);
    assert.equal(chunks.length, n);
  }
  if (!filter.test('decodeH264') && !filter.test('decodeRGB') && !filter.test('decodeThumb')) return;
  const w = 1280,
    h = 720,
    n = 120;
  const stream = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1280x720:rate=30',
      '-frames:v',
      String(n),
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-preset',
      'veryfast',
      '-bf',
      '0',
      '-g',
      '30',
      '-x264-params',
      'aud=1',
      '-f',
      'h264',
      '-',
    ],
    { maxBuffer: 12e6 },
  );
  const aud = Buffer.from([0, 0, 0, 1, 9]),
    offsets = [];
  for (let p = 0; (p = stream.indexOf(aud, p)) !== -1; p += 5) offsets.push(p);
  assert.equal(offsets.length, n);
  const chunks = offsets.map(
    (p, i) =>
      new EncodedVideoChunk({
        type: i % 30 ? 'delta' : 'key',
        timestamp: stamp(i),
        data: stream.subarray(p, offsets[i + 1] ?? stream.length),
      }),
  );
  for (const name of ['decodeH264', 'decodeRGB', 'decodeThumb']) {
    if (!filter.test(name)) continue;
    const dest = Buffer.alloc(w * h * 4),
      errors = [],
      times = [],
      copies = [];
    const decoder = new VideoDecoder({
      output(f) {
        times.push(f.timestamp);
        if (name !== 'decodeH264') {
          const s = name === 'decodeThumb' ? f._scale(160, 90) : f;
          copies.push(s.copyTo(dest, { format: 'RGBA' }));
          if (s !== f) s.close();
        }
        f.close();
      },
      error: (e) => errors.push(e),
    });
    decoder.configure({ codec: 'avc1.64001f', codedWidth: w, codedHeight: h });
    global.gc?.();
    const end = record(name, n);
    for (const c of chunks) decoder.decode(c);
    await decoder.flush();
    const atFlush = times.length;
    for (let i = 0; i < 100 && times.length < n; i++) await new Promise((r) => setTimeout(r, 1));
    await Promise.all(copies);
    const row = end(times.length);
    row.atFlush = atFlush;
    row.correctPts = times.filter((t, i) => stamp(i) === t).length;
    if (copies.length) row.lastHash = hash(dest);
    decoder.close();
    assert.deepEqual(errors, []);
    assert.equal(times.length, n);
  }
}
(async () => {
  for (const fn of [frames, audio, video]) {
    try {
      await fn();
    } catch (e) {
      console.error(e);
      stats.push({ name: fn.name, error: e.message });
      process.exitCode = 1;
    }
  }
  console.log(
    JSON.stringify({
      node: process.version,
      variant: api.getNativeVariant(),
      maxRssKiB: process.resourceUsage().maxRSS,
      stats,
    }),
  );
})();
