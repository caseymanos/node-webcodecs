// Verify a real consumer install, outside this checkout and its devDependencies.
'use strict';
const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const assert = require('node:assert/strict');

const variant = process.argv[2];
assert.ok(['static', 'dynamic'].includes(variant));
const dir = mkdtempSync(join(tmpdir(), 'node-webcodecs-consumer-'));
const run = (cmd, args, extra = {}) => execFileSync(cmd, args, {
  cwd: dir, stdio: 'inherit', env: { ...process.env, NODE_WEBCODECS_FORCE: variant }, ...extra,
});
try {
  const meta = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', dir]));
  const pkg = meta[0];
  const files = new Set(pkg.files.map(({path}) => path));
  for (const file of ['native/codec_worker.h', 'native/gif_reader.h', 'binding.gyp',
    'scripts/install.js', 'CMakeLists.txt', 'examples/agent-sdk/review.cjs',
    'dist/index.js', 'dist/index.d.ts', 'mediabunny.mjs', 'dist/agents.js', 'dist/agent/playwright.js']) {
    assert.ok(files.has(file), 'Missing ' + file);
  }
  const packages = [join(dir, pkg.filename)];
  if (variant === 'static') {
    const path = resolve('npm-static', process.platform + '-' + process.arch);
    const [component] = JSON.parse(execFileSync('npm', ['pack', path, '--ignore-scripts', '--json', '--pack-destination', dir]));
    assert.equal(component.version, pkg.version);
    packages.push(join(dir, component.filename));
  } else {
    const subdir = process.argv[3] === 'ffmpeg8' ? 'ffmpeg8/' : '';
    assert.ok(files.has('prebuilds/' + subdir + process.platform + '-' + process.arch + '/node-webcodecs.node'));
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'consumer', private: true}));
  run('npm', ['install', '--no-fund', '--no-audit', '--no-package-lock', ...packages]);
  run(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const api = require('node-webcodecs');
    const manifest = require('node-webcodecs/package.json');
    assert.equal(manifest.version, ${JSON.stringify(pkg.version)});
    assert.equal(api.getNativeVariant(), process.env.NODE_WEBCODECS_FORCE);
    assert.ok(api.hasCodec('h264','decoder'));
    require('node-webcodecs/register');
    assert.equal(require('node-webcodecs/dist/VideoFrame.js').VideoFrame, api.VideoFrame);
    const f = new api.VideoFrame(Buffer.alloc(16), {format:'RGBA',codedWidth:2,codedHeight:2,timestamp:0});
    assert.equal(f.allocationSize(),16);
    f.close();
    assert.equal(typeof require('node-webcodecs/agents').createAgent,'function');
    assert.equal(typeof require('node-webcodecs/agents/playwright').playwrightScreen,'function');
    for (const peer of ['mediabunny','playwright','sharp']) assert.throws(()=>require.resolve(peer));
  `]);
  run(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { VideoFrame, getNativeVariant } from 'node-webcodecs';
    import { createAgent } from 'node-webcodecs/agents';
    assert.equal(getNativeVariant(),process.env.NODE_WEBCODECS_FORCE);
    assert.equal(typeof VideoFrame,'function');
    assert.equal(typeof createAgent,'function');
  `]);
  // Compile an existing side-effect import in isolation. Neither the root
  // package nor this import should require the optional peer's ambient types.
  writeFileSync(join(dir, 'legacy.mts'), `
    import 'node-webcodecs/mediabunny';
    import { VideoFrame, type VideoPixelFormat, type VideoEncoder } from 'node-webcodecs';
    declare const frame: VideoFrame;
    declare const encoder: VideoEncoder;
    const formats: Record<VideoPixelFormat, number> = {
      I420:1, I420A:1, I422:1, I444:1, NV12:1, RGBA:1, RGBX:1, BGRA:1, BGRX:1,
    };
    if (frame.format) console.log(formats[frame.format]);
    const init = {codedWidth:2, codedHeight:2, timestamp:0};
    const rgba: VideoFrame = new VideoFrame(new Uint8Array(16), { ...init, format:'RGBA' });
    const ten = new VideoFrame(new Uint8Array(12), { ...init, format:'I420P10' });
    if (ten.format === 'I420P10') encoder.encode(ten.clone());
    encoder.encode(rgba);
    frame.close();
  `);
  run(process.execPath, [require.resolve('typescript/bin/tsc'), '--noEmit', '--strict',
    '--module', 'nodenext', '--target', 'es2022', '--lib', 'es2022,dom,dom.iterable',
    '--types', 'node', '--typeRoots', resolve('node_modules/@types'), 'legacy.mts']);
  run(join(dir,'node_modules','.bin','webcodecs-replay'), ['--from-log',
    join(dir, 'node_modules/node-webcodecs/examples/agent-sdk/sample/actions.jsonl'), join(dir,'demo'), '--tests']);
  run(process.execPath, ['--test',join(dir,'demo/review/001.test.cjs')]);
  console.log('Installed and exercised', pkg.name, pkg.version, variant, process.platform, process.arch);
} finally {
  rmSync(dir, {recursive: true, force: true});
}
