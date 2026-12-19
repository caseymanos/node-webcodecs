'use strict';
// Import operator-supplied local screenshots without access to the live application.
const { createReadStream } = require('node:fs');
const { mkdir, readFile, realpath, rm, stat, writeFile } = require('node:fs/promises');
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { createInterface } = require('node:readline');
const { createAgent } = require('node-webcodecs/agents');

function fields(data, allowed, kind) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Expected a ' + kind + ' object');
  const keys = allowed.split(' ');
  if (Object.keys(data).some(k => !keys.includes(k))) throw Error('Unexpected field in ' + kind);
}

async function capture(agent, root, input) {
  fields(input, 'file timestamp target redact sourceSize', 'capture');
  const { file, timestamp, target, redact, sourceSize } = input;
  if (typeof file !== 'string' || isAbsolute(file) || /^[a-z][\w+.-]*:/i.test(file) ||
      !/\.(?:png|jpe?g)$/i.test(file)) {
    throw Error('Expected a relative PNG or JPEG filename');
  }
  if (!Number.isSafeInteger(timestamp)) throw Error('Each capture needs an integer timestamp in microseconds');
  if (target !== undefined) fields(target, 'box key scope testId state', 'target');
  if (redact !== undefined && !Array.isArray(redact)) throw Error('Expected an array of masks');
  const path = await realpath(resolve(root, file));
  const local = relative(root, path);
  if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local) || !(await stat(path)).isFile()) {
    throw Error('Image must be a regular file inside the log directory');
  }
  return agent.observe({ image: await readFile(path), timestamp, target, redact, sourceSize });
}

async function record(agent, root, input) {
  fields(input, 'id label planned current after box maxGapUs threshold reviewContext outcome regression metadata modelInputSha256', 'log entry');
  const { id, label, metadata, outcome, regression, modelInputSha256, box, maxGapUs, threshold, reviewContext } = input;
  const planned = await capture(agent, root, input.planned);
  let check;
  if (input.current !== undefined) {
    const current = input.current === 'planned' ? planned : await capture(agent, root, input.current);
    if (current !== planned && current.timestamp <= planned.timestamp) {
      throw Error('Use a later pre-click timestamp or current="planned" for a reused observation');
    }
    check = await agent.verifyBeforeClick({ planned, current, box, maxGapUs, threshold, reviewContext });
  } else if ([box, maxGapUs, threshold, reviewContext].some(value => value !== undefined)) {
    throw Error('Check options require a current capture');
  }
  const after = input.after === undefined ? undefined : await capture(agent, root, input.after);
  return agent.remember({
    id, label, metadata, outcome, regression, after, modelInputSha256, ...(check ? { check } : { planned }),
  });
}

async function importLog(source, destination, options = {}) {
  const file = await realpath(source);
  if (!(await stat(file)).isFile()) throw Error('Expected a JSON Lines file');
  const directory = join(destination, 'trace');
  const agent = createAgent({ directory });
  const images = new Set();
  const summary = {
    actions: 0, repeatedPlanningImages: 0, verifiedModelInputs: 0, expectations: 0,
    checks: { match: 0, changed: 0, review: 0, absent: 0 },
    outcomes: { succeeded: 0, failed: 0, skipped: 0, unknown: 0 },
  };
  // Claim a new private folder before writing anything. Never replace an existing run.
  await mkdir(destination, { mode: 0o700 });
  try {
    const stream = createReadStream(file, { encoding: 'utf8' });
    try {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      let line = 0;
      for await (const text of lines) {
        line++;
        if (!text.trim()) continue;
        try {
          let data;
          try { data = JSON.parse(text); } catch { throw Error('Invalid JSON'); }
          const action = await record(agent, dirname(file), data);
          summary.actions++;
          summary.outcomes[action.outcome]++;
          summary.checks[action.decision?.status ?? 'absent']++;
          if (action.modelInputSha256) summary.verifiedModelInputs++;
          if (action.regression) summary.expectations++;
          if (images.has(action.planned.sha256)) summary.repeatedPlanningImages++;
          images.add(action.planned.sha256);
        } catch (error) {
          throw Error('Log line ' + line + ': ' + error.message, { cause: error });
        }
      }
    } finally {
      stream.destroy();
    }
    if (!summary.actions) throw Error('No actions in log');
    const index = await require('./review.cjs').review(directory, join(destination, 'review'), options);
    await writeFile(join(destination, 'summary.json'), JSON.stringify(summary, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' });
    return index;
  } catch (error) {
    // Only the newly created run belongs to this import. Discard partial evidence on failure.
    await rm(destination, { recursive: true, force: true });
    throw error;
  }
}

module.exports = { importLog };
