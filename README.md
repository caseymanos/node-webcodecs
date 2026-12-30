# node-webcodecs

Native WebCodecs API implementation for Node.js, using FFmpeg for encoding and decoding.

[![npm version](https://badge.fury.io/js/node-webcodecs.svg)](https://www.npmjs.com/package/node-webcodecs)
[![CI](https://github.com/caseymanos/node-webcodecs/actions/workflows/ci.yml/badge.svg)](https://github.com/caseymanos/node-webcodecs/actions/workflows/ci.yml)

## Features

- **WebCodecs API** for Node.js with browser-style frames, chunks, encoders and decoders
- **Async video encoding and decoding** use dedicated codec threads by default
- **Hardware acceleration** - VideoToolbox (macOS), NVENC (NVIDIA), QSV (Intel), VAAPI (Linux)
- **Video codecs**: H.264/AVC, H.265/HEVC, VP8, VP9, AV1
- **Audio codecs**: AAC, Opus, FLAC, MP3
- **ImageDecoder** reads JPEG, PNG, GIF, WebP and BMP, including indexed access to animated GIFs
- **Native codec probing** - `isConfigSupported` actually tests codec availability
- **HDR support** - BT.2020, PQ (HDR10), HLG color spaces
- **Alpha channel** - VP8/VP9 with transparency (`alpha: 'keep'`)
- **Scalability modes** - Temporal layer SVC (L1T1, L1T2, L1T3)
- **Latency modes** - `'quality'` vs `'realtime'` encoding
- **Bitrate modes** - `'constant'`, `'variable'`, `'quantizer'`
- **High performance** - Native C++ bindings with FFmpeg
- **Backpressure support** - `encodeQueueSize`, `decodeQueueSize`, and `dequeue` events
- **TypeScript support** - Full type definitions included
- **[Agent SDK](examples/agent-sdk/README.md)** preserves model inputs, verifies click targets, and turns recorded failures into offline or Playwright regressions.

## Upgrading from 1.3

Install `node-webcodecs@^1.4.0` in the usual way. The root entry point, registration, Mediabunny integration, deep imports and Node.js 18 minimum remain available. The optional agent helpers load through separate imports. The core package needs neither Sharp nor Playwright. For those helpers, use Sharp 0.33+ and Playwright 1.49+ where indicated in the [guide](examples/agent-sdk/README.md).

Install the matching binary with the JavaScript wrapper. If you distribute native files yourself, refresh them together. The worker protocol changed internally. `flush()` now waits for queued video output, and the timestamps on reordered pictures follow the decoded picture. A reset or close cancels pending video flushes with an `AbortError`. Use `await codec.flush()` before closing to preserve output.

## Requirements

- Node.js 18+ for the core runtime. Use Node.js 22.22.2+, 24.15+ or 26+ for development and source builds. Sharp 0.35 requires Node.js 20.9+.
- No system dependencies on **linux-x64**, **linux-arm64**, and **macOS arm64** — see below

The loader resolves a native binding in this order:

1. **Dynamic prebuild** — links your system FFmpeg (all codecs your FFmpeg has, including GPL ones like x264/x265). Requires FFmpeg runtime libraries whose major version matches the prebuild: FFmpeg 6.x on Linux (e.g. Ubuntu 24.04), Homebrew FFmpeg 8 or 9 on Apple Silicon, or Homebrew FFmpeg 8 on Intel Macs. The macOS binaries use the unversioned Homebrew `opt/ffmpeg` path.
2. **Static prebuild** — a statically-linked, LGPL-only FFmpeg shipped as a platform-specific `@node-webcodecs/static-*` optional dependency (~15 MB, only your platform is downloaded). Zero system dependencies: works in any Docker base image, Lambda, Fly, etc. H.264 encode uses openh264, AV1 encode uses SVT-AV1, AV1 decode uses dav1d. No GPL components, so **software HEVC encode is unavailable** (hardware HEVC encode still works where present).
3. **Source build** — `cmake-js` compiles against your FFmpeg dev headers. Requires `cmake`, `pkg-config`, a C++ compiler, and FFmpeg dev packages.

Set `NODE_WEBCODECS_FORCE=dynamic|static|source` to pin a specific variant (both at install time and at runtime), and call `getNativeVariant()` to see which one loaded.

### Installing Dependencies

Only needed for the dynamic prebuild (preferred when present) or source builds — installs with none of this work via the static prebuild.

**macOS (Homebrew):**
```bash
brew install ffmpeg

# Ensure Homebrew is in your PATH (add to ~/.zshrc or ~/.bashrc)
export PATH="/opt/homebrew/bin:$PATH"
```

**Ubuntu/Debian:**
```bash
sudo apt-get install libavcodec-dev libavutil-dev libswscale-dev libswresample-dev
```

**Windows (builds from source):**
Install FFmpeg and add to PATH, or use vcpkg. Ensure `pkg-config` and a C++ compiler are available.

## Installation

```bash
npm install node-webcodecs
```

## Quick Start

### Video Encoding

```javascript
const { VideoEncoder, VideoFrame } = require('node-webcodecs');

const encoder = new VideoEncoder({
  output: (chunk, metadata) => {
    console.log(`Encoded: ${chunk.byteLength} bytes`);
  },
  error: (err) => console.error(err),
});

encoder.configure({
  codec: 'avc1.42E01E',  // H.264 Baseline
  width: 640,
  height: 480,
  bitrate: 1_000_000,
});

// Create frame from RGBA buffer
const frame = new VideoFrame(rgbaBuffer, {
  format: 'RGBA',
  codedWidth: 640,
  codedHeight: 480,
  timestamp: 0,
});

encoder.encode(frame, { keyFrame: true });
frame.close();

await encoder.flush();
encoder.close();
```

### Video Decoding

```javascript
const { VideoDecoder, EncodedVideoChunk } = require('node-webcodecs');

const decoder = new VideoDecoder({
  output: (frame) => {
    console.log(`Decoded: ${frame.codedWidth}x${frame.codedHeight}`);
    frame.close();
  },
  error: (err) => console.error(err),
});

decoder.configure({
  codec: 'avc1.42E01E',
  codedWidth: 640,
  codedHeight: 480,
});

// Decode an encoded chunk
decoder.decode(encodedChunk);
await decoder.flush();
decoder.close();
```

### Audio Encoding

```javascript
const { AudioEncoder, AudioData } = require('node-webcodecs');

const encoder = new AudioEncoder({
  output: (chunk, metadata) => {
    console.log(`Encoded: ${chunk.byteLength} bytes`);
  },
  error: (err) => console.error(err),
});

encoder.configure({
  codec: 'mp4a.40.2',  // AAC-LC
  sampleRate: 48000,
  numberOfChannels: 2,
  bitrate: 128000,
});

const audio = new AudioData({
  format: 'f32',
  sampleRate: 48000,
  numberOfFrames: 1024,
  numberOfChannels: 2,
  timestamp: 0,
  data: floatSamples,
});

encoder.encode(audio);
audio.close();

await encoder.flush();
encoder.close();
```

### Image Decoding

```javascript
const { ImageDecoder } = require('node-webcodecs');
const fs = require('fs');

const imageData = fs.readFileSync('photo.jpg');

const decoder = new ImageDecoder({
  data: imageData,
  type: 'image/jpeg',
});

await decoder.completed;

const result = await decoder.decode({ frameIndex: 0 });
const frame = result.image;

console.log(`Decoded: ${frame.codedWidth}x${frame.codedHeight}`);
frame.close();
decoder.close();
```

For an animated GIF, call `decoder.decode({ frameIndex: n })` in presentation order for best performance. Backward seeks rebuild the canvas. Timestamps and declared frame delays use microseconds. Close each returned image. A GIF index past the last picture rejects with `RangeError`.

### Advanced Encoding Options

```javascript
// HDR encoding with BT.2020 + PQ
encoder.configure({
  codec: 'hvc1',
  width: 3840,
  height: 2160,
  bitrate: 20_000_000,
  colorSpace: {
    primaries: 'bt2020',
    transfer: 'pq',        // HDR10
    matrix: 'bt2020-ncl',
    fullRange: false,
  },
});

// Low-latency realtime encoding
encoder.configure({
  codec: 'avc1.42E01E',
  width: 1280,
  height: 720,
  bitrate: 2_000_000,
  latencyMode: 'realtime',
  bitrateMode: 'constant',
});

// VP9 with alpha channel
encoder.configure({
  codec: 'vp09.00.10.08',
  width: 640,
  height: 480,
  bitrate: 1_000_000,
  alpha: 'keep',  // Preserve alpha channel
});

// Temporal layer SVC
encoder.configure({
  codec: 'vp09.00.10.08',
  width: 1280,
  height: 720,
  bitrate: 2_000_000,
  scalabilityMode: 'L1T2',  // 1 spatial, 2 temporal layers
});
```

## Supported Codecs

### Video Codecs

| Codec String | Description | SW Encoder | HW Encoder |
|--------------|-------------|------------|------------|
| `avc1.PPCCLL` | H.264/AVC | libx264 | VideoToolbox, NVENC, QSV |
| `hvc1`, `hev1` | H.265/HEVC | libx265 | VideoToolbox, NVENC, QSV |
| `vp8` | VP8 | libvpx | - |
| `vp9`, `vp09.PP.LL.DD` | VP9 | libvpx-vp9 | VAAPI, QSV |
| `av01` | AV1 | libsvtav1 | NVENC (RTX 40+), QSV |

## Hardware Acceleration

Hardware encoders are automatically selected when available. You can control this with the `hardwareAcceleration` option:

```javascript
encoder.configure({
  codec: 'avc1.42E01E',
  width: 1920,
  height: 1080,
  bitrate: 5_000_000,
  hardwareAcceleration: 'prefer-hardware',  // 'no-preference' | 'prefer-hardware' | 'prefer-software'
});
```

### Supported Hardware Accelerators

| Platform | Accelerator | H.264 | HEVC | VP9 | AV1 |
|----------|-------------|-------|------|-----|-----|
| macOS | VideoToolbox | Encode/Decode | Encode/Decode | - | - |
| Windows/Linux | NVIDIA NVENC | Encode | Encode | - | Encode (RTX 40+) |
| Windows/Linux | Intel QuickSync | Encode/Decode | Encode/Decode | Encode | Encode |
| Linux | VA-API | Encode/Decode | Encode/Decode | Encode | Encode |

## Async Worker Threads

By default, encoding and decoding operations run on a dedicated worker thread to avoid blocking the Node.js event loop. This keeps your application responsive during heavy video processing.

```javascript
// Async mode (default) - event loop stays responsive
encoder.configure({
  codec: 'avc1.42E01E',
  width: 1920,
  height: 1080,
  bitrate: 5_000_000,
  useWorkerThread: true,  // default
});

// Sync mode - blocks event loop (legacy behavior)
encoder.configure({
  codec: 'avc1.42E01E',
  width: 1920,
  height: 1080,
  bitrate: 5_000_000,
  useWorkerThread: false,
});
```

The async worker reports completion after it processes an input. Use `encodeQueueSize` and the `dequeue` event to limit memory and queueing latency. A codec may retain additional frames internally. Close frames after submission and await `flush()` before closing the codec.

```javascript
for await (const frame of frames) {
  try {
    if (encoder.encodeQueueSize >= 6) {
      await new Promise(resolve => encoder.addEventListener('dequeue', resolve, { once: true }));
    }
    encoder.encode(frame);
  } finally {
    frame.close();
  }
}
await encoder.flush();
```

The example assumes a single producer. Choose a queue depth for your workload and handle codec errors or cancellation in your application.

## Use with Mediabunny

[Mediabunny](https://mediabunny.dev/) reads and writes MP4/WebM files using the environment's WebCodecs. One import gives it this package's codecs in Node:

```javascript
import 'node-webcodecs/mediabunny';  // WebCodecs globals + resize support
// or, without the Mediabunny-specific extras:
import 'node-webcodecs/register';    // just the WebCodecs globals

import { Input, ALL_FORMATS, FilePathSource, VideoSampleSink } from 'mediabunny';

const input = new Input({ formats: ALL_FORMATS, source: new FilePathSource('video.mp4') });
const track = await input.getPrimaryVideoTrack();
const sink = new VideoSampleSink(track);

for await (const sample of sink.samples()) {
  // full-speed, frame-accurate decoding — no browser required
  sample.close();
}
```

The native transformer scales square-pixel samples, supports integer crop rectangles and center-crops with `fit: 'cover'`. For example, `await sample.transform({ width: 224, height: 224, fit: 'cover' })` creates a square input for a vision model. Close the returned sample when finished. Rotation, flipping and letterboxing require another transformer or canvas.

## Agent SDK

Use `node-webcodecs/agents` to preserve the image an agent acted on, check a target before a click, inspect a failure offline and turn it into a regression test. The SDK never clicks or calls a model. The optional Playwright adapter works with an existing page.

**[Read the five-operation guide](examples/agent-sdk/README.md)** for screenshot streams, continuous audio, redaction, recording imports and test generation. Try the offline [sample log](examples/agent-sdk/sample/actions.jsonl) from a built checkout. Only the native package is required.

```sh
npm run review:agents -- --from-log examples/agent-sdk/sample/actions.jsonl ./draft-run --tests
node --test ./draft-run/review/001.test.cjs
```

Open `draft-run/review/index.html` to see the two actions. To reproduce the failure in a disposable browser, run `npm run demo:agents` after `npx playwright install --only-shell chromium`.

```js
import { createAgent } from 'node-webcodecs/agents';
import { playwrightScreen } from 'node-webcodecs/agents/playwright';

const agent = createAgent({ directory: './run-01' });
const screen = playwrightScreen(page, { testId: 'save', keyAttribute: 'data-record' });
const planned = await agent.observe(screen);
// Give planned.image() to your planner. Keep this observation with its response.
const check = await agent.verifyBeforeClick({ planned, current: screen });
if (check.status !== 'match') {
  const event = await agent.remember({ id: 'save-1', check, outcome: 'skipped' });
  const replay = await agent.replay(event);
  console.log(replay.action.decision);
}

// Later, when a review of save-1 independently confirms that the wrong record
// replaced the target, generate this guard regression for that recorded event.
// const source = await agent.generateRegressionTest('save-1', { kind: 'guard', expected: 'changed' });
```

A match can miss a stale target. Recheck application identity, permissions and preconditions at execution. Treat saved images, HTML and test fixtures as sensitive. To export a run, use `npx webcodecs-replay ./run-01 ./review` in an installed project and open `review/index.html`.

## Screen memory and replay

Install `mediabunny` for file input and `sharp` for screen encoding. Both are optional peers. The example was tested with Mediabunny 1.66.8 and Sharp 0.35.6. Use a redacted recording and a new output directory. It writes images and a manifest with action IDs, timestamps and SHA-256 hashes.

```sh
node examples/agent-memory.mjs recording.mp4 run-01 draft=1.2 preview=3.7
```

For file replay, `exactSink` selects the last packet at or before the requested time in **seconds**. It returns null before the first packet and holds the last frame past the end. It checks the decoded timestamp, retries with additional keyframe context on a miss and fails closed on a read or decode error. Recreate the sink after failure. Await one seek at a time. Use opaque H.264 or VP9 with one frame per packet and unique presentation timestamps at microsecond precision. This replays the recorded media. It cannot reproduce browser state or model outputs.

```js
import { exactSink } from 'node-webcodecs/mediabunny';
import { ScreenMemory } from 'node-webcodecs/agents';

const replay = await exactSink(track);
const memory = new ScreenMemory({ maxBytes: 64 * 1024 * 1024 });
try {
  const sample = await replay.getSample(1.2);
  if (sample) {
    try {
      const frame = sample.toVideoFrame();
      try { await memory.record(frame, 'draft'); }
      finally { frame.close(); }
    } finally { sample.close(); }
  }
  const image = memory.byAction('draft'); // PNG Buffer in image?.data
} finally {
  replay.close();
}
```

For live input, call `await memory.record(frame)` in timestamp order on sampled ambient frames. It compares 160 × 90 thumbnails to the last retained image and stores JPEGs up to 640 pixels wide. The default change threshold is 0.5% of pixels with a summed RGB delta above 72. A 500,000 µs heartbeat keeps occasional static frames when input is available. Pass a unique action ID to bypass filtering and save the full coded image as PNG. Supply these markers from the application, independently of inference sampling. No screen monitoring or action detection runs automatically.

`memory.at(timestampUs)` returns the last retained observation at or before that time. The oldest entries, including actions, expire at 2,048 images or 64 MiB of compressed payload by default. Save returned snapshots separately for durable storage. The example writes all retained images as it goes, so limit disk use separately. Snapshot buffers are shared. Use `clear()` between sessions.

## Realtime audio and video

Use one queue and audio window per stream with a common timestamp origin in **microseconds**. Realtime H.264 encoders without B-frames can use `optimizeForLatency: true`. The default decoder allows an extra reorder slot for streams that omit their reorder depth, which can add one frame of delay.

```js
import { LatestFrameQueue, AudioWindow } from 'node-webcodecs/agents';

const audio = new AudioWindow();
const queue = new LatestFrameQueue(async frame => {
  const pcm = audio.read(frame.timestamp - 250_000, frame.timestamp);
  await infer(frame, pcm); // application callback
}, { fps: 4 });

// Pass these as your decoders' output callbacks.
function onAudio(chunk) {
  try { audio.push(chunk); } finally { chunk.close(); }
}
function onVideo(frame) {
  try { queue.submit(frame); } finally { frame.close(); }
}

// After both decoders have flushed
await queue.close();
console.log(queue.stats);
```

The queue samples by media time. `fps: Infinity` accepts every frame. It owns one active clone and at most one waiting clone, replacing stale pending work. It releases clones after the consumer finishes. An inference failure discards waiting work and surfaces on `flush()`, `close()` or the next submission. Use `close({ discardPending: true })` to finish only active work. Bound upstream decoding separately.

`AudioWindow` stores up to 4 MiB of interleaved float PCM. Reads return copies of available samples in the half-open interval, preserving gaps and source timestamps. Audio that arrives late may be absent. It does not resample, correct clock drift or apply codec delay compensation.

## Performance

Video frames use reference-counted native storage. Clones share the underlying pixels, while construction from a caller buffer snapshots the data. Conversion and resizing reuse separate scaler contexts per Node environment. Single-frame processing is synchronous even when encoding and decoding run on worker threads.

Realtime software H.264 and VP9 use bounded parallelism within frames. Output bytes can differ with thread count. Successful video capability checks are cached for one second, up to 64 configurations. Each configure call still opens the codec.

See the [benchmark guide](benchmark/README.md) for the reproducible A/B runner and the difference between throughput, queue latency and CPU time.

### Audio Codecs

| Codec String | Description | Encoder | Decoder |
|--------------|-------------|---------|---------|
| `mp4a.40.2` | AAC-LC | aac | aac |
| `opus` | Opus | libopus | opus |
| `flac` | FLAC (lossless) | flac | flac |
| `mp3` | MP3 | libmp3lame | mp3 |

## API Reference

### VideoEncoder

```typescript
const encoder = new VideoEncoder(init: VideoEncoderInit);
encoder.configure(config: VideoEncoderConfig);
encoder.encode(frame: VideoFrame, options?: VideoEncoderEncodeOptions);
await encoder.flush();
encoder.close();
encoder.reset();

// Static method to check codec support
const support = await VideoEncoder.isConfigSupported(config);
```

### VideoDecoder

```typescript
const decoder = new VideoDecoder(init: VideoDecoderInit);
decoder.configure(config: VideoDecoderConfig);
decoder.decode(chunk: EncodedVideoChunk);
await decoder.flush();
decoder.close();
decoder.reset();

// Static method to check codec support
const support = await VideoDecoder.isConfigSupported(config);
```

### AudioEncoder

```typescript
const encoder = new AudioEncoder(init: AudioEncoderInit);
encoder.configure(config: AudioEncoderConfig);
encoder.encode(data: AudioData);
await encoder.flush();
encoder.close();
encoder.reset();
```

### AudioDecoder

```typescript
const decoder = new AudioDecoder(init: AudioDecoderInit);
decoder.configure(config: AudioDecoderConfig);
decoder.decode(chunk: EncodedAudioChunk);
await decoder.flush();
decoder.close();
decoder.reset();
```

### ImageDecoder

```typescript
const decoder = new ImageDecoder(init: ImageDecoderInit);
await decoder.completed;              // Promise that resolves when ready
decoder.type;                         // MIME type
decoder.tracks;                       // ImageTrackList with frame info
const result = await decoder.decode({ frameIndex: 0 });
decoder.close();

// Supported types: image/jpeg, image/png, image/gif, image/webp, image/bmp
```

### VideoFrame

```typescript
const frame = new VideoFrame(data: BufferSource, init: VideoFrameBufferInit);
frame.codedWidth;
frame.codedHeight;
frame.timestamp;
frame.duration;
frame.format;
frame.allocationSize(options?);
frame.copyTo(destination, options?);
frame.clone();
frame.close();
```

The 1.x decoder keeps the existing `I420` view for 10-bit 4:2:0 video. To read the original 10-bit planes, pass `{ format: 'I420P10' }` to **both** `allocationSize` and `copyTo`. Each sample occupies two bytes, little-endian. Constructing a raw frame with `format: 'I420P10'` opts into that format by default. TypeScript callers can keep using the original `VideoPixelFormat` union for ordinary frames.

### AudioData

```typescript
const audio = new AudioData(init: AudioDataInit);
audio.sampleRate;
audio.numberOfFrames;
audio.numberOfChannels;
audio.format;
audio.timestamp;
audio.duration;
audio.allocationSize(options?);
audio.copyTo(destination, options?);
audio.clone();
audio.close();
```

## Examples

See the `examples/` directory for more usage examples:

- `basic-video-encode.js` - Simple video encoding
- `basic-audio-encode.js` - Simple audio encoding
- `encode-decode-roundtrip.js` - Full encode/decode cycle

## Runtime Support

| Runtime | Version | Status |
|---------|---------|--------|
| Node.js | 18+     | Supported |
| Bun     | 1.0+    | Supported |

### Bun Installation

```bash
bun add node-webcodecs
```

If the native binary doesn't compile automatically, you may need to trust the package:

```bash
bun pm trust node-webcodecs
```

## Building from Source

```bash
git clone https://github.com/caseymanos/node-webcodecs.git
cd node-webcodecs
npm install
npm run build
npm test
```

## License

MIT
