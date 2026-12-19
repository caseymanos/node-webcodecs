// node examples/agent-sdk/from-recording.mjs recording.mp4 markers.json new-folder
// Reconstruct what was visible on the recording clock. No browser or model required.
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ALL_FORMATS, FilePathSource, Input } from 'mediabunny';
import { exactSink } from 'node-webcodecs/mediabunny';
import { createAgent } from 'node-webcodecs/agents';
import reviewTool from './review.cjs';

const [file, markers, destination] = process.argv.slice(2);
if (!destination) throw Error('Supply recording.mp4 markers.json new-directory');
const { actions, redact = [] } = JSON.parse(await readFile(markers, 'utf8'));
if (!Array.isArray(actions) || !actions.length) throw Error('Expected at least one action');
const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(file) });
let sink;
try {
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw Error('Missing video track');
  const start = await track.getFirstTimestamp(), end = await track.computeDuration();
  const ids = new Set();
  for (const { id, planned, current, after, box } of actions) {
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw Error('Use unique action IDs');
    ids.add(id);
    const times = [planned, ...[current, after].filter(t => t !== undefined)];
    if (times.some((t, i) => !Number.isFinite(t) || t < start || t >= end || (i > 0 && t < times[i-1]))) {
      throw Error('Use ordered marker times within the video timeline for ' + id);
    }
    if (current !== undefined && !box) throw Error('A pre-click timestamp requires the planned box');
  }
  sink = await exactSink(track);
  const directory = join(destination, 'trace');
  const agent = createAgent({ directory, redact });
  await mkdir(destination, { mode: 0o700 });
  async function frameAt(seconds, box) {
    const sample = await sink.getSample(seconds);
    if (!sample) throw Error('Missing frame at ' + seconds);
    let frame;
    try {
      frame = sample.toVideoFrame();
      return await agent.observe({ image: frame, target: box ? { box } : undefined });
    } finally {
      frame?.close();
      sample.close();
    }
  }

  for (const marker of actions) {
    const { id, label, outcome, regression, box } = marker;
    const planned = await frameAt(marker.planned, box);
    let check;
    if (marker.current !== undefined) {
      const current = await frameAt(marker.current);
      // Two probes can select the very same video frame. There is no fresh observation then.
      check = await agent.verifyBeforeClick({
        planned, current: current.timestamp === planned.timestamp ? planned : current,
      });
    }
    const after = marker.after === undefined ? undefined : await frameAt(marker.after);
    await agent.remember({
      id, label, outcome, regression, after, ...(check ? { check } : { planned }),
      metadata: { source: 'Video reconstruction', plannedSeconds: marker.planned,
        preClickSeconds: marker.current ?? null, outcomeSeconds: marker.after ?? null },
    });
  }
  console.log(await reviewTool.review(directory, join(destination, 'review'), { tests: true }));
} finally {
  sink?.close();
  input.dispose();
}
