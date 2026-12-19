#!/usr/bin/env node
'use strict';
// Create a private, portable investigation folder. Never launch a model, browser or test.
const { mkdir, writeFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { createAgent } = require('node-webcodecs/agents');

function escape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function index(rows) {
  const n = status => rows.filter(r => r.action.outcome === status).length;
  const repeated = rows.filter(r => r.prior).length;
  const table = rows.map(({ name, action: a, replay, prior, test }) => {
    const d = a.decision;
    return `<tr class="${escape(a.outcome)}">
      <td data-label="Step">${name}</td>
      <td data-label="Action"><div><a href="${replay}">${escape(a.label || a.id)}</a><small>${a.planned.timestamp} µs</small></div></td>
      <td data-label="Planning image"><div>${prior ? 'Same image as <a href="' + prior.replay + '">' + prior.name + '</a>' : 'First occurrence'}</div></td>
      <td data-label="Pre-click check">${d ? escape(d.status + ' · ' + d.reason) : '—'}</td>
      <td data-label="Outcome"><b>${escape(a.outcome)}</b></td>
      <td data-label="Test">${test ? '<a href="' + test + '" download>' + escape(a.regression.kind) + '</a>' : '—'}</td>
    </tr>`;
  }).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>Action history</title>
<style>
*{box-sizing:border-box}body{margin:auto;max-width:1460px;padding:clamp(20px,4vw,70px);font:16px/1.5 system-ui;color:#183332;background:#f6f7f4}
header{border-top:4px solid #206756;padding-top:18px}h1{margin:0;font-size:clamp(28px,4vw,48px);letter-spacing:-.04em}
p{max-width:80ch}small{display:block;color:#4d6362;font-variant-numeric:tabular-nums}a{color:#175d50;text-underline-offset:3px}
a:hover,a:focus-visible{color:#a42e1f}section{margin-top:16px;overflow:auto}
table{width:100%;text-align:left;border-collapse:collapse;background:#fff}th,td{padding:14px;border-bottom:1px solid #d5ddda}
th{font-size:13px;background:#edf2f0}td:nth-child(2){min-width:170px;overflow-wrap:anywhere}
td:nth-child(2) a{font-weight:600}td:first-child{color:#4d6362}.failed b{color:#aa3124}.skipped b{color:#84502c}
label{cursor:pointer}input{accent-color:#206756}#open:checked~section .succeeded{display:none}
@media(max-width:920px){
 table,tbody,tr{display:block;background:transparent}thead{position:absolute;clip-path:inset(100%);width:1px;height:1px;overflow:hidden}
 tr{margin-bottom:14px;padding:12px 16px;background:white;border:1px solid #d5ddda;border-radius:10px}
 td{display:grid;grid-template-columns:minmax(92px,34%) 1fr;gap:10px;border:none;padding:5px 0;overflow-wrap:anywhere}
 td:before{content:attr(data-label);font-size:13px;font-weight:600;color:#46625f;padding-top:2px}
}
</style></head><body>
<header><h1>Action history</h1><p>${rows.length} recorded &nbsp;·&nbsp; ${n('failed')} failed &nbsp;·&nbsp; ${n('skipped')} skipped &nbsp;·&nbsp; ${n('unknown')} unknown &nbsp;·&nbsp; ${repeated} repeated input${repeated === 1 ? '' : 's'}</p></header>
<p>Open an action to inspect the original images. Repeated inputs have identical image bytes. The page state, target identity and instructions can still differ.</p>
<input id="open" type="checkbox"> <label for="open">Hide successes</label>
<section><table><thead><tr><th>Step</th><th>Action</th><th>Planning image</th><th>Pre-click check</th><th>Outcome</th><th>Test</th></tr></thead><tbody>${table}</tbody></table></section>
${rows.some(row => row.test) ? '<p>Review generated tests before running them. Browser tests click controls and require a disposable fixture.</p>' : ''}
</body></html>`;
}

async function review(directory, destination, { tests = false } = {}) {
  if (!directory || !destination) throw Error('Usage: webcodecs-replay <trace-directory> <new-review-directory> [--tests]');
  const archive = createAgent({ directory });
  const actions = await archive.actions();
  if (!actions.length) throw Error('No recorded actions in ' + directory);
  const out = resolve(destination);
  await mkdir(out, { mode: 0o700 });
  const save = (name, data) => writeFile(join(out, name), data, { mode: 0o600, flag: 'wx' });
  const first = new Map(), rows = [];
  for (const [i, action] of actions.entries()) {
    const name = String(i + 1).padStart(3, '0');
    const replay = name + '.html';
    const hash = action.planned.sha256;
    const row = { name, action, replay, prior: first.get(hash) };
    if (!row.prior) first.set(hash, row);
    await save(replay, (await archive.replay(action)).toHTML());
    if (tests && action.regression) {
      row.test = name + (action.regression.kind === 'guard' ? '.test.cjs' : '.spec.cjs');
      await save(row.test, await archive.generateRegressionTest(action));
    }
    rows.push(row);
  }
  await save('index.html', index(rows));
  return join(out, 'index.html');
}

module.exports = { review };
if (require.main === module) {
  const args = process.argv.slice(2);
  const importMode = args[0] === '--from-log';
  const [source, destination, option, ...rest] = importMode ? args.slice(1) : args;
  if (!source || !destination || source === '--help' || rest.length || (option && option !== '--tests')) {
    console.log('Usage: webcodecs-replay <trace-directory> <new-review-directory> [--tests]');
    console.log('       webcodecs-replay --from-log <actions.jsonl> <new-run-directory> [--tests]');
    if (source !== '--help') process.exitCode = 1;
  } else {
    const run = importMode ? require('./from-log.cjs').importLog : review;
    run(source, destination, { tests: option === '--tests' }).then(console.log)
      .catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}
