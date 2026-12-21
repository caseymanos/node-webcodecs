'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { VideoFrame, VideoDecoder, EncodedVideoChunk } = require('node-webcodecs');
const { LatestFrameQueue, ScreenMemory } = require('node-webcodecs/agents');

function screen(timestamp, value = 50) {
  return new VideoFrame(Buffer.alloc(320 * 180 * 4, value), {
    format: 'RGBA', codedWidth: 320, codedHeight: 180, timestamp,
  });
}

test('queue bounds work, closes its own clones and drains on close', async () => {
  const seen = [];
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const queue = new LatestFrameQueue(async f => {
    seen.push(f);
    await gate;
    assert.equal(f.codedWidth, 320);
  });
  for (let i = 0; i <= 24; i++) {
    const f = screen(Math.round(i * 1e6 / 24));
    assert.equal(queue.submit(f), i % 6 === 0);
    assert.equal(f.codedWidth, 320);
    f.close();
  }
  await Promise.resolve();
  assert.equal(seen.length, 1);
  assert.equal(queue.stats.replaced, 3);
  const done = queue.close();
  resume();
  await done;
  assert.deepEqual(seen.map(f => f.timestamp), [0, 1000000]);
  assert.ok(seen.every(f => f.format === null));
  assert.equal(queue.stats.processed, 2);
  assert.equal(queue.stats.sampledOut, 20);
  assert.throws(() => queue.submit(seen[0]), /closed/);
});

test('failed inference discards waiting input and surfaces the error', async () => {
  const q = new LatestFrameQueue(() => { throw Error('inference'); }, { fps: Infinity });
  const f = screen(1);
  q.submit(f);
  q.submit(f);
  await assert.rejects(q.flush(), /inference/);
  assert.equal(q.stats.discarded, 1);
  assert.equal(q.stats.failed, 1);
  assert.throws(() => q.submit(f), /inference/);
  f.close();
});

test('queue rejects out of order timestamps and supports pending cancellation', async () => {
  const q = new LatestFrameQueue(() => {});
  const f = screen(0), next = screen(300000);
  q.submit(f);
  q.submit(next);
  assert.throws(() => q.submit(f), RangeError);
  await q.close({ discardPending: true });
  assert.equal(q.stats.processed, 1);
  assert.equal(q.stats.discarded, 1);
  f.close();
  next.close();
});

async function capture(memory, time, id, value) {
  const frame = screen(time, value);
  const result = memory.record(frame, id);
  frame.close();
  return result;
}

test('static screens, independent action IDs, heartbeat, change and bounded eviction', async () => {
  const m = new ScreenMemory({ width: 192, maxEntries: 3 });
  const initial = await capture(m, 0);
  assert.equal(initial.width, 192);
  assert.equal(initial.mimeType, 'image/jpeg');
  assert.equal(await capture(m, 100000), null);
  assert.equal((await capture(m, 500000)).reason, 'heartbeat');
  const action = await capture(m, 500001, 'before');
  assert.equal(action.width, 320);
  assert.equal(action.mimeType, 'image/png');
  assert.equal(m.byAction('before'), action);
  assert.equal(m.at(500001), action);
  assert.equal(m.at(-1), undefined);
  await assert.rejects(capture(m, 500001, 'before'), /unique/);
  const after = await capture(m, 500001, 'after');
  assert.equal(m.at(500001), after);
  assert.equal(m.at(499999), undefined);
  assert.equal((await capture(m, 500002, undefined, 240)).reason, 'change');
  await capture(m, 500003, 'next');
  assert.equal(m.byAction('before'), undefined);
  assert.equal(m.bytes, m.entries.reduce((n, e) => n + e.data.length, 0));
  await assert.rejects(capture(m, 0), RangeError);
  m.clear();
  assert.equal(m.bytes, 0);
  assert.equal(m.byAction('after'), undefined);
  assert.equal((await capture(m, 0)).reason, 'initial');
});

test('oversized writes and concurrent writes fail without corrupting the index', async () => {
  const m = new ScreenMemory({ maxBytes: 1 });
  const first = capture(m, 0, 'step');
  await assert.rejects(capture(m, 1), /previous record/);
  await assert.rejects(first, /maxBytes/);
  assert.equal(m.bytes, 0);
  assert.equal(m.byAction('step'), undefined);
});

// Original 64x48 testsrc2, 10 Hz, x264 with one B between references.
// No SPS bitstream restriction, picture order counts 0,2,1,4,3,...
// The old decoder discarded the first B in both worker and sync modes.
function input(mb) {
  return new mb.Input({
    source: new mb.FilePathSource(join(__dirname, '../fixtures/reorder.mp4')),
    formats: mb.ALL_FORMATS,
  });
}
for (const useWorkerThread of [true, false]) {
  test('H.264 keeps first B-frame, worker=' + useWorkerThread, async () => {
    const mb = require('mediabunny');
    const file = input(mb);
    const pts = [], errors = [];
    const d = new VideoDecoder({
      output(f) { pts.push(f.timestamp); f.close(); },
      error(e) { errors.push(e); },
    });
    try {
      const track = await file.getPrimaryVideoTrack();
      d.configure({ ...await track.getDecoderConfig(), useWorkerThread });
      for await (const p of new mb.EncodedPacketSink(track).packets()) {
        d.decode(new EncodedVideoChunk({ timestamp: p.microsecondTimestamp, type: p.type, data: p.data }));
      }
      await d.flush();
      assert.deepEqual(errors, []);
      assert.deepEqual(pts, Array.from({ length: 7 }, (_, i) => i * 100000));
    } finally {
      d.close();
      file.dispose();
    }
  });
}

for (const esm of [false, true]) {
  test('random seeks match independent I420 hash and timestamp, ESM=' + esm, async () => {
    const mb = esm ? await import('mediabunny') : require('mediabunny');
    const { exactSink } = esm ? await import('node-webcodecs/mediabunny') : require('node-webcodecs/mediabunny');
    const file = input(mb);
    const sink = await exactSink(await file.getPrimaryVideoTrack());
    try {
      assert.equal(await sink.getSample(-1), null);
      await assert.rejects(sink.getSample(NaN), RangeError);
      const work = sink.getSample(0.51);
      await assert.rejects(sink.getSample(0.1), /previous/);
      (await work).close();
      for (const time of [0.101, 0.201, 0.15]) {
        const sample = await sink.getSample(time);
        try {
          assert.ok(sample instanceof mb.VideoSample);
          assert.equal(sample.microsecondDuration, 100000);
          const buf = Buffer.alloc(sample.allocationSize());
          await sample.copyTo(buf);
          const first = time < 0.2;
          assert.equal(sample.microsecondTimestamp, first ? 100000 : 200000);
          assert.equal(createHash('sha256').update(buf).digest('hex'), first
            ? '4e7fbbb024e4c9ff63bd71feee16f824bd1b81d676742d81d92bd808ba2c759d'
            : '12dab16ab0c149c56d9d4dfb8d0aa39c664fe629f300fc56e1f7bc2e0311c33e');
        } finally { sample.close(); }
      }
    } finally {
      sink.close();
      file.dispose();
    }
    await assert.rejects(sink.getSample(0), /closed/);
  });
}

test('audio windows slice interleaved samples without looking ahead or filling gaps', () => {
  const { AudioData } = require('node-webcodecs');
  const { AudioWindow } = require('node-webcodecs/agents');
  const window = new AudioWindow({ maxBytes: 64 });
  function append(timestamp) {
    const chunk = new AudioData({
      timestamp, numberOfFrames: 4, sampleRate: 48000, numberOfChannels: 2,
      format: 'f32-planar', data: new Float32Array([1,2,3,4,5,6,7,8]),
    });
    try { window.push(chunk); } finally { chunk.close(); }
  }
  append(0);
  append(100);
  const [a,b] = window.read(21,121);
  assert.deepEqual(Array.from(a.samples), [3,7,4,8]);
  assert.deepEqual(Array.from(b.samples), [1,5,2,6]);
  assert.equal(b.timestamp, 100);
  b.samples.fill(0);
  assert.equal(window.read(100,101)[0].samples[0], 1);
  assert.deepEqual(window.read(84,100), []);
  assert.throws(() => append(0), RangeError);
  append(200);
  assert.deepEqual(window.read(0,100), []);
  assert.equal(window.bytes, 64);
  window.clear();
  assert.equal(window.bytes, 0);
});
