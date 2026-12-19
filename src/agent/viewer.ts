import type { Observation } from './frame';
import type { Replay } from './trace';

function escape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A single offline HTML file, with no scripts, requests, or executable recording data. */
export function renderReplay({ action, planned, current, after }: Replay): string {
  const d = action.decision;
  const title = escape(action.label || action.id);
  const panel = (name: string, frame: Observation) => {
    const box = d?.box ?? planned.target?.box;
    const comparable = frame.width === planned.width && frame.height === planned.height;
    const outline = box && comparable
      ? `<i style="left:${100 * box.x / frame.width}%;top:${100 * box.y / frame.height}%;width:${100 * box.width / frame.width}%;height:${100 * box.height / frame.height}%"></i>`
      : '';
    const offset = (frame.timestamp - planned.timestamp) / 1000;
    return `<figure>
      <figcaption><strong>${name}</strong><span>+${offset} ms</span></figcaption>
      <div><img src="data:${frame.mimeType};base64,${frame.image().toString('base64')}" alt="${name}">${outline}</div>
      <small>${frame.width} × ${frame.height} &nbsp;·&nbsp; ${frame.timestamp} µs &nbsp;·&nbsp; SHA-256</small>
      <code>${frame.sha256}</code>
    </figure>`;
  };
  const pct = (f?: number) => f === undefined ? 'unavailable' : (100 * f).toFixed(2) + '%';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'">
<title>${title} · Action replay</title>
<style>
*{box-sizing:border-box}body{margin:0 auto;padding:4vw;max-width:1800px;color:#183332;background:#f6f7f4;font:16px/1.55 system-ui}
header{border-top:4px solid #206756;padding-top:18px;overflow-wrap:anywhere}h1{font-size:clamp(26px,3vw,44px);letter-spacing:-.035em;line-height:1.15;margin:.5em 0}
small,code,span{color:#46625f}header small{letter-spacing:.12em;font-weight:bold}strong{font-weight:600}
main{margin-top:16px;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(385px,100%),1fr));gap:16px}
figure{margin:0;min-width:0;background:#fff;border:1px solid #d5ddda;padding:16px;border-radius:10px}
figcaption{display:flex;justify-content:space-between;gap:8px}div{position:relative;margin:16px 0}img{display:block;width:100%}
i{position:absolute;outline:2px solid #eb5628;box-shadow:0 0 0 3px #fff}code{display:block;overflow-wrap:anywhere;font-size:12px}
#target:not(:checked)~main i{display:none}#zoom:checked~main{display:block}#zoom:checked~main figure{margin-bottom:16px}
input{accent-color:#206756}label{margin-right:16px}details{margin-top:24px}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body>
<header><small>ACTION REPLAY &nbsp;·&nbsp; ${escape(action.outcome.toUpperCase())}</small><h1>${title}</h1>
${d ? `<p><strong>${escape(d.status)} · ${escape(d.reason)}</strong> &nbsp; Target change ${pct(d.targetDiff)} &nbsp; Wider view ${pct(d.contextDiff)}</p>` : ''}
</header>
<input type="checkbox" id="target" checked><label for="target">Original target</label>
<input type="checkbox" id="zoom"><label for="zoom">Single column</label>
<main>${panel('Model input', planned)}${current ? panel('Pre-click check', current) : ''}${after ? panel('Outcome', after) : ''}</main>
<details><summary>Action metadata</summary><pre>${escape(JSON.stringify(action, null, 2))}</pre></details></body></html>`;
}
