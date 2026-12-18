// node examples/agent-memory.mjs recording.mp4 new-directory draft=1.2 preview=3.7
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exactSink } from 'node-webcodecs/mediabunny';
import { ScreenMemory } from 'node-webcodecs/agents';
import { ALL_FORMATS, FilePathSource, Input, VideoSampleSink } from 'mediabunny';

const [file, directory, ...args] = process.argv.slice(2);
if (!directory) throw Error('Expected recording.mp4 new-directory [action=seconds ...]');
const ids = new Set();
const markers = args.map(arg => {
  const [id, time, ...extra] = arg.split('=');
  if (!id || ids.has(id) || !time || extra.length || !Number.isFinite(Number(time))) {
    throw Error('Use unique action=seconds markers');
  }
  ids.add(id);
  return { id, time: Number(time) };
}).sort((a, b) => a.time - b.time);

const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource(file) });
let replay;
try {
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw Error('No video track');
  const start = await track.getFirstTimestamp(), end = await track.computeDuration();
  if (markers.some(m => m.time < start || m.time >= end)) throw Error('Marker outside timeline');
  const ambient = new VideoSampleSink(track);
  if (markers.length) replay = await exactSink(track);
  const memory = new ScreenMemory();
  const manifest = [];
  await mkdir(directory, { mode: 0o700 });

  async function capture(time, id) {
    const sample = await (id ? replay : ambient).getSample(time);
    if (!sample) throw Error('Missing frame at ' + time);
    try {
      const frame = sample.toVideoFrame();
      try {
        const snapshot = await memory.record(frame, id);
        if (!snapshot) return;
        const { data, ...meta } = snapshot;
        const name = String(manifest.length).padStart(6, '0') + (id ? '.png' : '.jpg');
        await writeFile(join(directory, name), data, { flag: 'wx', mode: 0o600 });
        manifest.push({ ...meta, requestedSeconds: time, name, bytes: data.length,
          sha256: createHash('sha256').update(data).digest('hex') });
      } finally { frame.close(); }
    } finally { sample.close(); }
  }

  let next = 0;
  for (let time = start; time < end; time += 0.25) {
    while (next < markers.length && markers[next].time <= time) {
      const marker = markers[next++];
      await capture(marker.time, marker.id);
    }
    await capture(time);
  }
  for (const marker of markers.slice(next)) await capture(marker.time, marker.id);
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2), {
    flag: 'wx', mode: 0o600,
  });
  console.log('Saved', manifest.length, 'screens including', markers.length, 'actions');
} finally {
  replay?.close();
  input.dispose();
}
