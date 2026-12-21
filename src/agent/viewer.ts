import type { Observation } from './frame';
import type { Replay } from './trace';
import type { DecisionReason } from './verify';

function escape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const explanation: Record<DecisionReason, string> = {
  unchanged: 'The pre-click check found no change to the target.',
  pixels: 'The target looked different at the time of the check.',
  context: 'The surrounding area changed while the target looked the same.',
  identity: 'The same location now points to a different control or record.',
  'identity-unavailable': 'The fresh capture could no longer confirm the original identity.',
  moved: 'The control moved or changed size.',
  document: 'The document or route changed between captures.',
  viewport: 'The captures use different viewports or image sizes.',
  unavailable: 'The control could not be confirmed as available.',
  masked: 'A redaction overlaps the target.',
  'too-old': 'The time between observations exceeded the configured limit.',
  'same-observation': 'The original observation was reused for the check.',
};

/** One offline HTML file. All interactions use CSS. No scripts or network requests. */
export function renderReplay({ action, planned, current, after }: Replay): string {
  const d = action.decision;
  const title = escape(action.label || action.id);
  const box = d?.box ?? planned.target?.box;
  const comparable = (f: Observation) => f.width === planned.width && f.height === planned.height &&
    f.sourceSize.width === planned.sourceSize.width && f.sourceSize.height === planned.sourceSize.height;
  const canZoom = box && [current, after].every(f => !f || comparable(f));
  const first = action.modelInputSha256 ? 'Model input' : 'Planning image';
  const panel = (name: string, frame: Observation) => {
    const { width, height, target } = frame;
    const rect = box && comparable(frame) ? box : undefined;
    const outline = rect
      ? `<i style="left:${100 * rect.x / width}%;top:${100 * rect.y / height}%;width:${100 * rect.width / width}%;height:${100 * rect.height / height}%"></i>`
      : '';
    const offset = (frame.timestamp - planned.timestamp) / 1000;
    // Scale the existing image and its outline together. No second embedded copy.
    let focus = '';
    if (rect) {
      const w = Math.min(width, Math.max(240, rect.width * 2));
      const h = Math.min(height, Math.max(110, rect.height * 2.5));
      const x = Math.max(0, Math.min(width - w, rect.x + (rect.width - w) / 2));
      const y = Math.max(0, Math.min(height - h, rect.y + (rect.height - h) / 2));
      focus = `--ratio:${w / h};--w:${100 * width / w}%;--x:${-100 * x / w}%;--y:${-100 * y / h}%`;
    }
    const key = target?.key;
    const identity = key && planned.target?.key
      ? key === planned.target.key ? 'Same record key' : 'Different record key' : undefined;
    const detail = name === first
      ? (target?.testId ? 'Control · ' + target.testId : 'Recorded input')
      : [frame.sha256 === planned.sha256 ? 'Identical image' : 'Different image',
        target?.state && target.state !== 'visible' ? target.state : identity].filter(Boolean).join(' · ');
    return `<figure>
      <figcaption><strong>${name}</strong><span>+${offset} ms</span></figcaption>
      <div class="shot" style="${focus}"><div class="image"><img src="data:${frame.mimeType};base64,${frame.image().toString('base64')}" alt="${name}">${outline}</div></div>
      <div class="note">${escape(detail)}</div>
      <small>${width} × ${height} &nbsp;·&nbsp; ${frame.timestamp} µs</small>
      <details><summary>SHA-256</summary><code>${frame.sha256}</code></details>
    </figure>`;
  };
  const pct = (f?: number) => f === undefined ? 'unavailable' : (100 * f).toFixed(2) + '%';
  const expected = action.regression?.kind === 'playwright' ? action.regression.expect.text : undefined;
  const fields = [...(expected === undefined ? [] : [['Expected', expected]]),
    ...Object.entries(action.metadata ?? {})];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">
<title>${title} · Action replay</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:clamp(18px,3.5vw,72px);max-width:1800px;color:#183332;background:#f6f7f4;font:16px/1.5 system-ui;overflow-wrap:anywhere}
header{border-top:4px solid #206756;padding-top:18px}h1{font-size:clamp(26px,3vw,44px);letter-spacing:-.035em;line-height:1.15;margin:.4em 0}
small,code,span,summary,dt{color:#46625f}header small{letter-spacing:.12em;font-weight:bold}strong{font-weight:600}
header p{margin:6px 0}.failed{color:#aa3124}.skipped{color:#84502c}
dl{display:flex;flex-wrap:wrap;gap:12px 36px;margin:20px 0}dt{text-transform:uppercase;font-size:12px;font-weight:600;letter-spacing:.08em}
dd{margin:2px 0 0;font-weight:500;white-space:pre-wrap}
header{margin-bottom:18px}
main{margin-top:12px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(350px,100%),1fr));gap:16px}
figure{margin:0;min-width:0;background:#fff;border:1px solid #d5ddda;padding:16px;border-radius:10px}
figcaption{display:flex;justify-content:space-between;gap:8px;font-variant-numeric:tabular-nums}
.shot{position:relative;overflow:hidden;margin:14px 0}.image{position:relative}img{display:block;width:100%}
i{position:absolute;outline:2px solid #eb5628;box-shadow:0 0 0 3px #fff}
.controls{display:flex;flex-wrap:wrap;gap:8px 18px}.controls:has(#target:not(:checked))~main i{display:none}
.controls:has(#zoom:checked)~main{display:block}.controls:has(#zoom:checked)~main figure{margin-bottom:16px}
.controls:has(#focus:checked)~main .shot{aspect-ratio:var(--ratio)}
.controls:has(#focus:checked)~main .image{width:var(--w);position:absolute;top:var(--y);left:var(--x)}
input{accent-color:#206756;margin:0 6px 0 0}label{display:inline-flex;align-items:center;cursor:pointer}
details{margin-top:22px}figure details{font-size:13px;margin-top:3px}summary{cursor:pointer}
.note{font-size:14px;font-weight:550;margin-bottom:3px}code{font-size:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body>
<header><small>ACTION REPLAY &nbsp;·&nbsp; <span class="${escape(action.outcome)}">${escape(action.outcome.toUpperCase())}</span></small>
<h1>${title}</h1>
${d ? `<p><strong>${escape(d.status.toUpperCase())} &nbsp;·&nbsp; ${escape(explanation[d.reason])}</strong></p>
<p><span>Changed pixels &nbsp; Target ${pct(d.targetDiff)} &nbsp; Wider view ${pct(d.contextDiff)} &nbsp; Threshold ${pct(d.threshold)}</span></p>` : ''}
${action.outcome === 'unknown' ? '<p>The outcome is unknown. Check the application before retrying.</p>' : ''}
</header>
${fields.length ? '<dl>' + fields.map(([k, v]) => `<div><dt>${escape(String(k))}</dt><dd>${escape(String(v))}</dd></div>`).join('') + '</dl>' : ''}
<div class="controls">
${box ? '<label><input type="checkbox" id="target" checked>Original target</label>' : ''}
${canZoom ? '<label><input type="checkbox" id="focus">Zoom to target</label>' : ''}
<label><input type="checkbox" id="zoom">Single column</label></div>
<main>${panel(first, planned)}${current ? panel('Pre-click check', current) : ''}${after ? panel('Outcome', after) : ''}</main>
<details><summary>Action metadata</summary><pre>${escape(JSON.stringify(action, null, 2))}</pre></details></body></html>`;
}
