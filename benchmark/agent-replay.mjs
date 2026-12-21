// node benchmark/agent-replay.mjs path/to/ref.json
// ref.json contains [{id, pts: seconds[], events: frameIndices[], hashes: sha256OfI420[]}]
// alongside <id>.mp4 files. The optional 'control' clips have no human action markers.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny';
import sharp from 'sharp';
import { exactSink } from 'node-webcodecs/mediabunny';
import { createAgent } from 'node-webcodecs/agents';

const sha = data => createHash('sha256').update(data).digest('hex');
const round = x => +x.toFixed(3);
const times = samples => {
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = p => round(sorted[Math.ceil(p * samples.length) - 1]);
  return { n: sorted.length, p50: pct(.5), p95: pct(.95) };
};
const read = async file => JSON.parse(await readFile(file, 'utf8'));

async function record(ref, directory) {
  const clips = (await read(ref)).filter(r => r.kind !== 'control');
  const agent = createAgent({ directory });
  const records = [];
  for (const clip of clips) {
    assert.match(clip.id, /^[a-z0-9_-]+$/i);
    const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(join(dirname(ref), clip.id + '.mp4')) });
    let sink;
    try {
      sink = await exactSink(await input.getPrimaryVideoTrack());
      for (const [j, i] of clip.events.entries()) {
        const id = clip.id + '/' + j;
        const t = clip.pts[i];
        const start = performance.now();
        const sample = await sink.getSample(t);
        assert.ok(sample, id);
        let frame;
        try {
          frame = sample.toVideoFrame();
          const seekMs = performance.now() - start;
          assert.ok(Math.abs(frame.timestamp - t * 1e6) <= 10, id + ' presentation time');
          const i420 = Buffer.alloc(frame.allocationSize({ format: 'I420' }));
          await frame.copyTo(i420, { format: 'I420' });
          assert.equal(sha(i420), clip.hashes[i], id + ' vs sequential reference');
          const rgba = Buffer.alloc(frame.allocationSize({ format: 'RGBA' }));
          await frame.copyTo(rgba, { format: 'RGBA' });
          const observe = performance.now();
          const planned = await agent.observe(frame);
          const observeMs = performance.now() - observe;
          const save = performance.now();
          await agent.remember({ id, planned });
          const rememberMs = performance.now() - save;
          records.push({ id, i, sourcePtsUs: frame.timestamp, sourceI420: clip.hashes[i],
            modelInput: sha(planned.image()), rgba: sha(rgba), bytes: planned.byteLength,
            seekMs: round(seekMs), observeMs: round(observeMs), rememberMs: round(rememberMs) });
        } finally {
          frame?.close();
          sample.close();
        }
      }
    } finally {
      sink?.close();
      input.dispose();
    }
  }
  await writeFile(join(directory, 'expected.json'), JSON.stringify(records), { mode: 0o600 });
  return clips.length;
}

async function verify(directory) {
  const agent = createAgent({ directory });
  const records = await read(join(directory, 'expected.json'));
  assert.equal((await agent.actions()).length, records.length);
  for (const row of records) {
    const start = performance.now();
    const { planned } = await agent.replay(row.id);
    const image = planned.image();
    row.replayMs = round(performance.now() - start);
    assert.equal(planned.timestamp, row.sourcePtsUs);
    assert.equal(sha(image), row.modelInput, row.id + ' compressed bytes');
    const raw = await sharp(image).ensureAlpha().raw().toBuffer();
    assert.equal(sha(raw), row.rgba, row.id + ' pixels');
  }
  const sizes = {};
  for (const dir of ['frames', 'actions']) {
    const files = await readdir(join(directory, dir));
    const sizesInBytes = await Promise.all(files.map(f => stat(join(directory, dir, f)).then(s => s.size)));
    sizes[dir] = { count: files.length, bytes: sizesInBytes.reduce((a, b) => a + b, 0) };
  }
  const timingMs = Object.fromEntries(['seekMs', 'observeMs', 'rememberMs', 'replayMs'].map(k =>
    [k, times(records.map(row => row[k]))]));
  return { verifiedActions: records.length, sizes, timingMs, records };
}

const keepAlive = setTimeout(() => { throw new Error('Timed out waiting for replay'); }, 600000);
try {
  const [ref, dir] = process.argv.slice(2);
  if (ref === '--verify') {
    console.log(JSON.stringify(await verify(dir)));
  } else {
    if (!ref) throw new Error('Expected path to ref.json');
    const directory = await mkdtemp(join(tmpdir(), 'sdk-replay-'));
    try {
      const clips = await record(ref, directory);
      const { stdout } = await promisify(execFile)(process.execPath,
        [fileURLToPath(import.meta.url), '--verify', directory], { maxBuffer: 16 * 1024 * 1024 });
      console.log(JSON.stringify({ clips, ...JSON.parse(stdout) }, null, 2));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
} finally {
  clearTimeout(keepAlive);
}
