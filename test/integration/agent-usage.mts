// Type-check public declarations as a consumer. Never executed.
import type { Page } from 'playwright';
import type { VideoFrame } from 'node-webcodecs';
import { exactSink } from 'node-webcodecs/mediabunny';
import { createAgent, type Action, type Observation, type StreamItem, type StreamResult } from 'node-webcodecs/agents';
import { playwrightScreen } from 'node-webcodecs/agents/playwright';
import type { InputVideoTrack } from 'mediabunny';

declare const page: Page;
declare const decoded: VideoFrame;
declare const frames: AsyncIterable<StreamItem>;
declare const track: InputVideoTrack;
const sink = await exactSink(track);
const sample = await sink.getSample(0);
if (sample) {
  const frame: VideoFrame = sample.toVideoFrame();
  frame.close();
  sample.close();
}
sink.close();
const agent = createAgent({ directory: 'private-trace', maxWidth: 640 });
const screen = playwrightScreen(page, {
  testId: 'save', keyAttribute: 'data-revision', redactTestIds: ['email'],
});
const planned: Observation = await agent.observe(screen);
const image: Buffer = planned.image();
await agent.observe(image);
await agent.observe(decoded);
const check = await agent.verifyBeforeClick({ planned, current: screen, maxGapUs: 2000000 });
const action: Action = await agent.remember({ id: 'save-1', check, outcome: 'skipped', metadata: { attempt: 1 } });
const html: string = (await agent.replay(action)).toHTML();
const guard: string = await agent.generateRegressionTest(action.id, { kind: 'guard', expected: 'changed' });
const app: string = await agent.generateRegressionTest(action, {
  kind: 'playwright', path: '/review', expect: { testId: 'result', text: 'Saved' },
});
const summary: StreamResult = await agent.observe(frames, {
  mode: 'latest', fps: 4,
  onAudio(chunk) { const samples: Float32Array = chunk.samples; },
  async onFrame(frame, audio) { const timestamp: number = frame.timestamp; },
});
// @ts-expect-error a check already pins the planning observation
await agent.remember({ id: 'ambiguous', planned, check });
// @ts-expect-error a regression needs an independent expected status
await agent.generateRegressionTest(action, { kind: 'guard' });
// @ts-expect-error compressed bytes alone do not identify the planning observation
await agent.verifyBeforeClick({ planned: image, current: screen });
