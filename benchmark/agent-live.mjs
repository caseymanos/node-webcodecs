// Run on the synthetic 24 fps request-number fixture, with a local image model.
// node benchmark/agent-live.mjs path/to/fixture-dir 18761 [trials]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { ALL_FORMATS, BufferSource, EncodedPacketSink, Input } from 'mediabunny';
import sharp from 'sharp';
import {
  VideoDecoder, VideoFrame, EncodedVideoChunk, AudioData, AudioEncoder, AudioDecoder,
} from 'node-webcodecs';
import { AudioWindow, createAgent } from 'node-webcodecs/agents';

const [dir, port, trials = '2'] = process.argv.slice(2);
if (!dir || !/^\d+$/.test(port)) throw Error('Supply fixture directory and local model port');
const sha = buffer => createHash('sha256').update(buffer).digest('hex');
const round = x => +x.toFixed(2);
const pct = (values, p) => round([...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1]);
const pages = JSON.parse(await readFile(join(dir, 'truth.json'))).pages;
const source = new Input({ source: new BufferSource(await readFile(join(dir, 'live.mp4'))), formats: ALL_FORMATS });
const track = await source.getPrimaryVideoTrack();
const config = await track.getDecoderConfig();
const packets = [];
for await (const p of new EncodedPacketSink(track).packets()) packets.push(p);
assert.equal(packets.length, 24 * pages.length);
assert.ok(pages.length > 0);
const audio = [];
let audioConfig;
const encoder = new AudioEncoder({
  error(e) { throw e; },
  output(c, m) { audio.push(c); audioConfig ??= m?.decoderConfig; },
});
encoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 96000 });
for (let j = 0; j < pages.length * 50; j++) {
  const data = new Float32Array(1920);
  if (j % 50 === 20) {
    for (let k = 0; k < 960; k++) data[2 * k] = data[2 * k + 1] = .8 * Math.sin(k * 2 * Math.PI * 980 / 48000);
  }
  const f = new AudioData({ format: 'f32', sampleRate: 48000, numberOfChannels: 2,
    numberOfFrames: 960, timestamp: j * 20000, data });
  encoder.encode(f);
  f.close();
}
await encoder.flush();
encoder.close();

async function predict(bytes) {
  const content = [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,' + bytes.toString('base64') } },
    { type: 'text', text: 'Read the five digit request number next to Request at the top of this screen. Answer only with the number.' },
  ];
  const response = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ model: 'local', messages: [{ role: 'user', content }],
      temperature: 0, max_tokens: 12, seed: 42, cache_prompt: false }),
  });
  if (!response.ok) throw Error('Local model HTTP ' + response.status);
  return (await response.json()).choices[0].message.content.trim();
}

const schedule = [
  ...packets.map((p, i) => ({ i, time: i * 1000 / 24 })),
  ...audio.map((a, j) => ({ j, time: j * 20 })),
].sort((a, b) => a.time - b.time);

// Independent FIFO with the original 8 Hz offer rate and a six-frame wait limit.
async function fifo(agent, stream, onFrame, onAudio) {
  const window = new AudioWindow();
  const pending = [];
  let active, submitted = 0, sampledOut = 0, processed = 0, discarded = 0, audioChunks = 0;
  async function work() {
    while (pending.length) {
      const video = pending.shift();
      try {
        const audio = window.read(video.timestamp - 250000, video.timestamp);
        await onFrame(await agent.observe(video), audio);
        processed++;
      } finally { video.close(); }
    }
    active = undefined;
  }
  for await (const media of stream) {
    if (media instanceof AudioData) {
      onAudio(window.push(media, true));
      media.close();
      audioChunks++;
      continue;
    }
    submitted++;
    if (Math.round(media.timestamp * 24 / 1e6) % 3 !== 0) {
      sampledOut++;
      media.close();
    } else if (pending.length === 6) {
      discarded++;
      media.close();
    } else {
      pending.push(media);
      active ??= work();
    }
  }
  await active;
  return { submitted, sampledOut, processed, discarded, audioChunks };
}

async function run(policy, trial) {
  const agent = createAgent({ maxWidth: 384 });
  const sourceTones = new Set(), continuous = new Set(), heard = new Set(), decisions = [], answerAge = [];
  let start, count = 0, maxPending = 0;
  const now = () => performance.now() - start;
  const stream = new Readable({ objectMode: true, read() {} });
  const push = f => {
    if (stream.destroyed) return f.close();
    stream.push(f);
    maxPending = Math.max(maxPending, stream.readableLength);
  };
  const error = e => stream.destroy(e);
  const video = new VideoDecoder({ error, output(f) {
    assert.ok(f instanceof VideoFrame);
    assert.equal(Math.round(f.timestamp * 24 / 1e6), count++);
    push(f);
  } });
  video.configure({ ...config, hardwareAcceleration: 'prefer-software', optimizeForLatency: true });
  const sound = new AudioDecoder({ error, output(f) {
    const data = new Float32Array(f.numberOfFrames * f.numberOfChannels);
    f.copyTo(data, { planeIndex: 0, format: 'f32' });
    if (data.some(v => Math.abs(v) > .2)) sourceTones.add(Math.floor(f.timestamp / 1e6));
    push(f);
  } });
  sound.configure(audioConfig);

  async function onFrame(frame, preceding) {
    const pts = frame.timestamp, due = pts / 1000;
    const page = Math.floor(pts / 1e6);
    const ready = now();
    for (const chunk of preceding) {
      const last = chunk.timestamp + (chunk.samples.length / chunk.channels - 1) * 1e6 / chunk.sampleRate;
      assert.ok(chunk.timestamp >= pts - 250000 - .001 && last < pts);
      if (chunk.samples.some(v => Math.abs(v) > .2)) heard.add(Math.floor(chunk.timestamp / 1e6));
    }
    const bytes = frame.image();
    const answer = await predict(bytes);
    const finished = now();
    const correct = (answer.match(/\b\d{5}\b/g) || []).join('') === pages[page].code;
    const current = correct && Math.floor(finished / 1000) === page;
    const id = 'inference-' + pts;
    await agent.remember({ planned: frame, id, modelInputSha256: sha(bytes),
      metadata: { answer, ageMs: round(finished - due), correctAtCapture: correct },
      outcome: current ? 'succeeded' : 'failed' });
    const row = { id, page, pts, ready: round(ready), finished: round(finished), answer, correct, current,
      age: round(finished - due), sha256: sha(bytes), audioSlices: preceding.length };
    decisions.push(row);
    answerAge.push(row.age);
  }

  function onAudio(chunk) {
    if (chunk.samples.some(v => Math.abs(v) > .2)) continuous.add(Math.floor(chunk.timestamp / 1e6));
  }
  const consumer = policy === 'fifo8' ? fifo(agent, stream, onFrame, onAudio)
    : agent.observe(stream, { fps: policy === 'latest8' ? 8 : 4, onFrame, onAudio });
  const produce = async () => {
    start = performance.now();
    for (const { i, j, time } of schedule) {
      const wait = time - now();
      if (wait > 0) await delay(Math.ceil(wait));
      if (i === undefined) sound.decode(audio[j]);
      else {
        const p = packets[i];
        video.decode(new EncodedVideoChunk({ timestamp: Math.round(p.timestamp * 1e6), type: p.type, data: p.data }));
      }
    }
    await Promise.all([video.flush(), sound.flush()]);
    stream.push(null);
  };
  let stats;
  try {
    [stats] = await Promise.all([consumer, produce()]);
  } finally {
    stream.destroy();
    if (video.state !== 'closed') video.close();
    if (sound.state !== 'closed') sound.close();
  }
  assert.equal(stats.submitted, packets.length);
  assert.equal(sourceTones.size, pages.length);
  assert.deepEqual(continuous, sourceTones);
  assert.equal(stats.processed, decisions.length);
  for (const d of decisions) {
    const replay = await agent.replay(d.id);
    assert.equal(sha(replay.planned.image()), d.sha256);
    assert.equal(replay.planned.timestamp, d.pts);
  }
  const { last, ...counts } = stats;
  return { policy, trial, counts, modelInputsVerified: decisions.length, maxPending, sourceTones: sourceTones.size,
    continuousTones: continuous.size, tonesInWindows: heard.size, ageP50Ms: pct(answerAge, .5), ageP95Ms: pct(answerAge, .95),
    correct: decisions.filter(x => x.correct).length, current: decisions.filter(x => x.current).length,
    hitsWithin500Ms: new Set(decisions.filter(x => x.current && x.finished - x.page * 1000 <= 500)
      .map(x => x.page)).size, decisions };
}

try {
  await predict(await sharp({ create: { width: 384, height: 216, channels: 3, background: '#505050' } }).png().toBuffer());
  const results = [];
  for (let i = 0; i < Number(trials); i++) {
    const order = ['fifo8', 'latest8', 'latest4'];
    for (const p of i % 2 ? order.reverse() : order) {
      const result = await run(p, i + 1);
      results.push(result);
      const { decisions, ...rest } = result;
      console.error(JSON.stringify(rest));
    }
  }
  console.log(JSON.stringify(results, null, 2));
} finally { source.dispose(); }
