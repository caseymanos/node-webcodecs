'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');
const sharp = require('sharp');
const { createAgent } = require('node-webcodecs/agents');
const { playwrightScreen } = require('node-webcodecs/agents/playwright');
const { demo, fixture, launchOptions } = require('../../examples/agent-sdk/demo.cjs');

let browser;
before(async () => { browser = await chromium.launch(launchOptions); });
after(async () => { await browser?.close(); });

async function setup(t) {
  const page = await browser.newPage({ viewport: { width: 640, height: 400 }, deviceScaleFactor: 2 });
  t.after(() => page.close());
  await page.goto(pathToFileURL(fixture).href);
  const agent = createAgent();
  const screen = playwrightScreen(page, { testId: 'save', keyAttribute: 'data-record' });
  const planned = await agent.observe(screen);
  return { page, screen, agent, planned };
}

test('checks at CSS pixel scale without clicking, scrolling, or retaining raw keys', async t => {
  const { page, screen, agent, planned } = await setup(t);
  assert.equal(planned.width, 640);
  assert.equal(planned.height, 400);
  assert.equal(planned.target.state, 'visible');
  assert.match(planned.target.key, /^[0-9a-f]{64}$/);
  const check = await agent.verifyBeforeClick({ planned, current: screen });
  assert.equal(check.status, 'match');
  assert.ok(!JSON.stringify(await agent.remember({ id: 'dry-run', check })).includes('draft-a-v1'));
  await page.getByTestId('save').evaluate(b => { b.dataset.record = 'draft-b-v1'; });
  const swapped = await agent.verifyBeforeClick({ planned, current: screen });
  assert.equal(swapped.reason, 'identity');
  assert.equal(swapped.targetDiff, 0);
  assert.equal(swapped.planned.sha256, swapped.current.sha256);
  assert.equal(await page.getByTestId('status').textContent(), 'Unsaved changes');
  assert.equal(await page.evaluate(() => window.scrollY), 0);
});

test('missing, ambiguous, obscured, disabled, offscreen and unkeyed targets never match', async t => {
  const { page, screen, agent, planned } = await setup(t);
  const mutate = {
    missing: b => b.remove(),
    ambiguous: b => b.after(b.cloneNode(true)),
    disabled: b => { b.disabled = true; },
    obscured: b => {
      const cover = document.createElement('div');
      cover.style.cssText = 'position:fixed;inset:0';
      b.after(cover);
    },
    offscreen: b => { b.style.transform = 'translateY(400px)'; },
    unknown: b => { delete b.dataset.record; },
  };
  for (const [state, change] of Object.entries(mutate)) {
    await page.reload();
    await page.getByTestId('save').evaluate(change);
    const result = await agent.verifyBeforeClick({ planned, current: screen });
    assert.equal(result.current.target.state, state);
    assert.equal(result.status, 'review');
    assert.equal(result.reason, 'unavailable');
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  }
  await page.reload();
  await page.getByTestId('save').evaluate(b => { b.style.transform = 'translateX(-36px)'; });
  assert.equal((await agent.verifyBeforeClick({ planned, current: screen })).reason, 'moved');
});

test('in-flight DOM swaps are unstable and moving redactions abort the capture', async t => {
  const { page, screen, agent, planned } = await setup(t);
  const original = page.screenshot.bind(page);
  const button = page.getByTestId('save');
  page.screenshot = async options => {
    const image = await original(options);
    await button.evaluate(b => { b.dataset.record = 'draft-c-v1'; });
    return image;
  };
  const result = await agent.verifyBeforeClick({ planned, current: screen });
  assert.equal(result.current.target.state, 'unstable');
  assert.equal(result.status, 'review');
  const masked = playwrightScreen(page, { redactTestIds: ['status'] });
  page.screenshot = async options => {
    const image = await original(options);
    await page.getByTestId('status').evaluate(el => { el.style.transform = 'translate(4px)'; });
    return image;
  };
  await assert.rejects(agent.observe(masked), /Redaction moved/);
});

test('required browser masks are opaque and a missing mask halts capture', async t => {
  const { page, agent } = await setup(t);
  const capture = playwrightScreen(page, { testId: 'save', redactTestIds: ['status'] });
  const snap = await agent.observe(capture);
  const [r] = snap.redactions;
  const pixels = await sharp(snap.image()).extract({ left: r.x, top: r.y, width: r.width, height: r.height })
    .ensureAlpha().raw().toBuffer();
  assert.deepEqual(pixels, Buffer.alloc(pixels.length, Buffer.from([0, 0, 0, 255])));
  await page.getByTestId('status').evaluate(el => el.remove());
  await assert.rejects(agent.observe(capture), /redaction/);
});

test('the generated app regression fails on the bug and passes after the fix, unchanged', { timeout: 90000 }, async t => {
  const result = await demo();
  t.after(() => rm(result.output, { recursive: true, force: true }));
  assert.equal(result.brokenApp, 'failed as expected');
  assert.equal(result.fixedApp, 'passed');
  assert.equal(result.offlineGuard, 'passed');
  const log = await readFile(join(result.output, 'broken.txt'), 'utf8');
  assert.match(log, /Received:\s+"Saved draft B"/);
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 } });
  t.after(() => page.close());
  const requests = [];
  page.on('request', r => { if (/^https?:/.test(r.url())) requests.push(r.url()); });
  await page.goto(pathToFileURL(join(result.output, 'wrong-draft.html')).href);
  assert.equal(await page.locator('img').count(), 3);
  assert.ok(await page.locator('img').evaluateAll(imgs => imgs.every(i => i.naturalWidth === 580)));
  await page.getByLabel('Original target').uncheck();
  assert.equal(await page.locator('figure i').first().isVisible(), false);
  await page.getByLabel('Single column').check();
  await page.setViewportSize({ width: 375, height: 680 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(requests, []);
});
