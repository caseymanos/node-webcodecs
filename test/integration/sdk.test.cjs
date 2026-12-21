'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { mkdtemp, readFile, readdir, rm, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { promisify } = require('node:util');
const sharp = require('sharp');
const { AudioData, VideoFrame } = require('node-webcodecs');
const { createAgent, Agent } = require('node-webcodecs/agents');

const box = { x: 4, y: 12, width: 20, height: 10 };
const target = { box, testId: 'save', state: 'visible', key: 'row-a' };
const sha = b => createHash('sha256').update(b).digest('hex');
const window = (x, y, width, height) => ({ x, y, width, height });
const raw = { width: 160, height: 64, channels: 4 };
const image = async (rect = null, rgba = [0, 0, 0, 255], format = 'png') => {
  const pixels = Buffer.alloc(raw.width * raw.height * raw.channels, 255);
  if (rect) {
    for (let y = rect.y; y < rect.y + rect.height; y++) {
      const offset = (y * raw.width + rect.x) * 4;
      pixels.fill(Buffer.from(rgba), offset, offset + rect.width * 4);
    }
  }
  return sharp(pixels, { raw })[format]().toBuffer();
};
async function temp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'webcodecs-trace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function video(timestamp) {
  return new VideoFrame(Buffer.alloc(raw.width * raw.height * 4, 255), {
    format: 'RGBA', codedWidth: raw.width, codedHeight: raw.height, timestamp,
  });
}
function pcm(timestamp) {
  return new AudioData({ timestamp, sampleRate: 8000, numberOfChannels: 2, numberOfFrames: 4,
    format: 'f32-planar', data: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]) });
}
async function* stream(...items) { yield* items; }

test('the SDK is available in ESM and CommonJS alongside the existing queue and memory', async () => {
  const esm = await import('node-webcodecs/agents');
  assert.equal(esm.createAgent, createAgent);
  assert.ok(esm.createAgent() instanceof Agent);
  assert.equal(typeof esm.LatestFrameQueue, 'function');
  assert.equal(typeof esm.ScreenMemory, 'function');
  assert.equal(typeof (await import('node-webcodecs/agents/playwright')).playwrightScreen, 'function');
});

test('observe pins exact PNG and JPEG bytes, target and capture timestamp', async () => {
  for (const format of ['png', 'jpeg']) {
    const agent = createAgent();
    const bytes = await image(null, null, format);
    const expected = Buffer.from(bytes);
    const changeable = { ...target, box: { ...box } };
    const observing = agent.observe({ image: bytes, target: changeable, timestamp: 0 });
    bytes.fill(0);
    changeable.key = 'b';
    changeable.box.x = 0;
    const frame = await observing;
    frame.image().fill(1);
    assert.deepEqual(frame.image(), expected);
    assert.equal(frame.sha256, sha(expected));
    assert.equal(frame.mimeType, 'image/' + format);
    assert.equal(frame.timestamp, 0);
    assert.deepEqual(frame.target, target);
    assert.throws(() => { frame.target.box.x = 42; }, TypeError);
    assert.equal((await agent.actions()).length, 0);
    await agent.remember({ id: format, planned: frame });
    const loaded = await agent.replay(format);
    assert.deepEqual(loaded.planned.image(), expected);
    assert.equal(loaded.action.outcome, 'unknown');
    assert.equal(loaded.current, undefined);
  }
});

test('a single VideoFrame is borrowed and may be closed immediately', async () => {
  const agent = createAgent();
  const frame = video(125);
  const observing = agent.observe(frame);
  assert.equal(frame.codedWidth, 160);
  frame.close();
  const result = await observing;
  assert.equal(result.timestamp, 125);
  assert.equal(result.mimeType, 'image/png');
  assert.deepEqual(await sharp(result.image()).raw().toBuffer(), Buffer.alloc(160 * 64 * 4, 255));
  await assert.rejects(agent.observe(frame));
});

test('verify distinguishes target, neighboring, distant and alpha-only changes', async () => {
  const agent = createAgent();
  const planned = await agent.observe({ image: await image(), timestamp: 1, target: { box } });
  const compare = (image, extra) => agent.verifyBeforeClick({ planned, current: { image, timestamp: 2 }, ...extra });
  const same = await compare(await image());
  assert.equal(same.status, 'match');
  assert.equal(same.targetDiff, 0);
  assert.equal(same.gapUs, 1);
  assert.equal((await compare(await image(window(130, 24, 20, 20)))).status, 'match');
  const near = await image(window(26, 12, 12, 8));
  const review = await compare(near);
  assert.equal(review.status, 'review');
  assert.equal(review.reason, 'context');
  assert.equal(review.targetDiff, 0);
  assert.ok(review.contextDiff > .005);
  assert.equal((await compare(near, { reviewContext: false })).status, 'match');
  const one = await image(window(4, 12, 1, 1));
  const result = await compare(one);
  assert.equal(result.status, 'changed');
  assert.equal(result.reason, 'pixels');
  assert.equal(result.targetDiff, 1 / 200);
  assert.equal((await compare(one, { threshold: .01 })).status, 'match');
  assert.equal((await compare(await image(box, [255, 255, 255, 48]))).status, 'changed');
});

test('identical pixels still require matching identity, location, availability and freshness', async () => {
  const agent = createAgent();
  const png = await image();
  const planned = await agent.observe({ image: png, timestamp: 100, target });
  let calls = 0;
  const compare = (change, extra) => agent.verifyBeforeClick({ planned, current: async () => {
    calls++;
    return { image: png, timestamp: 110, target: { ...target, ...change } };
  }, ...extra });
  for (const [delta, expected, why] of [
    [{}, 'match', 'unchanged'], [{ key: 'b' }, 'changed', 'identity'],
    [{ testId: 'pay' }, 'changed', 'identity'], [{ key: undefined }, 'review', 'identity-unavailable'],
    [{ state: 'disabled' }, 'review', 'unavailable'], [{ state: 'missing' }, 'review', 'unavailable'],
    [{ box: { ...box, x: 5 } }, 'changed', 'moved'],
  ]) {
    const result = await compare(delta);
    assert.equal(result.targetDiff, 0);
    assert.equal(result.status, expected);
    assert.equal(result.reason, why);
  }
  assert.equal((await compare({}, { maxGapUs: 9 })).reason, 'too-old');
  assert.equal((await compare({}, { maxGapUs: 10 })).status, 'match');
  assert.equal(calls, 9);
  assert.equal((await agent.verifyBeforeClick({ planned, current: planned })).reason, 'same-observation');
  const other = await sharp(png).resize(320, 128).png().toBuffer();
  assert.equal((await agent.verifyBeforeClick({ planned, current: other })).reason, 'viewport');
  await assert.rejects(agent.verifyBeforeClick({ planned, current: { image: png, timestamp: 99 } }), /order/);
});

test('redactions round outward, black out the model input, persist and block verification', async t => {
  const directory = await temp(t);
  const rect = window(4.9, 12.1, 1.8, .2);
  const agent = createAgent({ directory, redact: [rect] });
  const png = await image();
  const planned = await agent.observe({ image: png, timestamp: 0, target });
  const current = await agent.observe({ image: png, timestamp: 1, target });
  assert.notEqual(planned.sha256, sha(png));
  assert.deepEqual(planned.redactions, [window(4, 12, 3, 1)]);
  const pixels = await sharp(planned.image()).raw().toBuffer();
  for (const x of [3, 4, 5, 6, 7]) {
    const i = (12 * raw.width + x) * 4;
    assert.deepEqual([...pixels.subarray(i, i + 4)], x >= 4 && x <= 6 ? [0, 0, 0, 255] : [255, 255, 255, 255]);
  }
  const check = await agent.verifyBeforeClick({ planned, current });
  assert.equal(check.reason, 'masked');
  const event = await agent.remember({ id: 'redactions', check, outcome: 'skipped' });
  assert.deepEqual(await readdir(join(directory, 'frames')), [planned.sha256]);
  const replay = await createAgent({ directory }).replay(event);
  assert.deepEqual(replay.current.image(), planned.image());
  assert.deepEqual(replay.planned.redactions, planned.redactions);
  assert.ok(!replay.toHTML().includes(png.toString('base64')));
  const unmasked = await createAgent().observe(png);
  await assert.rejects(agent.remember({ id: 'bad', check, after: unmasked }), /redaction/);
  await assert.rejects(agent.verifyBeforeClick({ planned, current: unmasked }), /redaction/);
  await assert.rejects(agent.observe({ image: png, redact: [window(-1, 0, 1, 1)] }), /outside/);
});

test('invalid boxes, metadata, options and fabricated observations fail explicitly', async () => {
  const agent = createAgent();
  const png = await image();
  const planned = await agent.observe(png);
  for (const bad of [{ width: 0 }, { x: -1 }, { y: NaN }, { height: 10000 }]) {
    await assert.rejects(agent.verifyBeforeClick({ planned, current: png, box: { ...box, ...bad } }), RangeError);
  }
  await assert.rejects(agent.verifyBeforeClick({ planned, current: png }), /box/);
  for (const extra of [{ threshold: 0 }, { threshold: 1.5 }, { maxGapUs: -1 }, { reviewContext: 'yes' }]) {
    await assert.rejects(agent.verifyBeforeClick({ planned, current: png, box, ...extra }));
  }
  await assert.rejects(agent.observe({ image: png, timestamp: 1.5 }), /microseconds/);
  await assert.rejects(agent.observe(Buffer.from('not an image')), /PNG/);
  await assert.rejects(agent.remember({ id: 'x', planned: { ...planned } }), /observation/);
  await assert.rejects(agent.remember({ id: 'x', check: { planned } }), /verifyBeforeClick/);
  await assert.rejects(agent.remember({ id: '', planned }), /nonempty/);
  await assert.rejects(agent.remember({ id: 'x', planned, outcome: 'success' }), /outcome/);
  await assert.rejects(agent.remember({ id: 'x', planned, after: await agent.observe({ image: png, timestamp: 0 }) }), /precedes/);
  assert.throws(() => createAgent({ maxActions: -1 }), RangeError);
});

test('memory bounds, duplicate IDs and exact replay survive history eviction', async () => {
  const png = await image();
  const agent = createAgent({ maxBytes: png.length * 2, maxActions: 2 });
  const a = await agent.observe({ image: png, timestamp: 2 });
  const b = await agent.observe({ image: png, timestamp: 1 });
  const first = await agent.remember({ id: 'first', planned: a, after: a });
  await assert.rejects(agent.remember({ id: 'first', planned: b }), /Duplicate/);
  await agent.remember({ id: 'second', planned: b });
  assert.deepEqual((await agent.actions()).map(a => a.id), ['second', 'first']);
  const replay = await agent.replay(first);
  await agent.remember({ id: 'third', planned: b });
  await assert.rejects(agent.replay('first'), /evicted/);
  assert.deepEqual(replay.planned.image(), png);
  await assert.rejects(createAgent({ maxBytes: 1 }).remember({ id: 'big', planned: a }), /maxBytes/);
  const tight = createAgent({ maxBytes: png.length });
  await tight.remember({ id: 'one', planned: b, after: b });
  await tight.remember({ id: 'two', planned: a });
  assert.deepEqual((await tight.actions()).map(a => a.id), ['two']);
});

test('multiple writers publish exactly one complete action and share blobs across restarts', async t => {
  const directory = await temp(t);
  const a = createAgent({ directory }), b = createAgent({ directory });
  assert.deepEqual(await a.actions(), []);
  const id = '../../not-a-path';
  const png = await image();
  const planned = await a.observe({ image: png, timestamp: 1, target });
  const after = await a.observe({ image: await image(box), timestamp: 2 });
  const input = { id, planned, after, label: '</pre><script>alert(1)</script>' };
  const writes = await Promise.allSettled([a.remember(input), b.remember(input)]);
  assert.equal(writes.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(writes.find(r => r.status === 'rejected').reason.message, /Duplicate/);
  await Promise.all(Array.from({ length: 6 }, (_, i) => a.remember({ ...input, id: String(i) })));
  const archive = createAgent({ directory });
  assert.equal((await archive.actions()).length, 7);
  assert.equal((await readdir(join(directory, 'frames'))).length, 2);
  assert.equal((await readdir(join(directory, 'actions'))).length, 7);
  const replay = await archive.replay(id);
  assert.equal(replay.action.id, id);
  assert.equal(replay.action.planned.target.key, target.key);
  assert.ok(Object.isFrozen(replay.action.planned.target));
  assert.deepEqual(replay.after.image(), after.image());
  const html = replay.toHTML();
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('data:image/png;base64,' + png.toString('base64')));
  if (process.platform !== 'win32') {
    assert.equal((await stat(join(directory, 'frames', planned.sha256))).mode & 0o077, 0);
    assert.equal((await stat(join(directory, 'actions', sha(id) + '.json'))).mode & 0o077, 0);
  }
});

test('replay detects corrupted image and action files and rejects mismatched IDs', async t => {
  const directory = await temp(t);
  const agent = createAgent({ directory });
  const planned = await agent.observe(await image());
  await agent.remember({ id: 'a', planned });
  const file = join(directory, 'actions', sha('a') + '.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  const blob = join(directory, 'frames', planned.sha256);
  const broken = planned.image();
  broken[broken.length - 1] ^= 1;
  await writeFile(blob, broken);
  await assert.rejects(agent.replay('a'), /checksum/);
  await assert.rejects(agent.remember({ id: 'b', planned }), /checksum/);
  await writeFile(blob, planned.image());
  await writeFile(join(directory, 'actions', sha('b') + '.json'), JSON.stringify(record));
  await assert.rejects(agent.replay('b'), /checksum/);
  record.action.outcome = 'failed';
  await writeFile(file, JSON.stringify(record));
  await assert.rejects(agent.replay('a'), /checksum/);
  await assert.rejects(agent.actions(), /checksum/);
});

test('generated offline tests reproduce the guard, including a counterfactual failure', async () => {
  const agent = createAgent();
  const planned = await agent.observe({ image: await image(), target });
  const check = await agent.verifyBeforeClick({ planned, current: { image: await image(), target: { ...target, key: 'other' } } });
  const action = await agent.remember({ id: 'stable-label', label: 'try "quotes"\n$\\ and /',
    check, outcome: 'skipped', regression: { kind: 'guard', expected: 'changed' } });
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const exec = (file, args) => promisify(execFile)(file, args, { env });
  const source = await agent.generateRegressionTest(action);
  assert.equal(source.split(planned.image().toString('base64')).length, 2);
  assert.equal((await agent.generateRegressionTest(action.id)), source);
  assert.match((await exec(process.execPath, ['-e', source])).stdout, /pass 1/);
  const bad = await agent.generateRegressionTest(action, { kind: 'guard', expected: 'match' });
  await assert.rejects(exec(process.execPath, ['-e', bad]), e => /fail 1/.test(e.stdout));
  const reused = await agent.remember({ id: 'reused', check: await agent.verifyBeforeClick({ planned, current: planned }) });
  const same = await agent.generateRegressionTest(reused, { kind: 'guard', expected: 'review' });
  assert.match((await exec(process.execPath, ['-e', same])).stdout, /pass 1/);
});

test('regression generation requires an independent oracle and emits only declared steps', async () => {
  const agent = createAgent();
  const planned = await agent.observe({ image: await image(), target });
  const action = await agent.remember({ id: 'failure', planned, outcome: 'failed' });
  await assert.rejects(agent.generateRegressionTest(action), /independent/);
  await assert.rejects(agent.generateRegressionTest(action, { kind: 'guard', expected: 'changed' }), /click check/);
  const desired = { kind: 'playwright', path: '/fixture', setup: ['edit'],
    expect: { testId: 'status', text: 'a"b\nc' } };
  const source = await agent.generateRegressionTest(action, desired);
  assert.ok(source.includes(JSON.stringify(desired.expect.text)));
  assert.ok(source.includes('["edit","save"]'));
  assert.ok(!source.includes(planned.image().toString('base64')));
  for (const path of ['https://example.com', '//outside', '/\\host', '/\n/host']) {
    await assert.rejects(agent.generateRegressionTest(action, { ...desired, path }), /relative/);
  }
  await assert.rejects(agent.generateRegressionTest(action, { ...desired, expect: {} }), /expected text/);
});

test('all mode takes ownership, applies backpressure and aligns stereo PCM to the preceding window', async () => {
  const agent = createAgent();
  const media = [pcm(0), video(375), pcm(500), video(750)];
  let n = 0;
  const frames = [];
  const result = await agent.observe(stream(...media), { mode: 'all', audioWindowUs: 250,
    async onFrame(frame, audio) {
      assert.equal(n++, 0);
      await Promise.resolve();
      frames.push([frame.timestamp, audio.map(s => [s.timestamp, s.channels, ...s.samples])]);
      await agent.remember({ id: String(frame.timestamp), planned: frame });
      n--;
    },
  });
  assert.deepEqual(frames, [[375, [[125, 2, 2, 6, 3, 7]]], [750, [[500, 2, 1, 5, 2, 6]]]]);
  assert.equal(result.last.timestamp, 750);
  assert.equal(result.processed, 2);
  assert.equal(result.submitted, 2);
  assert.equal(result.audioChunks, 2);
  assert.ok(media.every(item => item.format === null));
  assert.equal((await agent.actions()).length, 2);
});

test('latest mode replaces waiting work, samples by media time and drains the last frame', async () => {
  const seen = [];
  const frames = Array.from({ length: 25 }, (_, i) => video(Math.round(i * 1e6 / 24)));
  let resume;
  const blocked = new Promise(resolve => { resume = resolve; });
  async function* source() { yield* frames; resume(); }
  const result = await createAgent().observe(source(), {
    fps: 4, onFrame: async f => { seen.push(f.timestamp); await blocked; },
  });
  assert.deepEqual(seen, [0, 1000000]);
  assert.equal(result.last.timestamp, 1000000);
  assert.equal(result.submitted, 25);
  assert.equal(result.processed, 2);
  assert.equal(result.sampledOut, 20);
  assert.equal(result.replaced, 3);
  assert.ok(frames.every(f => f.format === null));
});

test('abort and failures release stream ownership, preserve the error and call iterator.return', async () => {
  for (const mode of ['all', 'latest']) {
    const agent = createAgent();
    const controller = new AbortController();
    const frame = video(0);
    let finalized = false;
    async function* source() {
      try { yield frame; } finally { finalized = true; }
    }
    await assert.rejects(agent.observe(source(), { mode, signal: controller.signal,
      onFrame: () => { controller.abort(new Error('stop sampling')); },
    }), /stop sampling/);
    assert.ok(finalized);
    assert.equal(frame.format, null);
    const second = video(0);
    await assert.rejects(agent.observe(stream(second), { mode, onFrame() { throw new Error('model failed'); } }), /model failed/);
    assert.equal(second.format, null);
    await assert.rejects(agent.observe(stream('not media'), { mode }), /VideoFrame/);
  }
});

test('stream timestamps cannot go backwards even in all mode', async () => {
  const frames = [video(2), video(1)];
  await assert.rejects(createAgent().observe(stream(...frames), { mode: 'all' }), /nondecreasing/);
  assert.ok(frames.every(f => f.format === null));
});

test('an idle producer does not hide cancellation or a failed consumer, even if next is outstanding', { timeout: 5000 }, async () => {
  for (const failure of [false, true]) {
    const controller = new AbortController();
    let finishRead, returned = false;
    const source = {
      [Symbol.asyncIterator]() {
        let first = true;
        return {
          async next() {
            if (first) { first = false; return { value: video(1), done: false }; }
            return new Promise(resolve => { finishRead = resolve; });
          },
          async return() { returned = true; return { done: true }; },
        };
      },
    };
    const reading = createAgent().observe(source, { signal: controller.signal, onFrame() {
      if (failure) throw new Error('consumer failed');
      controller.abort(new Error('aborted'));
    } });
    await assert.rejects(reading, failure ? /consumer failed/ : /aborted/);
    assert.ok(returned);
    const late = video(2);
    finishRead({ value: late, done: false });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(late.format, null);
  }
});

test('resizing tracks the source coordinates and keeps the original model input through replay', async t => {
  const directory = await temp(t);
  const agent = createAgent({ maxWidth: 80, directory });
  const png = await image();
  const planned = await agent.observe({ image: png, target });
  assert.deepEqual(planned.sourceSize, { width: 160, height: 64 });
  assert.equal(planned.width, 80);
  assert.equal(planned.height, 32);
  assert.deepEqual(planned.target.box, window(2, 6, 10, 5));
  const check = await agent.verifyBeforeClick({ planned, current: { image: await image(box), target } });
  assert.equal(check.reason, 'pixels');
  assert.deepEqual(check.sourceBox, box);
  const action = await agent.remember({ id: 'resized', check });
  const archive = createAgent({ directory });
  const { planned: p, current } = await archive.replay(action);
  assert.deepEqual(p.image(), planned.image());
  const again = await archive.verifyBeforeClick({ planned: p, current });
  assert.equal(again.targetDiff, check.targetDiff);
  assert.equal(again.contextDiff, check.contextDiff);
  assert.deepEqual(again.sourceBox, box);
  const external = await archive.observe({ image: p.image(), sourceSize: p.sourceSize });
  const mapped = await archive.verifyBeforeClick({ planned: external, current: await archive.observe({
    image: p.image(), sourceSize: p.sourceSize,
  }), box: p.target.box });
  assert.deepEqual(mapped.sourceBox, box);
  const differentViewport = await archive.observe(p.image());
  assert.equal((await archive.verifyBeforeClick({ planned: p, current: differentViewport })).reason, 'viewport');
  await assert.rejects(agent.observe({ image: png, sourceSize: { width: 10, height: 11 } }), /proportional/);
  assert.throws(() => createAgent({ maxWidth: -1 }), /maxWidth/);
});

test('resampling cannot leak colors from a masked source and replay enforces required masks', async t => {
  const directory = await temp(t);
  const agent = createAgent({ maxWidth: 73, redact: [box], directory });
  const planned = await agent.observe({ image: await image(box, [255, 0, 0, 255]), target });
  const current = await agent.observe({ image: await image(box, [0, 0, 255, 255]), target });
  assert.equal(planned.sha256, current.sha256);
  const check = await agent.verifyBeforeClick({ planned, current });
  assert.equal(check.reason, 'masked');
  await agent.remember({ id: 'masked', check });
  assert.equal((await agent.replay('masked')).planned.sha256, planned.sha256);
  const unsafe = createAgent({ directory });
  await unsafe.remember({ id: 'raw', planned: await unsafe.observe(await image()) });
  await assert.rejects(agent.replay('raw'), /redactions/);
});

test('stream resizing and a pre-resized PNG both map back to the source', async () => {
  const agent = createAgent({ maxWidth: 80 });
  const frame = video(123);
  const { last } = await agent.observe(stream(frame));
  assert.equal(last.width, 80);
  assert.equal(last.height, 32);
  assert.equal(last.timestamp, 123);
  assert.equal(frame.format, null);
  const request = { planned: last, current: { image: last.image(), sourceSize: last.sourceSize }, box: window(2, 6, 10, 5) };
  assert.deepEqual((await agent.verifyBeforeClick(request)).sourceBox, box);
});

test('audio continues while a vision decision is blocked, and callback samples are isolated', async () => {
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const observed = [], heard = [];
  const chunks = Array.from({ length: 20 }, (_, i) => pcm(i * 500));
  async function* source() {
    yield video(0);
    for (const chunk of chunks) {
      const next = chunk.timestamp + 500;
      yield chunk;
      yield video(next);
    }
    resume();
  }
  const stats = await createAgent().observe(source(), { fps: Infinity, audioWindowUs: 500,
    onAudio(slice) {
      heard.push(slice.timestamp);
      slice.samples.fill(0);
    },
    async onFrame(frame, audio) {
      await gate;
      observed.push([frame.timestamp, audio.flatMap(c => Array.from(c.samples))]);
    },
  });
  assert.equal(stats.audioChunks, 20);
  assert.equal(stats.replaced, 19);
  assert.deepEqual(heard, Array.from({ length: 20 }, (_, i) => i * 500));
  assert.deepEqual(observed, [[0, []], [10000, [1, 5, 2, 6, 3, 7, 4, 8]]]);
  assert.ok(chunks.every(f => f.format === null));
  const chunk = pcm(0);
  await assert.rejects(createAgent().observe(stream(chunk), {
    onAudio: async () => { throw Error('transcriber failed'); },
  }), /transcriber failed/);
  assert.equal(chunk.format, null);
});

test('custom metadata is copied, bounded and escaped in the review and action pages', async t => {
  const { review } = require('../../examples/agent-sdk/review.cjs');
  const directory = await temp(t);
  const agent = createAgent({ directory });
  const planned = await agent.observe({ image: await image(), target });
  const fields = { execution: false, n: 42, text: '<script>alert(1)</script>', other: null };
  const check = await agent.verifyBeforeClick({ planned, current: planned });
  const action = await agent.remember({ id: '<script>1</script>', check, metadata: fields, outcome: 'skipped',
    regression: { kind: 'guard', expected: 'review' } });
  fields.n = 1;
  assert.equal(action.metadata.n, 42);
  const replay = await agent.replay(action);
  assert.equal(replay.current, replay.planned);
  assert.ok(Object.isFrozen(replay.action.metadata));
  assert.equal((await agent.verifyBeforeClick(replay)).reason, 'same-observation');
  for (const metadata of [{ a: {} }, { a: NaN }, { a: 'x'.repeat(1025) }, [], null]) {
    await assert.rejects(agent.remember({ id: 'invalid', planned, metadata }), /metadata/);
  }
  await agent.remember({ id: '../duplicate', planned });
  const output = join(directory, 'review');
  const index = await readFile(await review(directory, output), 'utf8');
  assert.match(index, /1 repeated input\b/);
  assert.doesNotMatch(index, /<script>/);
  assert.deepEqual((await readdir(output)).sort(), ['001.html', '002.html', 'index.html']);
  assert.doesNotMatch(replay.toHTML(), /<script>/);
  assert.match(replay.toHTML(), /&lt;script&gt;alert/);
  await assert.rejects(review(directory, output), /EEXIST/);
  const withTests = join(directory, 'tests');
  await review(directory, withTests, { tests: true });
  assert.match((await readdir(withTests)).join(','), /\.test\.cjs/);
});

test('a change from red to equally bright green is visible to the click guard', async () => {
  const agent = createAgent();
  const planned = await agent.observe(await image(box, [255, 0, 0, 255]));
  const current = await agent.observe(await image(box, [0, 130, 0, 255]));
  const result = await agent.verifyBeforeClick({ planned, current, box });
  assert.equal(result.reason, 'pixels');
  assert.equal(result.targetDiff, 1);
  assert.equal(result.contextDiff, 200 / (88 * 38));
});

test('each complete JPEG or PNG from a live producer preserves its original byte identity', async () => {
  const agent = createAgent();
  const jpeg = await image(null, null, 'jpeg'), png = await image();
  const bytes = Buffer.from(jpeg), record = { ...target, box: { ...box } };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  async function* reuseBuffer() {
    yield { image: png, timestamp: 1 };
    yield { image: png, timestamp: 2 };
    yield { image: bytes, timestamp: 3, target: record };
    bytes.fill(0);
    record.key = 'wrong';
    record.box.width = 1;
    release();
  }
  const seen = [];
  const result = await agent.observe(reuseBuffer(), { fps: Infinity, onFrame: async frame => {
    seen.push(frame.sha256);
    await gate;
  } });
  assert.equal(result.replaced, 1);
  assert.deepEqual(seen, [sha(png), sha(jpeg)]);
  assert.deepEqual(result.last.image(), jpeg);
  assert.deepEqual(result.last.target, target);
  assert.equal(result.last.timestamp, 3);
  const all = await agent.observe(stream(jpeg, png), { mode: 'all' });
  assert.equal(all.processed, 2);
  assert.equal(all.last.sha256, sha(png));
});

test('timestamped video capture envelopes transfer ownership and keep their application identity', async () => {
  for (const mode of ['all', 'latest']) {
    const f = video(1000);
    const result = await createAgent().observe(stream({ image: f, timestamp: 2000, target }), { mode });
    assert.equal(result.last.timestamp, 2000);
    assert.deepEqual(result.last.target, target);
    assert.equal(f.format, null);
    const bad = video(2);
    await assert.rejects(createAgent().observe(stream({ image: bad, timestamp: .5 }), { mode }), /microseconds/);
    assert.equal(bad.format, null);
  }
});

test('equal compressed bytes reuse pixels without borrowing identity, viewport, masks or time', async () => {
  const agent = createAgent();
  for (const format of ['png', 'jpeg']) {
    const input = await image(null, null, format);
    const planned = await agent.observe({ image: input, timestamp: 5, target });
    const compare = data => agent.verifyBeforeClick({ planned, current: { image: input, timestamp: 10, target, ...data } });
    const same = await compare({});
    assert.notEqual(same.current, planned);
    assert.equal(same.current.timestamp, 10);
    assert.equal(same.gapUs, 5);
    assert.equal(same.current.mimeType, planned.mimeType);
    assert.equal((await compare({ target: undefined })).reason, 'identity-unavailable');
    assert.equal((await compare({ target: { ...target, key: 'next' } })).reason, 'identity');
    assert.equal((await compare({ sourceSize: { width: 320, height: 128 } })).reason, 'viewport');
    assert.equal((await compare({ redact: [box] })).reason, 'masked');
    const differentMask = await compare({ redact: [window(130, 0, 4, 4)] });
    assert.notEqual(differentMask.current.sha256, planned.sha256);
    await assert.rejects(compare({ timestamp: 4 }), /order/);
    const snapshot = same.current.image();
    input.fill(1);
    assert.deepEqual(same.current.image(), snapshot);
    assert.deepEqual(planned.image(), snapshot);
  }
});

test('a model-input claim must match the exact submitted bytes', async () => {
  const agent = createAgent();
  const planned = await agent.observe(await image());
  const other = await image(box);
  await assert.rejects(agent.remember({ id: 'mismatch', planned, modelInputSha256: sha(other) }), /checksum/);
  assert.equal((await agent.actions()).length, 0);
  const action = await agent.remember({ id: 'valid', planned, modelInputSha256: sha(planned.image()) });
  assert.match((await agent.replay(action)).toHTML(), />Model input</);
  const ordinary = await agent.remember({ id: 'unconfirmed', planned });
  assert.match((await agent.replay(ordinary)).toHTML(), />Planning image</);
});

test('video markers resolve to exact timestamps, and a repeated source frame requires review', async t => {
  const directory = await temp(t);
  const out = join(directory, 'result');
  const exec = promisify(execFile);
  const importer = join(__dirname, '../../examples/agent-sdk/from-recording.mjs');
  const movie = join(__dirname, '../fixtures/reorder.mp4');
  const markers = join(__dirname, '../../examples/agent-sdk/markers.json');
  await exec(process.execPath, [importer, movie, markers, out]);
  const agent = createAgent({ directory: join(out, 'trace') });
  const changed = await agent.replay('frame-change');
  assert.deepEqual([changed.planned.timestamp, changed.current.timestamp, changed.after.timestamp],
    [100000, 300000, 600000]);
  assert.equal(changed.action.modelInputSha256, undefined);
  assert.match(changed.toHTML(), /Video reconstruction/);
  assert.equal((await agent.replay('same-frame')).action.decision.reason, 'same-observation');
  assert.ok((await readdir(join(out, 'review'))).includes('002.test.cjs'));
  const bad = join(directory, 'bad.json');
  await writeFile(bad, JSON.stringify({ actions: [{ id: 'late', planned: 1 }] }));
  await assert.rejects(exec(process.execPath, [importer, movie, bad, join(directory, 'other')]), /timeline/);
});

test('a local JSONL log becomes an offline run with verified bytes, repeated inputs and runnable tests', async t => {
  const directory = await temp(t);
  const log = join(directory, 'captures.jsonl'), out = join(directory, 'run');
  const png = await image(), jpeg = await image(box, [25, 32, 41, 255], 'jpeg');
  await writeFile(join(directory, 'plan.png'), png);
  await writeFile(join(directory, 'result.jpg'), jpeg);
  const planned = { file: 'plan.png', timestamp: 10, target };
  const current = { ...planned, timestamp: 20, target: { ...target, key: 'row-b' } };
  const after = { file: 'result.jpg', timestamp: 30 };
  const rows = [
    { id: 'attempt', planned, current, outcome: 'skipped', modelInputSha256: sha(png),
      regression: { kind: 'guard', expected: 'changed' } },
    { id: 'repeat', planned: { ...planned, timestamp: 24 }, current: 'planned', metadata: { step: 2 } },
    { id: 'effect', planned: { ...planned, timestamp: 25 }, after, outcome: 'failed' },
  ];
  await writeFile(log, rows.map(row => JSON.stringify(row)).join('\r\n\r\n'));
  const cli = join(__dirname, '../../examples/agent-sdk/review.cjs');
  const { stdout } = await promisify(execFile)(process.execPath, [cli, '--from-log', log, out, '--tests']);
  assert.equal(stdout.trim(), join(out, 'review/index.html'));
  const summary = JSON.parse(await readFile(join(out, 'summary.json'), 'utf8'));
  assert.deepEqual(summary, {
    actions: 3, repeatedPlanningImages: 2, verifiedModelInputs: 1, expectations: 1,
    checks: { match: 0, changed: 1, review: 1, absent: 1 },
    outcomes: { succeeded: 0, failed: 1, skipped: 1, unknown: 1 },
  });
  const archive = createAgent({ directory: join(out, 'trace') });
  const actions = await archive.actions();
  assert.deepEqual(actions.map(a => a.decision?.reason), ['identity', 'same-observation', undefined]);
  assert.equal(actions[1].metadata.step, 2);
  assert.deepEqual((await archive.replay('effect')).after.image(), jpeg);
  assert.equal((await readdir(join(out, 'trace/frames'))).length, 2);
  const source = await readFile(join(out, 'review/001.test.cjs'), 'utf8');
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  assert.match((await promisify(execFile)(process.execPath, ['-e', source], { env })).stdout, /pass 1/);
  await assert.rejects(promisify(execFile)(process.execPath, [cli, '--from-log', log, out]), /EEXIST/);
  assert.equal((await archive.actions()).length, 3);
});

test('log imports reject ambiguous capture times, incorrect digests and malformed rows without partial exports', async t => {
  const { importLog } = require('../../examples/agent-sdk/from-log.cjs');
  const directory = await temp(t), file = join(directory, 'trace.jsonl'), out = join(directory, 'new');
  const planned = { file: 'a.png', timestamp: 1, target };
  await writeFile(join(directory, 'a.png'), await image());
  const row = { id: 'a', planned };
  for (const [data, pattern] of [
    ['', /No actions/],
    ['\ninvalid', /line 2: Invalid JSON/],
    [{ ...row, planned: { file: 'a.png' } }, /integer timestamp/],
    [{ ...row, planned: { ...planned, masks: [box] } }, /Unexpected field/],
    [{ ...row, current: planned }, /later pre-click/],
    [{ ...row, box }, /require a current/],
    [{ ...row, modelInputSha256: '0'.repeat(64) }, /checksum/],
    [[row, row].map(x => JSON.stringify(x)).join('\n'), /line 2: Duplicate/],
  ]) {
    await writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
    await assert.rejects(importLog(file, out), pattern);
    await assert.rejects(stat(out), { code: 'ENOENT' });
  }
  assert.ok((await stat(file)).isFile());
});

test('log imports constrain image paths to the log folder and honor per-capture masks and timers', async t => {
  const { importLog } = require('../../examples/agent-sdk/from-log.cjs');
  const { mkdir, symlink } = require('node:fs/promises');
  const directory = await temp(t), folder = join(directory, 'input'), out = join(directory, 'run');
  await mkdir(folder);
  const file = join(folder, 'log.jsonl'), bytes = await image();
  const input = { file: 'a.png', timestamp: 10, target };
  await writeFile(join(folder, 'a.png'), bytes);
  await writeFile(join(directory, 'outside.png'), bytes);
  const paths = ['../outside.png', join(directory, 'outside.png'), 'https://example.invalid/a.jpg'];
  if (process.platform !== 'win32') {
    await symlink(join(directory, 'outside.png'), join(folder, 'link.png'));
    paths.push('link.png');
  }
  for (const name of paths) {
    await writeFile(file, JSON.stringify({ id: 'bad', planned: { ...input, file: name } }));
    await assert.rejects(importLog(file, out), /inside the log|relative PNG/);
  }
  const current = { ...input, timestamp: 20 };
  await writeFile(file, [
    { id: 'a', planned: { ...input, redact: [box] }, current: { ...current, redact: [box] } },
    { id: 'b', planned: input, current, maxGapUs: 5, regression: { kind: 'guard', expected: 'review' } },
  ].map(row => JSON.stringify(row)).join('\n'));
  await importLog(file, out);
  const actions = await createAgent({ directory: join(out, 'trace') }).actions();
  assert.deepEqual(actions.map(a => a.decision.reason), ['masked', 'too-old']);
  assert.notEqual(actions[0].planned.sha256, sha(bytes));
  assert.deepEqual((await readdir(join(out, 'review'))).sort(), ['001.html', '002.html', 'index.html']);
});
