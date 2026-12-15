// A queue-limited burst, or scheduled 30 fps input with PACED=1. Run in a fresh process to isolate peak RSS.
// Feed identical generated YUV frames to both builds and score the bitstream.
'use strict';
const { resolve } = require('node:path');
const { execFileSync } = require('node:child_process');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const { VideoFrame, VideoEncoder } = require(
  resolve(process.env.CODECS_ROOT || resolve(__dirname, '..'), 'dist'),
);
const codec = process.env.CODEC || 'avc1.42E01F';
const format = process.env.FORMAT || 'I420';
const latencyMode = process.env.LATENCY || 'realtime';
const hardwareAcceleration = process.env.HW ? 'prefer-hardware' : 'prefer-software';
const useWorkerThread = !process.env.SYNC;
const paced = process.env.PACED === '1';
const slow = codec.startsWith('av01') || codec.startsWith('hvc');
const width = slow ? 640 : 1280,
  height = slow ? 360 : 720,
  count = slow ? 36 : 120,
  bitrate = slow ? 800000 : 2500000,
  depth = 6;
const src = 'testsrc2=size=' + width + 'x' + height + ':rate=30';
const run = (args, opts = {}) =>
  execFileSync('ffmpeg', ['-v', 'error', ...args], { maxBuffer: 64e6, ...opts });
const frameSize = width * height * (format === 'RGBA' ? 4 : 1.5);
const data = run([
  '-f',
  'lavfi',
  '-i',
  src,
  '-frames:v',
  '12',
  '-pix_fmt',
  format === 'RGBA' ? 'rgba' : 'yuv420p',
  '-f',
  'rawvideo',
  '-',
]);
const delay = monitorEventLoopDelay({ resolution: 1 });
const quantile = (a, q) => a.slice().sort((a, b) => a - b)[Math.ceil(a.length * q) - 1];
(async () => {
  const chunks = [],
    errors = [],
    submissions = [],
    times = [],
    arrivals = [],
    scheduled = [];
  const enc = new VideoEncoder({
    output: (c) => {
      const b = Buffer.alloc(c.byteLength);
      c.copyTo(b);
      chunks.push(b);
      const now = performance.now();
      const index = Math.round((c.timestamp * 30) / 1e6);
      arrivals.push(now - times[index]);
      if (paced) scheduled.push(now - (start + (index * 1000) / 30));
    },
    error: (e) => errors.push(e),
  });
  enc.configure({
    codec,
    width,
    height,
    bitrate,
    framerate: 30,
    latencyMode,
    hardwareAcceleration,
    useWorkerThread,
    ...(codec.startsWith('avc') ? { avc: { format: 'annexb' } } : {}),
  });
  delay.enable();
  await new Promise((r) => setTimeout(r, 4));
  const cpu = process.cpuUsage(),
    start = performance.now();
  for (let i = 0; i < count; i++) {
    if (paced) {
      // Deadlines follow the original capture clock even if a frame arrives late.
      const target = start + (i * 1000) / 30;
      while (performance.now() < target) {
        await new Promise((r) => setTimeout(r, Math.ceil(target - performance.now())));
      }
    }
    if (enc.encodeQueueSize >= depth)
      await new Promise((resolve) => {
        enc.ondequeue = () => {
          if (enc.encodeQueueSize < depth) {
            enc.ondequeue = null;
            resolve();
          }
        };
      });
    const t = performance.now();
    times.push(t);
    const p = (i % 12) * frameSize;
    const frame = new VideoFrame(data.subarray(p, p + frameSize), {
      codedWidth: width,
      codedHeight: height,
      format,
      timestamp: Math.round((i * 1e6) / 30),
    });
    enc.encode(frame, { keyFrame: i % 30 === 0 });
    frame.close();
    submissions.push(performance.now() - t);
  }
  await enc.flush();
  const ms = performance.now() - start;
  const cost = process.cpuUsage(cpu);
  const rss = process.resourceUsage().maxRSS / 1024;
  delay.disable();
  enc.close();
  assert.deepEqual(errors, []);
  assert.equal(chunks.length, count);
  const stream = Buffer.concat(chunks);
  const result = {
    codec,
    width,
    height,
    count,
    bitrate,
    latencyMode,
    hardwareAcceleration,
    useWorkerThread,
    format,
    ms,
    fps: (1000 * count) / ms,
    cpuMs: (cost.user + cost.system) / 1000,
    mb: rss,
    bytes: stream.length,
    submit95: quantile(submissions, 0.95),
    latency50: quantile(arrivals, 0.5),
    latency95: quantile(arrivals, 0.95),
    delay99: delay.percentile(99) / 1e6,
  };
  assert.ok(arrivals.every(Number.isFinite));
  if (paced) {
    result.scheduled95 = quantile(scheduled, 0.95);
    result.missed = scheduled.filter((value) => value > 1000 / 30).length;
  }
  let input = stream,
    demux = codec.startsWith('hvc') ? 'hevc' : 'h264';
  if (codec.startsWith('vp') || codec.startsWith('av01')) {
    // Wrap elementary VP8/9 packets in IVF for independent FFmpeg decoding.
    const header = Buffer.alloc(32);
    header.write('DKIF');
    header.writeUInt16LE(32, 6);
    header.write(codec === 'vp8' ? 'VP80' : codec.startsWith('av01') ? 'AV01' : 'VP90', 8);
    header.writeUInt16LE(width, 12);
    header.writeUInt16LE(height, 14);
    header.writeUInt32LE(30, 16);
    header.writeUInt32LE(1, 20);
    header.writeUInt32LE(count, 24);
    input = Buffer.concat([
      header,
      ...chunks.flatMap((data, i) => {
        const h = Buffer.alloc(12);
        h.writeUInt32LE(data.length);
        h.writeUInt32LE(i, 4);
        return [h, data];
      }),
    ]);
    demux = 'ivf';
  }
  if (codec.startsWith('avc') || codec.startsWith('vp') || slow) {
    // Score each frame against the same looped 12-frame testsrc2 sequence.
    const log = run(
      [
        '-f',
        demux,
        '-r',
        '30',
        '-i',
        'pipe:0',
        '-f',
        'lavfi',
        '-i',
        src + ',trim=end_frame=12,loop=loop=' + (count / 12 - 1) + ':size=12:start=0,setpts=N/(30*TB)',
        '-lavfi',
        '[0:v][1:v]psnr=stats_file=-:shortest=1',
        '-f',
        'null',
        '-',
      ],
      { input },
    ).toString();
    const vals = [...log.matchAll(/mse_avg:([0-9.]+)/g)].map((m) => Number(m[1]));
    assert.equal(vals.length, count);
    result.psnr = 10 * Math.log10((255 * 255 * count) / vals.reduce((a, b) => a + b, 0));
  }
  console.log(JSON.stringify(result));
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
