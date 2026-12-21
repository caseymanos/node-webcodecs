# Media pipeline benchmarks

Use two separate Release builds on the same machine with the same Node, system FFmpeg libraries and compiler. The harness loads the local addon in each process. The FFmpeg CLI must be available on PATH with libx264 and the PSNR filter. The full comparison also needs H.265, VP8, VP9, AV1, Opus, AAC, MP3 and hardware H.264 encoders.

From the optimized checkout, prepare the original source at e7cd9d9 in an empty directory.

```sh
baseline=$(mktemp -d)
git archive e7cd9d9 | tar -x -C "$baseline"
for tree in "$baseline" "$PWD"; do
  (cd "$tree" && npm ci --ignore-scripts && npm run build:native && npm run build:ts) || exit 1
done
node benchmark/compare.cjs "$baseline" 7 > comparison.json
```

The runner launches each job in a fresh process, alternates which build goes first, sends progress to stderr and writes raw JSON to stdout. Avoid competing workloads and keep power settings constant. Each pair uses identical input generation. To run only specific workloads, use a regular expression.

```sh
JOBS='^(realtime|rgba|vp9)$' node benchmark/compare.cjs "$baseline" 7 > streams.json
PACED=1 JOBS='^(realtime|rgba|vp9|hardware)$' node benchmark/compare.cjs "$baseline" 3 > paced.json
CASE='1080|2160' node --expose-gc benchmark/pipeline.cjs
FORMAT=RGBA node benchmark/stream.cjs
```

## What the numbers mean

- **pipeline.cjs** measures frame construction, cloning, copies, conversion, cropping, resizing, image decode, capability queries, PCM operations, audio codecs, video bursts and decoding. It warms repeated frame operations and runs GC before timing. Codec loops include submission and drain. Times are in microseconds per operation. The process peak RSS covers all cases together. Results from the original PNG wrapper are recorded as an expected error. The original decoder also emits incorrect timestamps for delayed frames. The comparison checks all 120 optimized timestamps and frame counts at flush.
- **stream.cjs** submits a finite burst as fast as six outstanding jobs permit. Each trial uses the same 12 generated testsrc2 frames in a loop at 30 fps timestamps. It measures the interval from before frame construction through encoded output copied into a JS buffer. The application listens for dequeue events. The baseline and optimized builds use the same application code. The baseline reports dequeue early and can exceed six actual jobs. These latency results describe saturation and buffering. They do not predict latency for a paced network call.
- **PACED=1** schedules each frame at 30 fps using the same fixture. `scheduled95` starts at each scheduled deadline and includes timer and queue wait time. `missed` counts frames finishing more than 33.33 ms after that deadline. The fixed input rate limits throughput, so compare latency and deadlines in this mode.
- **fps** is completed frames divided by elapsed seconds through flush, excluding setup and scoring. **latency95** includes queueing. **delay99** is the event-loop delay monitor's 99th percentile in milliseconds at 1 ms resolution. **mb** is process peak RSS in MiB through the encode run, including Node and input data. **cpuMs** sums user and system CPU time across threads. More parallelism can reduce wall time while increasing aggregate CPU.
- **psnr** compares FFmpeg-decoded frames to the original YUV sequence using mean squared error across frames. RGBA runs include the input color conversion in this comparison. Encoded size counts elementary payload bytes. These synthetic inputs help catch regressions. Test real footage at matched rates before making a quality or cost claim.
- Summarize each build by its median across trials. Compare times using baseline divided by candidate and throughput using candidate divided by baseline. Save individual runs to expose noise and outliers. A cached support query is a different operation from a cold codec open.

## Integration checks

Run `npm run test:pipeline` after building. The tests exercise ownership, odd dimensions, 10-bit planes, PCM, delayed timestamps, simultaneous flush calls, codec reuse, cancellation, shutdown and multiple worker isolates. Run `npm test -- --runInBand --no-watchman`, `npm run test:spec` and `npm run test:integration` for the full local suite.

The JS wrapper and native module share binding API version 2. Rebuild dynamic and static variants together before publishing. An older cached binary cannot provide ordered completion callbacks.
