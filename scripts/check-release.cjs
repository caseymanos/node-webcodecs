// Run from the assembled publish directory, after adding optionalDependencies.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const manifest = require('../package.json');
const [archive] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--dry-run', '--json']));
const files = new Set(archive.files.map(f => f.path));
assert.equal(archive.name, 'node-webcodecs');
assert.equal(archive.version, manifest.version);
for (const platform of ['darwin', 'linux']) {
  for (const arch of ['x64', 'arm64']) {
    const key = platform + '-' + arch;
    const name = 'prebuilds/' + key + '/node-webcodecs.node';
    assert.ok(files.has(name), 'Missing native binary ' + name);
    const bytes = fs.readFileSync(name);
    // Prevent mislabeled Intel/ARM runner output or artifact collisions.
    if (platform === 'darwin') {
      assert.equal(bytes.readUInt32LE(0), 0xfeedfacf, key);
      assert.equal(bytes.readUInt32LE(4), arch === 'x64' ? 0x1000007 : 0x100000c, key);
    } else {
      assert.equal(bytes.readUInt32BE(0), 0x7f454c46, key);
      assert.equal(bytes.readUInt16LE(18), arch === 'x64' ? 62 : 183, key);
    }
    if (key !== 'darwin-x64') {
      const dependency = '@node-webcodecs/static-' + key;
      assert.equal(manifest.optionalDependencies[dependency], manifest.version, dependency);
    }
  }
}
const oldMac = 'prebuilds/ffmpeg8/darwin-arm64/node-webcodecs.node';
assert.ok(files.has(oldMac), 'Missing macOS FFmpeg 8 binding');
const legacy = fs.readFileSync(oldMac);
assert.equal(legacy.readUInt32LE(0), 0xfeedfacf);
assert.equal(legacy.readUInt32LE(4), 0x100000c);
assert.ok(legacy.includes('/opt/homebrew/opt/ffmpeg/lib/libavcodec.62.dylib'));
assert.ok(fs.readFileSync('prebuilds/darwin-arm64/node-webcodecs.node').includes('/opt/homebrew/opt/ffmpeg/lib/libavcodec.63.dylib'));
assert.ok(fs.readFileSync('prebuilds/darwin-x64/node-webcodecs.node').includes('/usr/local/opt/ffmpeg/lib/libavcodec.62.dylib'));
for (const name of ['dist/index.js','dist/agents.js','dist/register.js','dist/mediabunny.js',
  'mediabunny.mjs','native/gif_reader.h','native/codec_worker.h','scripts/install.js','CMakeLists.txt']) {
  assert.ok(files.has(name), name);
}
console.log(archive.id, 'has the expected platform binaries and runtime files');
