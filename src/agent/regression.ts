import { textField, Observation } from './frame';
import type { Replay } from './trace';
import type { Verdict } from './verify';

export type Regression =
  | {
      /** Offline decision regression. Includes both image payloads. */
      readonly kind: 'guard';
      readonly expected: Verdict;
    }
  | {
      /** A Playwright test for an isolated fixture on the test runner's baseURL. */
      readonly kind: 'playwright';
      readonly path: string;
      /** Optional preparatory clicks, then the recorded target. All are data-testid values. */
      readonly setup?: readonly string[];
      readonly click?: string;
      readonly expect: { readonly testId: string; readonly text: string };
    };

export function validateRegression(spec: Regression, checked: boolean): Regression {
  if (spec.kind === 'guard') {
    if (!checked) throw new Error('Guard tests require a recorded click check');
    if (!['match', 'changed', 'review'].includes(spec.expected)) throw new TypeError('Invalid expected verdict');
    return Object.freeze({ kind: 'guard', expected: spec.expected });
  }
  if (spec.kind !== 'playwright') throw new TypeError('Expected a guard or playwright regression');
  const path = textField(spec.path, 'path', 2048);
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\u0000-\u001f]/.test(path)) {
    throw new TypeError('Expected a root-relative test fixture path');
  }
  if (spec.setup !== undefined && (!Array.isArray(spec.setup) || spec.setup.length > 64)) {
    throw new TypeError('Expected at most 64 setup test IDs');
  }
  if (typeof spec.expect?.text !== 'string' || spec.expect.text.length > 4096) {
    throw new TypeError('Provide expected text independently of the recording');
  }
  return Object.freeze({
    kind: 'playwright', path,
    setup: Object.freeze((spec.setup ?? []).map(id => textField(id, 'setup test ID'))),
    click: spec.click === undefined ? undefined : textField(spec.click, 'click test ID'),
    expect: Object.freeze({ testId: textField(spec.expect.testId, 'expect test ID'), text: spec.expect.text }),
  });
}

function fixture(frame: Observation, image: number) {
  return {
    image, timestamp: frame.timestamp,
    target: frame.target, redact: frame.redactions, sourceSize: frame.sourceSize,
  };
}

// All application-supplied values are data literals. Never interpolate them into executable code.
export function generate(replay: Replay, spec = replay.action.regression): string {
  const { action, planned, current } = replay;
  if (!spec) throw new TypeError('Provide an independent regression expectation');
  const test = validateRegression(spec, !!action.decision);
  const title = JSON.stringify(action.label ?? action.id);
  if (test.kind === 'playwright') {
    const click = test.click ?? planned.target?.testId;
    if (!click) throw new TypeError('Provide a click test ID or record a Playwright target');
    const steps = JSON.stringify([...(test.setup ?? []), click]);
    return `// Run with Playwright against a disposable test fixture. This test performs clicks.
// Planning image SHA-256: ${planned.sha256}
const { test, expect } = require('playwright/test');

test(${title}, async ({ page, baseURL }) => {
  if (!baseURL) throw new Error('Set use.baseURL to your test fixture');
  await page.goto(${JSON.stringify(test.path)});
  for (const id of ${steps}) {
    await page.getByTestId(id).click();
  }
  await expect(page.getByTestId(${JSON.stringify(test.expect.testId)})).toHaveText(${JSON.stringify(test.expect.text)});
});
`;
  }

  const d = action.decision!;
  const images = [planned.image().toString('base64')];
  if (planned.sha256 !== current!.sha256) images.push(current!.image().toString('base64'));
  const options = { box: d.box, threshold: d.threshold, reviewContext: d.reviewContext, maxGapUs: d.maxGapUs };
  return `// Offline fixture. Contains recorded images. Run with node --test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAgent } = require('node-webcodecs/agents');

test(${title}, async () => {
  const agent = createAgent();
  const images = ${JSON.stringify(images)};
  const read = f => agent.observe({ ...f, image: Buffer.from(images[f.image], 'base64') });
  const planned = await read(${JSON.stringify(fixture(planned, 0))});
  const current = ${d.reason === 'same-observation' ? 'planned' : 'await read(' + JSON.stringify(fixture(current!, images.length - 1)) + ')'};
  const result = await agent.verifyBeforeClick({ planned, current, ...${JSON.stringify(options)} });
  assert.equal(result.status, ${JSON.stringify(test.expected)}, result.reason);
});
`;
}
