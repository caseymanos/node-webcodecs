// A real Chromium page and an isolated, disposable HTTP fixture. No accounts or API keys.
'use strict';
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, rm, symlink, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join, resolve, dirname, delimiter } = require('node:path');
const { promisify, stripVTControlCharacters } = require('node:util');
const { chromium } = require('playwright');
const { createAgent } = require('node-webcodecs/agents');
const { playwrightScreen } = require('node-webcodecs/agents/playwright');

const launchOptions = { executablePath: process.env.CHROME || undefined };
const fixture = join(__dirname, 'fixture.html');
const run = promisify(execFile);

async function record(page, directory, baseURL) {
  const agent = createAgent({ directory });
  const screen = playwrightScreen(page, { testId: 'save', keyAttribute: 'data-record' });
  await page.goto(baseURL + '/review');

  // A UI list is recycled between the model's observation and the action.
  const original = await agent.observe(screen);
  await page.getByTestId('save').evaluate(button => { button.dataset.record = 'draft-b-v1'; });
  const swapped = await agent.verifyBeforeClick({ planned: original, current: screen });
  assert.equal(swapped.planned.sha256, swapped.current.sha256);
  assert.equal(swapped.status, 'changed');
  assert.equal(swapped.reason, 'identity');
  await agent.remember({
    id: 'stale-target', label: 'A different draft took the same button',
    metadata: { proposed: 'Save draft A', executed: false },
    check: swapped, outcome: 'skipped', regression: { kind: 'guard', expected: 'changed' },
  });
  assert.equal(await page.getByTestId('status').textContent(), 'Unsaved changes');

  // A fresh target can still trigger a bug inside the application.
  await page.reload();
  const planned = await agent.observe(screen);
  const check = await agent.verifyBeforeClick({ planned, current: screen });
  assert.equal(check.status, 'match');
  await page.getByTestId('save').click();
  const after = await agent.observe(screen);
  assert.equal(await page.getByTestId('status').textContent(), 'Saved draft B');
  await agent.remember({
    id: 'wrong-draft', label: 'Saving draft A updated draft B',
    metadata: { proposed: 'Save draft A', executed: true, observed: 'Saved draft B' },
    check, after, outcome: 'failed',
    regression: { kind: 'playwright', path: '/review', expect: { testId: 'status', text: 'Saved draft A' } },
  });
  return { planned: planned.sha256, after: after.sha256 };
}

// Exercise the exact generated files. Dependencies live in a temporary directory,
// so the resulting folder can be moved, shared or inspected on its own.
async function testGenerated(output, baseURL, applyFix) {
  const scratch = await mkdtemp(join(tmpdir(), 'agent-sdk-tests-'));
  try {
    const modules = join(scratch, 'node_modules');
    await mkdir(modules);
    const playwright = dirname(require.resolve('playwright/package.json'));
    for (const dependency of ['node-webcodecs', 'playwright']) {
      await symlink(dirname(require.resolve(dependency + '/package.json')),
        join(modules, dependency), process.platform === 'win32' ? 'junction' : 'dir');
    }
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const opts = { cwd: scratch, timeout: 60000,
      env: { ...env, FORCE_COLOR: '0', NODE_PATH: [modules, process.env.NODE_PATH].filter(Boolean).join(delimiter) } };
    for (const name of ['stale-target.test.cjs', 'wrong-draft.spec.cjs']) {
      await writeFile(join(scratch, name), await readFile(join(output, name)));
    }
    const guard = await run(process.execPath, ['--test', 'stale-target.test.cjs'], opts);
    await writeFile(join(output, 'guard.txt'), guard.stdout);
    const config = { testDir: '.', testMatch: 'wrong-draft.spec.cjs', workers: 1, reporter: 'list',
      timeout: 15000, expect: { timeout: 1000 }, use: { baseURL, launchOptions } };
    await writeFile(join(scratch, 'playwright.config.cjs'), 'module.exports = ' + JSON.stringify(config));
    const runSpec = () => run(process.execPath, [join(playwright, 'cli.js'), 'test'], opts);
    const red = await runSpec().then(() => { throw new Error('Broken app passed'); }, error => error);
    const log = stripVTControlCharacters((red.stdout || '') + (red.stderr || ''));
    await writeFile(join(output, 'broken.txt'), log);
    assert.ok(red.code === 1 && log.includes('Saved draft A') && log.includes('Saved draft B') &&
      log.includes('toHaveText') && log.includes('1 failed'), 'Expected the specific wrong-draft assertion in broken.txt');
    applyFix();
    const green = await runSpec();
    await writeFile(join(output, 'fixed.txt'), green.stdout);
    assert.match(green.stdout, /1 passed/);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function demo(destination) {
  const output = destination ? resolve(destination) : await mkdtemp(join(tmpdir(), 'agent-sdk-'));
  if (destination) await mkdir(output, { recursive: false, mode: 0o700 });
  const directory = join(output, 'trace');
  const html = await readFile(fixture, 'utf8');
  let fixed = false;
  const server = createServer((req, res) => {
    if (req.url !== '/review') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(fixed ? html.replace('/*FIXED*/false', 'true') : html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await chromium.launch(launchOptions);
    let hashes;
    try {
      const page = await browser.newPage({ viewport: { width: 580, height: 365 } });
      hashes = await record(page, directory, baseURL);
    } finally {
      await browser.close();
    }

    // Reopen the trace without any live observations or browser sessions.
    const archive = createAgent({ directory });
    const actions = await archive.actions();
    assert.equal(actions.length, 2);
    for (const action of actions) {
      const replay = await archive.replay(action.id);
      const suffix = action.regression.kind === 'guard' ? '.test.cjs' : '.spec.cjs';
      await writeFile(join(output, action.id + '.html'), replay.toHTML());
      await writeFile(join(output, action.id + suffix), await archive.generateRegressionTest(action));
    }
    const failure = await archive.replay('wrong-draft');
    assert.equal(failure.planned.sha256, hashes.planned);
    assert.equal(failure.after.sha256, hashes.after);
    await testGenerated(output, baseURL, () => { fixed = true; });
    const result = {
      browser: browser.version(), actions: actions.map(({ id, outcome, decision }) => ({
        id, outcome, status: decision.status, reason: decision.reason, targetDiff: decision.targetDiff,
      })),
      hashes, offlineGuard: 'passed', brokenApp: 'failed as expected', fixedApp: 'passed',
    };
    await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n');
    return { output, ...result };
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
}

module.exports = { demo, fixture, launchOptions };
if (require.main === module) {
  demo(process.argv[2]).then(console.log).catch(error => { console.error(error); process.exitCode = 1; });
}
