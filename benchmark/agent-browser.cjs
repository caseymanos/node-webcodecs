// Controlled counterfactuals. The only clicks are on a private, offline DOM fixture.
// node benchmark/agent-browser.cjs [blocks of 100]
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { createAgent } = require('node-webcodecs/agents');
const { playwrightScreen } = require('node-webcodecs/agents/playwright');

const distribution = {
  unchanged: 48, distant: 16, nearby: 5, restyled: 1, swapped: 10, moved: 4,
  disabled: 2, covered: 4, gone: 3, differentAction: 4, staleHandler: 3,
};
const pageHTML = `<!doctype html>
<style>
 body { margin: 0; font:16px system-ui; color:#18223a; background:#f4f5f7 }
 section { margin:28px; padding:24px; height:248px; background:#fff; border:1px solid #ccc }
 small { float:right }
 button { position:absolute; width:128px; height:40px; font:bold 15px system-ui;
          color:white; background:#3529aa; border:0; border-radius:5px }
 button:disabled { opacity:.45 }
 i { position:absolute; width:44px; height:24px; background:#343d52 }
 aside { position:fixed; inset:0 }
</style>
<section><small>12:00</small><h2></h2><p>Changes are only visible to your team.</p></section>`;

async function run(blocks) {
  assert.ok(Number.isSafeInteger(blocks) && blocks > 0);
  const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
  const cases = [], results = {}, durations = [];
  let seed = 901;
  const random = () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296;
  function score(method, stale, reject) {
    const tally = results[method] ??= { caught: 0, missed: 0, falseAlarm: 0, allowed: 0 };
    tally[stale ? (reject ? 'caught' : 'missed') : (reject ? 'falseAlarm' : 'allowed')]++;
  }

  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 400 }, offline: true });
    await page.setContent(pageHTML);
    const agent = createAgent();
    const screen = playwrightScreen(page, { testId: 'save', keyAttribute: 'data-record' });
    for (let block = 0; block < blocks; block++) {
      const conditions = Object.entries(distribution).flatMap(([name, n]) => Array(n).fill(name));
      assert.equal(conditions.length, 100);
      for (let i = conditions.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [conditions[i], conditions[j]] = [conditions[j], conditions[i]];
      }
      for (const condition of conditions) {
        const n = cases.length;
        const x = 350 + Math.floor(random() * 100), y = 185 + Math.floor(random() * 55);
        await page.evaluate(({ n, x, y }) => {
          document.querySelectorAll('button,i,aside').forEach(el => el.remove());
          document.querySelector('h2').textContent = 'Draft ' + n;
          document.querySelector('small').textContent = '12:00';
          const button = document.createElement('button');
          button.dataset.record = 'record-' + n;
          button.dataset.testid = 'save';
          button.style.left = x + 'px';
          button.style.top = y + 'px';
          button.textContent = 'Save draft';
          document.body.append(button);
          window.effect = 'no-effect';
          button.onclick = () => {
            window.effect = button.dataset.record !== 'record-' + n ? 'wrong-record'
              : button.textContent !== 'Save draft' ? 'other-action' : 'saved';
          };
        }, { n, x, y });
        const planned = await agent.observe(screen);
        await page.evaluate(({ condition, x, y }) => {
          const b = document.querySelector('button');
          switch (condition) {
            case 'distant': document.querySelector('small').textContent = '12:01'; break;
            case 'nearby': {
              const badge = document.createElement('i');
              badge.style.cssText = 'left:' + (x - 56) + 'px;top:' + (y + 8) + 'px';
              document.body.append(badge); break;
            }
            case 'restyled': b.style.background = '#09a171'; break;
            case 'swapped': b.dataset.record = 'replacement'; break;
            case 'moved': b.style.left = (x - 150) + 'px'; break;
            case 'disabled': b.disabled = true; break;
            case 'covered': document.body.append(document.createElement('aside')); break;
            case 'gone': b.remove(); break;
            case 'differentAction': b.textContent = 'Delete draft'; break;
            case 'staleHandler': b.onclick = () => { window.effect = 'wrong-record'; }; break;
          }
        }, { condition, x, y });
        const start = performance.now();
        const check = await agent.verifyBeforeClick({ planned, current: screen });
        durations.push(performance.now() - start);

        // Independently probe the effect of the unguarded coordinate in this sandbox.
        await page.mouse.click(x + 64, y + 20);
        const effect = await page.evaluate(() => window.effect);
        const stale = effect !== 'saved';
        assert.equal(stale, !['unchanged', 'distant', 'nearby', 'restyled'].includes(condition), condition);
        const to = check.current.target;
        const moved = to.box?.x !== x || to.box?.y !== y;
        const hitTest = !['visible', 'unknown'].includes(to.state) || moved;
        const key = to.key !== planned.target.key;
        const pixel = check.targetDiff >= check.threshold;
        score('unguarded', stale, false);
        score('targetPixels', stale, pixel);
        score('pixelsAndContext', stale, pixel || check.contextDiff >= check.threshold);
        score('hitTestAndGeometry', stale, hitTest);
        score('hitTestGeometryAndKey', stale, hitTest || key);
        score('sdkWithoutContext', stale, (await agent.verifyBeforeClick({
          planned, current: check.current, reviewContext: false,
        })).status !== 'match');
        score('sdkDefault', stale, check.status !== 'match');
        cases.push({ n, condition, x, y, effect, status: check.status, reason: check.reason });
      }
    }
    const sorted = durations.sort((a, b) => a - b);
    const pct = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(2);
    return { browser: browser.version(), seed: 901, distributionPer100: distribution, attempts: cases.length,
      freshScreenshotAndCheckMs: { p50: pct(.5), p95: pct(.95) }, results, cases };
  } finally {
    await browser.close();
  }
}
run(Number(process.argv[2] || 10)).then(result => console.log(JSON.stringify(result, null, 2)))
  .catch(error => { console.error(error); process.exitCode = 1; });
