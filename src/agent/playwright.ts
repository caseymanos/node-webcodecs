/// <reference lib="dom" />
import type { Page } from 'playwright';
import { Box, Capture, digest, Target, textField, timestampUs } from './frame';

export interface PlaywrightScreenOptions {
  /** Playwright test ID of the control being considered. Captures the viewport if omitted. */
  readonly testId?: string;
  /** Attribute on the control that identifies its backing record or revision. */
  readonly keyAttribute?: string;
  /** Require exactly one visible, stable element per mask. Changes abort the capture. */
  readonly redactTestIds?: readonly string[];
}

async function inspect(page: Page, testId: string, keyAttribute?: string): Promise<Target> {
  const found = await page.getByTestId(testId).evaluateAll((nodes, attribute) => {
    if (nodes.length !== 1) return { state: nodes.length ? 'ambiguous' : 'missing' } as const;
    const el = nodes[0];
    const { x, y, width, height } = el.getBoundingClientRect();
    if (!(width > 0 && height > 0)) return { state: 'missing' } as const;
    const box = { x, y, width, height };
    if (x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight) {
      return { box, state: 'offscreen' } as const;
    }
    const cx = x + width / 2, cy = y + height / 2;
    const hit = document.elementFromPoint(cx, cy);
    const style = getComputedStyle(el);
    if (!hit || !el.contains(hit) || style.visibility !== 'visible' || Number(style.opacity) === 0 ||
        (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))) {
      return { box, state: 'obscured' } as const;
    }
    if (el.matches(':disabled') || el.closest('[aria-disabled="true"], [inert]')) {
      return { box, state: 'disabled' } as const;
    }
    const key = attribute ? el.getAttribute(attribute) : undefined;
    if (attribute && !key) return { box, state: 'unknown' } as const;
    return { box, state: 'visible', key, scope: [location.href, performance.timeOrigin] } as const;
  }, keyAttribute);
  // Avoid serializing application record IDs verbatim into traces.
  const key = found.key ? digest(found.key) : undefined;
  const scope = found.scope ? digest(JSON.stringify(found.scope)) : undefined;
  return { testId, state: found.state, box: found.box, key, scope };
}

async function viewport(page: Page): Promise<Target> {
  const scope = await page.evaluate(() => [location.href, performance.timeOrigin]);
  return { scope: digest(JSON.stringify(scope)) };
}

/** Read-only Playwright adapter. Does not scroll, click, or wait for a missing target. */
export function playwrightScreen(page: Page, options: PlaywrightScreenOptions = {}): () => Promise<Capture> {
  const { testId, keyAttribute } = options;
  if (testId !== undefined) textField(testId, 'testId');
  if (keyAttribute !== undefined) {
    if (!testId) throw new TypeError('keyAttribute requires a testId');
    textField(keyAttribute, 'keyAttribute');
  }
  const maskIds = (options.redactTestIds ?? []).map(id => textField(id, 'redactTestId'));
  const mask = maskIds.map(id => page.getByTestId(id));
  async function read() {
    const [target, ...hidden] = await Promise.all([
      testId ? inspect(page, testId, keyAttribute) : viewport(page),
      ...maskIds.map(id => inspect(page, id)),
    ]);
    const redact = hidden.map((t): Box => {
      if (!t?.box || t.state === 'missing' || t.state === 'offscreen' || t.state === 'ambiguous') {
        throw new Error('A required redaction is not fully visible and unique');
      }
      return t.box;
    });
    return { target, redact };
  }
  return async () => {
    const before = await read();
    const timestamp = timestampUs();
    const image = await page.screenshot({ type: 'png', scale: 'css', mask, maskColor: '#000000' });
    const after = await read();
    if (JSON.stringify(before.redact) !== JSON.stringify(after.redact)) {
      throw new Error('Redaction moved during capture');
    }
    const target = JSON.stringify(before.target) === JSON.stringify(after.target)
      ? before.target : { testId, state: 'unstable' as const, box: before.target?.box };
    return { image, timestamp, target, redact: before.redact };
  };
}
