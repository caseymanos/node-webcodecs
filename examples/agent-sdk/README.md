# Inspect a computer-use failure

When a model selects a control and the application changes before execution, the last screenshot can hide the reason. Keep three pieces of evidence together. Save the exact image used for planning, a fresh view of the target and the observed outcome. A small trace can tell you which step to investigate without repeating the action.

The five operations are available from `node-webcodecs/agents`. All are local and asynchronous. Your application owns inference, policy, clicks and confirmation.

| Operation | What it does |
| --- | --- |
| `agent.observe(source)` | Returns a planning image, its SHA-256 digest, dimensions, capture time and optional target. Accepts a single capture or an asynchronous stream. |
| `agent.verifyBeforeClick({ planned, current, box? })` | Captures or accepts a fresh image and returns `match`, `changed` or `review`, with a reason. It performs no input. |
| `agent.remember({ id, planned, … })` or `agent.remember({ id, check, … })` | Records one action. A check already contains both images. Include `after`, `outcome` and any independently known test expectation. |
| `agent.replay(idOrAction)` | Loads the original images and metadata, checks their digests and provides `toHTML()` for offline review. |
| `agent.generateRegressionTest(idOrAction, expectation?)` | Returns reviewable test source using an explicit expectation. The SDK never runs that source. |

## Try existing screenshots first

The [sample](sample/actions.jsonl) contains two decisions from a local draft editor. Both used the same planning image. One targeted a different record by the time of the proposed click. The other kept its original target and saved the wrong draft anyway.

In a built checkout, run the following commands without a browser, model or account. For the initial build, see [Run the browser demo](#run-the-browser-demo).

```sh
npm run review:agents -- --from-log examples/agent-sdk/sample/actions.jsonl ./draft-run --tests
node --test ./draft-run/review/001.test.cjs
```

Open `draft-run/review/index.html` for the timeline. Inspect `draft-run/summary.json` for counts of repeated planning images, verified model-input hashes, decisions and reported outcomes. Reopen `draft-run/trace` with `createAgent({ directory: './draft-run/trace' })`. Each import needs a new destination. With the package installed in a project, use `npx webcodecs-replay --from-log actions.jsonl ./new-run --tests`.

Use one JSON object per line. This example assumes a 580 × 365 viewport and an existing `draft.png` alongside the log.

```jsonl
{"id":"plan","planned":{"file":"draft.png","timestamp":0}}
{"id":"save","planned":{"file":"draft.png","timestamp":1000,"target":{"key":"draft-a"}},"current":{"file":"draft.png","timestamp":2000,"target":{"key":"draft-b"}},"box":{"x":410,"y":247,"width":117,"height":41},"outcome":"skipped","regression":{"kind":"guard","expected":"changed"}}
```

- Each action requires a unique `id` and a `planned` capture. Omit `current` if you have no pre-click evidence. Use `"current":"planned"` to mark a reused observation for review. Otherwise supply a strictly later capture. The importer recomputes the check offline. It cannot establish what policy ran at execution time.
- Each capture requires a relative PNG or JPEG `file` inside the log directory and an integer `timestamp` in microseconds on a shared clock. You can add `sourceSize`, `target` and `redact` as with `observe`. Image bytes can be reused by separate captures. Supply opaque keys. The importer stores supplied keys verbatim.
- Checks need a rectangle in planning-image pixels. Supply the action's `box` or `planned.target.box`. Optional check settings are `threshold`, `reviewContext` and `maxGapUs`. For a result, include an `after` capture or application-reported `outcome`, or both.
- The other optional action fields are `label`, `metadata`, `modelInputSha256` and `regression`. Preserve the measured request checksum only when available. Masking changes image bytes. The importer rejects a checksum that no longer matches.
- Use trusted local logs. The importer reads images and writes sensitive traces, HTML and, with `--tests`, source for explicit expectations. It never runs tests or repeats the recorded actions. An invalid entry aborts the import, reports its line number and removes the partial output.

## Run the browser demo

From this checkout, install the [native prerequisites](../../README.md#requirements) and build once.

```sh
npm ci
npm run build
npx playwright install --only-shell chromium
npm run demo:agents
```

The demo serves [a local draft editor](fixture.html) on a temporary loopback port. It uses Chromium, needs no account or API key, prints a new output directory and closes the server. Set `CHROME` to an existing compatible executable if needed. Pass `npm run demo:agents -- ./example-run` to specify a new directory.

- In [the first case](demo.cjs), a recycled Save button refers to another draft. The pixels are identical. The record key changes. The demo skips the click and runs an offline test against the two captured observations.
- In the second, a stable button saves the wrong record. The demo clicks only in the local fixture, records the result, reopens the trace and generates a Playwright test. The same test must fail with the wrong confirmation on the broken fixture and pass on the fixed fixture.

Open `stale-target.html` or `wrong-draft.html` directly. Each is a single file with the original images, a target overlay, a zoom control and expandable metadata. `broken.txt` and `fixed.txt` show the assertion before and after the fixture change. `result.json` includes image checksums and both outcomes.

## Pick the smallest integration

The package needs the native bindings. Use this built checkout or its local tarball until a release includes the SDK. Existing users of the root WebCodecs API need no new peer dependencies.

| Input or task | Additional packages |
| --- | --- |
| Complete PNG/JPEG images, unmodified, including streams and replay | None |
| Encode a `VideoFrame`, resize input or apply masks | `sharp` |
| Capture a Playwright page or run a generated browser spec | `playwright` and a compatible browser |
| Import a local recording through `exactSink` | `mediabunny` and `sharp` |

ES modules and CommonJS use the same entry points. TypeScript consumers can use `moduleResolution: "NodeNext"` or `"Bundler"` with Node types. The Playwright subpath imports browser types separately.

**TypeScript 5.9 with Mediabunny 1.66.7** can report duplicate `ImageBufferSource` declarations when the TypeScript DOM library and Mediabunny's older WebCodecs definitions load together. If your project has this combination, add the following override to the root `package.json` of the consuming npm project and run `npm install`. The SDK's own development override does not propagate to installed projects.

```json
{
  "overrides": { "@types/dom-webcodecs": "0.1.19" }
}
```

The [strict consumer check](../../test/integration/agent-usage.mts) loads the root package, SDK, Playwright and Mediabunny types together without skipping library checks. Run `npm run test:agents:types` in a built checkout.

### Attach to an existing planner

This example expects a caller-supplied `page` and `plan`. The application already knows the candidate control. For a coordinate-only planner, capture the viewport with `playwrightScreen(page)` and supply the returned rectangle explicitly as `box`.

```js
import { createHash } from 'node:crypto';
import { createAgent } from 'node-webcodecs/agents';
import { playwrightScreen } from 'node-webcodecs/agents/playwright';

const agent = createAgent({ directory: './run-01' });
const screen = playwrightScreen(page, {
  testId: 'save',
  keyAttribute: 'data-record', // application-owned row ID plus revision
  redactTestIds: ['private-email'],
});

const planned = await agent.observe(screen);
const bytes = planned.image();
const modelInputSha256 = createHash('sha256').update(bytes).digest('hex');
const proposal = await plan(bytes, planned.mimeType);

const check = await agent.verifyBeforeClick({
  planned,
  current: screen,
  maxGapUs: 2_000_000,
});

if (check.status !== 'match') {
  const action = await agent.remember({
    id: 'draft-17', label: 'Save the current draft',
    check, modelInputSha256, outcome: 'skipped',
    metadata: { proposed: proposal.label, executed: false },
  });
  const replay = await agent.replay(action);
  console.log(check.reason, replay.planned.sha256);
}
```

For a dispatched action, capture the resulting screen separately with `const after = await agent.observe(screen)`. Supply `check`, `after` and the application-confirmed outcome to `remember`. Use `unknown` when you cannot confirm the effect. A failed or missing confirmation can follow a successful write. Check the app or service before retrying.

**What counts as the model input?** Pass `planned.image()` unchanged to the model. It returns a defensive copy. Compute `modelInputSha256` over the image bytes at the outgoing request boundary, after any transforms. A mismatch rejects the record. This catches integration mistakes. It cannot prove what an external service received or how it processed the request. If you have only a video reconstruction, omit the claim. The viewer then says “Planning image”.

### Understand a check

`planned` must be a live or replayed observation. `current` can be a new observation, a screen input or an async capture function. A function lets the SDK capture immediately before the proposed action. Avoid reusing the same observation. The full check contains immutable `planned` and `current` observations and the measurements below.

| Status | Signals | Suggested policy |
| --- | --- | --- |
| `match` | No configured signal tripped | Recheck application preconditions and authorization at execution. |
| `changed` | Different key or test ID, movement, or target pixel change | Discard the proposal and plan against the current state. |
| `review` | Context change, stale timing, different document or viewport, reused observation, masked or unavailable target, lost identity | Resolve the uncertainty or obtain a new observation. |

- The adapter samples a unique, on-screen test ID before and after a CSS-pixel screenshot. It checks center hit testing, visibility, disabled state and movement. It fingerprints the document URL and time origin. A key attribute is hashed locally. Use a stable, app-owned identifier that changes when the record or revision changes. A test ID alone can be reused across rows.
- A rectangle uses `{ x, y, width, height }` with origin at the top left. `box` is in the planning image's pixels and defaults to `planned.target.box`. `decision.box` is the comparison rectangle rounded to whole pixels. `decision.sourceBox` maps the unrounded target to the original full viewport. `maxWidth` optionally downsizes model inputs before encoding. A pre-resized image can declare `sourceSize: { width, height }` for a proportional full-viewport resize. For cropping, letterboxing and rotation, map the coordinates in your integration first.
- Time is integer microseconds. Use one clock across the action. A single image defaults to the process monotonic clock. A video frame defaults to its media timestamp. `maxGapUs` is optional and measures capture-to-capture time. It cannot measure a later delay between the check and the actual click. Invalid ordering and invalid planned rectangles throw.
- `targetDiff` and `contextDiff` are fractions. A pixel counts when luma or alpha changes by more than 24 on an 8-bit scale, or an RGB channel changes by more than 72. The default `threshold` is `0.005`, inclusive. The wider rectangle includes the target plus up to 64 horizontal and 16 vertical pixels on each side. The comparison is at model-input resolution.
- `reviewContext` defaults to true. On noisy screens it may interrupt good actions. With a trustworthy record key, test `reviewContext: false` against representative failures before making it policy. Missing or changing identity, visibility and geometry still matter. For a screenshot without application metadata, an identical-looking replacement may be indistinguishable.
- `match` is advisory. The page can change immediately afterward. A stale event handler, server-side state change, wrong permissions or a model choosing the wrong control may leave the entire screen unchanged. Use application-level record and revision checks for consequential writes.

### Replay and regressions

Use a new private directory for each run. The list helper `await agent.actions()` reads action metadata in planning-time order, with IDs as a deterministic tie-breaker. Use the same directory in another process to load images on demand.

```js
import { writeFile } from 'node:fs/promises';
import { createAgent } from 'node-webcodecs/agents';

const archive = createAgent({ directory: './run-01' });
const replay = await archive.replay('draft-17');
await writeFile('draft-17.html', replay.toHTML(), { mode: 0o600, flag: 'wx' });

// Supply this expectation only after independently establishing a record swap.
const test = await archive.generateRegressionTest('draft-17', {
  kind: 'guard', expected: 'changed',
});
await writeFile('draft-17.test.cjs', test, { mode: 0o600, flag: 'wx' });
```

An offline `guard` test embeds the recorded images and target metadata. Run `node --test draft-17.test.cjs` in a project containing this SDK. The expectation is independent of the captured decision. A recording does not determine what should have happened.

An app regression uses the recorded `target.testId`, or an explicit `click`, and a known expected confirmation. Supply the expectation at generation time or as `regression` in `remember`.

```js
const spec = await archive.generateRegressionTest('draft-17', {
  kind: 'playwright',
  path: '/review',
  setup: ['open-draft-a'],
  click: 'save',
  expect: { testId: 'status', text: 'Saved draft A' },
});
```

Save as a `.spec.cjs` file. Review it and configure Playwright's `use.baseURL` to point to an isolated test fixture. Run `npx playwright test draft-17.spec.cjs`. The spec navigates to the root-relative path, performs the named test-ID clicks and checks the expected text. It does real input. No URLs from page history, browser credentials, typed values or arbitrary recorded code are replayed automatically.

To export a whole run, run `npm run review:agents -- ./run-01 ./review` in the checkout, or `npx webcodecs-replay ./run-01 ./review` in an installed project. The destination must be new. Open `review/index.html` to inspect actions and repeated image digests. Add `--tests` to write tests for actions with recorded expectations. The exporter never executes them.

### Ingest live video, screenshots and audio

```js
const live = createAgent({ maxWidth: 384, maxActions: 100 });
const result = await live.observe(stream, {
  mode: 'latest',
  fps: 4,
  signal: controller.signal,
  audioWindowUs: 250_000,
  onAudio(chunk) {
    // Interleaved float PCM. Keep this callback quick.
    acceptAudio(chunk);
  },
  async onFrame(frame, preceding) {
    // The samples in preceding end strictly before frame.timestamp.
    await analyze(frame.image(), frame.timestamp, preceding);
  },
});
console.log(result.processed, result.replaced, result.sampledOut);
```

- `stream` is an `AsyncIterable` of `VideoFrame`, `AudioData`, complete PNG/JPEG buffers, or `{ image, timestamp, target?, redact?, sourceSize? }`. Separate motion-JPEG messages and decode video or audio packets upstream. Use nondecreasing timestamps within each modality and deliver preceding audio first.
- `latest` defaults to 4 Hz, with one active and one replaceable waiting frame. Use `fps: Infinity` to disable interval sampling. `all` processes each frame in order with backpressure and ignores `fps`. Keep upstream buffers bounded too. A single input is borrowed. Streams transfer ownership of video and audio handles, including video inside capture objects. The SDK closes them. Encoded input buffers may be reused after the producer resumes.
- The optional `onAudio` callback gets an independent copy of every incoming PCM chunk, even while vision work is in flight in latest mode. It is awaited in input order, so a slow audio callback can stall ingestion. `onFrame` receives the available prior PCM from a 4 MiB rolling window. Gaps remain gaps. Audio is not written to the trace.
- Cancellation requests iterator cleanup and discards pending work. Active callbacks finish cooperatively. Pass the same signal to long-running inference and to your source. The result includes `last`, `submitted`, `processed`, `sampledOut`, `replaced` and `audioChunks`.
- Only explicit `remember` calls enter the history. A sampled stream can miss an action. For critical actions, capture the actual planning image and fresh target independently of frame sampling.

### Import an existing recording

Try the supplied seven-frame H.264 fixture in a built checkout.

```sh
node examples/agent-sdk/from-recording.mjs test/fixtures/reorder.mp4 examples/agent-sdk/markers.json ./recorded-run
```

Open `recorded-run/review/index.html`. In [markers.json](markers.json), `planned`, `current` and `after` are seconds on the track clock. The importer uses `exactSink` to select the last frame at or before each marker and keeps the actual frame timestamps in microseconds. If two markers select the same frame, the guard asks for review. Only provide a `current` time when you have a planned box. You can supply a top-level `redact` array. Use opaque H.264 or VP9 with unique presentation timestamps and one frame per packet. A video cannot recover the planner's internal state, a missing action event or the bytes of an independently transformed model request.

### Storage and privacy

- Without a directory, the default history keeps up to 256 actions and 64 MiB of compressed image payloads. Eviction is oldest write first. A live observation may hold decoded pixels in addition to the encoded bytes. Drop references when done.
- With `directory`, each action is a checksummed JSON record. SHA-256 image names deduplicate bytes between actions. Each complete file is published using a hard link on a local filesystem. Duplicate IDs are rejected. A crash before manifest publication can leave unused images. The digest detects corruption. It provides no authentication or encryption.
- `maxBytes` bounds a single disk action. There is no automatic disk retention or deletion. `maxActions` applies only to memory. Use separate run directories, an external disk quota and a retention policy appropriate to your data. The writer requests private permissions for newly created directories and files.
- Apply `redact` in original viewport pixels on the agent, or per capture in the incoming image's pixels. Masks round outward, cover the pixels before resizing and apply again after interpolation. With Playwright, each required `redactTestIds` element must be unique, stable and fully within the viewport. A moving or unavailable mask can abort capture. Verify masking on the actual UI, including popovers.
- Avoid secrets in IDs, test IDs, labels, keys, expected text and metadata. `metadata` accepts at most 32 scalar fields with keys up to 64 characters and string values up to 1,024 characters. These are stored as provided. The Playwright adapter hashes record keys and document context. This does not anonymize guessable values. Treat traces, exported HTML and generated tests as sensitive.

## Verification

`npm run test:agents` exercises the SDK and lower-level helpers. `npm run test:agents:browser` exercises Chromium and the generated regressions. `npm run bench:agents` measures sequential wall time on generated 720p and 1080p screens. `npm run bench:agents:browser` runs 1,000 offline, controlled click trials. The labeled replay and live benchmarks accept external fixtures as documented in [the benchmark notes](../../benchmark/agent-sdk.md).
