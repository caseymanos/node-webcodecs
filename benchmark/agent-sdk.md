# Agent SDK benchmark notes

Run these commands in a built checkout. They do not need production accounts. See the [integration guide](../examples/agent-sdk/README.md) for the API and the [browser demo](../examples/agent-sdk/demo.cjs) for an assertion that fails on one build and passes on another.

## Local timings

```sh
ITERATIONS=80 npm run --silent bench:agents > timings.json
```

[agent-sdk.cjs](agent-sdk.cjs) generates repeatable 1280 × 720 and 1920 × 1080 screens. It times operations sequentially using a monotonic clock. Each row includes warm-up, then reports measured sample count, median, p95 and mean in milliseconds. The verification-only measurement uses ten times as many samples. There is no browser capture or model inference in these timings.

For a paired comparison, build the first functional SDK and the candidate in independent checkouts with the same Node version, FFmpeg, npm dependencies and native build options. Run the same harness from each checkout so self-references resolve to that checkout. For SDK versions without the identical-input benchmark, copy the newer benchmark script into the older checkout. Alternate which checkout runs first on each of six trials. Compare the median of the six per-run medians and report tails separately.

- `observeUniquePNG` changes an indicator on every capture. `observeFrameAsPNG` includes encoding a borrowed full-resolution RGBA video frame as PNG.
- `verifyOnly` compares already decoded observations. `identicalPNGAndVerify` offers a new capture of the same encoded pixels. `freshPNGAndVerify` changes a distant region. Any byte difference forces a fresh decode. Report these separately.
- Both replay paths read a two-image record. They check exact bytes and supply the images on demand. With PNG, pixel expansion can wait until a subsequent visual comparison. Disk reopen uses a new agent on an already warm filesystem. `diskRememberExistingImages` persists a new action referencing two images already on disk. New image writes cost more.

## Controlled browser failures

```sh
npx playwright install --only-shell chromium
npm run --silent bench:agents:browser -- 10 > browser.json
```

[agent-browser.cjs](agent-browser.cjs) uses an offline Chromium DOM and seed 901. Each block of 100 varies the location and order of 11 scripted cases. Each has 70 valid and 30 stale targets. The probe clicks the original coordinates in this disposable page after recording the check and reads the actual effect. The SDK does not send clicks. The results describe these scenario weights only. They do not measure field incident rates or the probability that a user would follow a warning.

Examples include a transparent overlay, a reused button with a different backing record, a changed operation, a harmless nearby badge and a stale click handler. The last case changes no observable UI or DOM identity. Its outcome requires application-level confirmation. Compare the combined guard against target-only pixels, a fresh DOM lookup and a lookup with a stable key.

## Labeled screenshot pairs

```sh
npm run --silent bench:agents -- --preflight path/to/frames labels.json replication.json > preflight.json
```

Each label file is a JSON array. For every unique `pair` identifier, supply `<pair>_planned_b.png` and `<pair>_current_b.png`. Rows have `planned_box` as `[x,y,width,height]`, boolean `stale` and an `event` label. Optional boolean fields `screen`, `crop`, `withContext` and `C4` describe already computed reference decisions. The SDK uses only the two images and original box. The labels and baselines are for scoring. Input checksums allow comparisons on the same ordered evaluation set.

The local evaluation used two disjoint slices from [Preflight-Bench](https://github.com/multimodal-ai-engineering/preflight-bench) revision `7237eea`. This is a sampled diagnostic, not a full benchmark or a live browser test. Count `changed` separately from `changed` plus `review`. Include misses and unnecessary interruptions.

## Replay with an independent reference

```sh
npm run --silent bench:agents:replay -- path/to/ref.json > replay.json
```

[agent-replay.mjs](agent-replay.mjs) expects a JSON array alongside `<id>.mp4` files. Each entry has `id`, `kind`, `pts` in seconds, `events` as frame indices, and `hashes` with SHA-256 digests of tightly packed I420 planes per frame. Generate the reference by independent sequential decoding. The run excludes `kind: "control"`. The local inputs were marked actions in 36 [GUI-World](https://huggingface.co/datasets/ONE-Lab/GUI-World) recordings.

At each supplied marker, compare the acquired frame to the sequential reference, with a 10 µs timestamp tolerance and exact pixel digest. Store full-size PNGs. Another Node process must recover every timestamp and compressed byte digest and match the source RGBA pixels after decoding the PNG with Sharp. Replay latency includes loading the bytes and making a defensive copy. Independent pixel checks are outside that interval. Temporary traces are removed at the end. Marker recovery is independent of automatic event detection.

## Real-time multimodal ingestion

```sh
npm run --silent bench:agents:live -- path/to/fixture-folder 18761 2 > live.json
```

[agent-live.mjs](agent-live.mjs) uses a loopback image model at the given port with a Chat Completions-compatible endpoint. The fixture folder contains `live.mp4` at 24 fps and `truth.json` with `pages`, one object per second with a five-digit string `code`. Use synthetic screens. Image requests go to the local inference server. For the local benchmark, the model was [SmolVLM-500M-Instruct Q8](https://huggingface.co/ggml-org/SmolVLM-500M-Instruct-GGUF) with its matching projector, llama.cpp build 10964, one slot and a 4,096-token context.

The harness decodes H.264 and a simultaneous 48 kHz stereo Opus track with a known tone each second. It compares an 8 Hz FIFO with six waiting slots to latest-frame sampling at 8 and 4 Hz. The second trial reverses order. Each request uses the exact 384 × 216 PNG recorded by the SDK. It checks byte and timestamp replay for every completed call.

Report correct readings separately from correct readings still current when the model finishes. Age runs from the frame's scheduled presentation time to the completed response. A 500 ms hit requires at least one correct current response within the first half-second of that screen. Continuous PCM delivery and audio in per-frame windows are separate measures. The model reads the screen, while the audio metric checks transport and timing. Hardware load changes inference speed, so retain individual trials.
