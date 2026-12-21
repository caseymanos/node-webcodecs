'use strict';
// npm run bench:agents [-- --preflight frames/ labels1.json labels2.json]
// All timings are sequential wall time. No model or browser overhead.
const { createHash } = require('node:crypto');
const { readFile, mkdtemp, rm, readdir } = require('node:fs/promises');
const { cpus, tmpdir } = require('node:os');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { VideoFrame } = require('node-webcodecs');
const { createAgent } = require('node-webcodecs/agents');

function summary(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const at = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(4);
  return { n: times.length, p50: at(.5), p95: at(.95), mean: +(times.reduce((a, b) => a + b) / times.length).toFixed(4) };
}

async function time(n, run, warmup = 8) {
  const samples = [];
  for (let i = -warmup; i < n; i++) {
    const start = performance.now();
    await run(i);
    if (i >= 0) samples.push(performance.now() - start);
  }
  return summary(samples);
}

// A deterministic, mostly static desktop UI with a moving indicator.
// Use unique PNGs for capture so caching cannot turn decode into a lookup.
async function synth(width, height, n) {
  const rgba = Buffer.alloc(width * height * 4, 255);
  const rect = (x, y, w, h, rgb) => {
    const colour = Buffer.from([...rgb, 255]);
    for (let i = y; i < y + h; i++) rgba.fill(colour, 4 * (i * width + x), 4 * (i * width + x + w));
  };
  let seed = 1234567;
  const random = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296;
  rect(0, 0, 196, height, [34, 46, 65]);
  rect(196, 0, width - 196, 80, [242, 244, 249]);
  for (let y = 100; y < height - 48; y += 56) {
    for (let x = 232; x < width - 242; x += 6) {
      const h = Math.floor(random() * 18) + 1;
      rect(x, y + 24 - h, 3, h, [67, 73, 100]);
    }
    rect(width - 170, y, 120, 36, [62, 78, 204]);
  }
  const box = { x: width - 170, y: 100, width: 120, height: 36 };
  const raw = { width, height, channels: 4 };
  const png = () => sharp(rgba, { raw }).png({ compressionLevel: 1 }).toBuffer();
  const inputs = [];
  for (let i = 0; i < n + 12; i++) {
    rect(0, 0, 160, 20, [i % 256, i >> 8, 39]);
    inputs.push(await png());
  }
  const frame = new VideoFrame(rgba, { format: 'RGBA', codedWidth: width, codedHeight: height, timestamp: 0 });
  rect(box.x, box.y, 55, 36, [248, 214, 194]);
  const changed = await png();
  const agent = createAgent();
  const planned = await agent.observe({ image: inputs[0], timestamp: 0 });
  const current = await agent.observe({ image: changed, timestamp: 1000 });
  const request = { planned, current, box };
  const check = await agent.verifyBeforeClick(request);
  assert.equal(check.status, 'changed');
  const action = await agent.remember({ id: 'seed', check, outcome: 'skipped' });
  const directory = await mkdtemp(join(tmpdir(), 'agent-sdk-bench-'));
  try {
    const disk = createAgent({ directory });
    await disk.remember({ id: 'seed', check });
    const costs = {
      observeUniquePNG: await time(n, async i => {
        const o = await agent.observe(inputs[i + 10]);
        assert.equal(o.width, width);
      }),
      observeFrameAsPNG: await time(n, () => agent.observe(frame)),
      verifyOnly: await time(n * 10, () => agent.verifyBeforeClick(request), 50),
      identicalPNGAndVerify: await time(n, async () => {
        const result = await agent.verifyBeforeClick({ planned, current: inputs[0], box });
        assert.equal(result.status, 'match');
        assert.notEqual(result.current, planned);
      }),
      freshPNGAndVerify: await time(n, async i => {
        const result = await agent.verifyBeforeClick({ planned, current: inputs[i + 10], box });
        assert.equal(result.status, 'match');
      }),
      memoryRemember: await time(n, i => agent.remember({ id: 'm-' + i, check })),
      memoryReplay: await time(n, () => agent.replay(action)),
      diskRememberExistingImages: await time(n, i => disk.remember({ id: 'd-' + i, check })),
      diskReopenAndReplay: await time(n, () => createAgent({ directory }).replay('seed')),
    };
    assert.equal((await readdir(join(directory, 'frames'))).length, 2);
    assert.deepEqual((await createAgent({ directory }).replay('seed')).planned.image(), inputs[0]);
    return { width, height, pngBytes: inputs[0].length, costs };
  } finally {
    frame.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function evaluate(path, files) {
  if (!path || !files.length) throw new Error('Supply frame directory and JSON labels');
  const cases = (await Promise.all(files.map(async f => JSON.parse(await readFile(f, 'utf8'))))).flat();
  assert.equal(new Set(cases.map(r => r.pair)).size, cases.length);
  const agent = createAgent();
  const counters = {}, times = [], checks = [], outcomes = [];
  const hash = createHash('sha256');
  function score(key, stale, guarded) {
    const group = counters[key] ??= { caught: 0, missed: 0, falseAlarm: 0, allowed: 0 };
    group[stale ? guarded ? 'caught' : 'missed' : guarded ? 'falseAlarm' : 'allowed']++;
  }
  for (const row of cases) {
    const { pair, planned_box: [x, y, width, height], stale } = row;
    assert.match(pair, /^[a-z0-9_-]+$/i);
    assert.equal(typeof stale, 'boolean');
    const images = await Promise.all(['planned', 'current'].map(k => readFile(join(path, pair + '_' + k + '_b.png'))));
    const box = { x, y, width, height };
    const planned = await agent.observe({ image: images[0], timestamp: 0 });
    const start = performance.now();
    const current = await agent.observe({ image: images[1], timestamp: 1 });
    const tick = performance.now();
    const check = await agent.verifyBeforeClick({ planned, current, box });
    const end = performance.now();
    times.push(end - start);
    checks.push(end - tick);
    const { status, reason, targetDiff, contextDiff } = check;
    const guarded = status !== 'match';
    if (typeof row.screen === 'boolean') score('previousWholeScreen', stale, row.screen);
    if (typeof row.crop === 'boolean') score('previousTarget', stale, row.crop);
    if (typeof row.withContext === 'boolean') score('previousWithContext', stale, row.withContext);
    if (typeof row.C4 === 'boolean') score('preflightC4', stale, row.C4);
    score('sdkChanged', stale, status === 'changed');
    score('sdkWithReview', stale, guarded);
    score('event/' + row.event, stale, guarded);
    hash.update(pair).update(planned.sha256).update(current.sha256).update(JSON.stringify([box, stale]));
    outcomes.push({ pair, stale, status, reason, targetDiff, contextDiff });
  }
  return { cases: cases.length, inputSha256: hash.digest('hex'), freshPNGAndVerify: summary(times),
    verifyOnly: summary(checks), counters, outcomes };
}

async function main() {
  const [flag, path, ...labels] = process.argv.slice(2);
  const n = Number(process.env.ITERATIONS || 50);
  assert.ok(Number.isSafeInteger(n) && n > 0);
  const meta = { timestamp: new Date().toISOString(), unit: 'ms', node: process.version,
    cpu: cpus()[0].model, platform: process.platform, arch: process.arch };
  if (flag === '--preflight') return { meta, ...await evaluate(path, labels) };
  if (flag) throw new Error('Unknown flag ' + flag);
  return { meta, screens: [await synth(1280, 720, n), await synth(1920, 1080, n)] };
}
main().then(out => console.log(JSON.stringify(out, null, 2)))
  .catch(error => { console.error(error); process.exitCode = 1; });
