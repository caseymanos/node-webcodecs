// Run only in the disposable Actions assembly and publication checkouts.
'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const manifest = require('../package.json');
const platforms = ['darwin-arm64', 'linux-arm64', 'linux-x64'];
for (const platform of platforms) {
  const name = '@node-webcodecs/static-' + platform;
  if (fs.existsSync('npm-static')) {
    const dir = 'npm-static/' + platform;
    const component = JSON.parse(fs.readFileSync(dir + '/package.json', 'utf8'));
    assert.equal(component.name, name);
    assert.equal(component.version, manifest.version);
    for (const file of component.files) assert.ok(fs.statSync(dir + '/' + file).size > 0);
  }
  manifest.optionalDependencies ??= {};
  manifest.optionalDependencies[name] = manifest.version;
}
fs.writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n');
