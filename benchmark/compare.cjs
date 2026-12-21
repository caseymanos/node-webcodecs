// node benchmark/compare.cjs /absolute/path/to/built/baseline 7 > results.json
'use strict';
const { spawnSync } = require('node:child_process');
const { resolve, join } = require('node:path');
const { cpus, platform, arch, release } = require('node:os');
const assert = require('node:assert/strict');
if (!process.argv[2]) throw new Error('Pass a built baseline checkout');
const roots = { before: resolve(process.argv[2]), after: resolve(__dirname, '..') };
const trials = Number(process.argv[3] || 7);
const jobs = [
  ['pipeline', {}],
  ['realtime', {}],
  ['rgba', { FORMAT: 'RGBA' }],
  ['quality', { LATENCY: 'quality' }],
  ['sync', { SYNC: '1' }],
  ['vp8', { CODEC: 'vp8' }],
  ['vp9', { CODEC: 'vp09.00.10.08' }],
  ['hevc', { CODEC: 'hvc1' }],
  ['av1', { CODEC: 'av01.0.04M.08' }],
  ['hardware', { HW: '1', FORMAT: 'RGBA' }],
];
const runs = [];
for (let i = 0; i < trials; i++)
  for (const [job, settings] of jobs) {
    if (process.env.JOBS && !new RegExp(process.env.JOBS).test(job)) continue;
    for (const version of i % 2 ? ['after', 'before'] : ['before', 'after']) {
      const name = job === 'pipeline' ? 'pipeline.cjs' : 'stream.cjs';
      const child = spawnSync(process.execPath, ['--expose-gc', join(__dirname, name)], {
        encoding: 'utf8',
        timeout: 60000,
        maxBuffer: 16e6,
        env: {
          ...process.env,
          ...settings,
          CODECS_ROOT: roots[version],
          NODE_WEBCODECS_FORCE: 'source',
        },
      });
      let result;
      try {
        result = JSON.parse(child.stdout);
      } catch {
        throw Error(job + ' ' + version + ' ' + child.signal + ' ' + child.stderr.slice(-1000));
      }
      // The original image wrapper rejects the decoded native frame.
      if (child.status !== 0) {
        const failures = result.stats?.filter((r) => r.error);
        assert.ok(
          version === 'before' &&
            failures?.length === 1 &&
            failures[0].name === 'frames' &&
            failures[0].error.includes('codedWidth'),
          child.stderr.slice(-1000),
        );
      }
      if (job === 'pipeline') {
        assert.equal(result.variant, 'source');
        for (const row of result.stats.filter((x) => x.correctPts !== undefined)) {
          assert.equal(row.check, row.n);
          if (version === 'after') {
            assert.equal(row.correctPts, row.n);
            assert.equal(row.atFlush, row.n);
          }
        }
      }
      runs.push({ trial: i + 1, job, version, result });
      console.error(i + 1, job, version, Math.round(result.fps ?? result.maxRssKiB));
    }
  }
const metadata = {
  node: process.version,
  cpu: cpus()[0].model,
  cpus: cpus().length,
  platform: platform(),
  arch: arch(),
  release: release(),
  ffmpeg: spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).stdout.split('\n')[0],
};
console.log(JSON.stringify({ metadata, trials, runs }, null, 2));
