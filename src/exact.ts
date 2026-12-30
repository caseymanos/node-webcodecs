import type { InputVideoTrack, VideoSample } from 'mediabunny' with { 'resolution-mode': 'import' };
import { VideoDecoder, VideoDecoderConfig } from './VideoDecoder';
import { VideoFrame } from './VideoFrame';
import { EncodedVideoChunk } from './EncodedVideoChunk';

export interface ExactSink {
  /** Seconds, as in EncodedPacketSink.getPacket. Caller closes the returned sample. */
  getSample(time: number): Promise<VideoSample | null>;
  close(): void;
}

// Keep Mediabunny's ESM and CJS object identities separate.
export function bindExactSink(mb: typeof import('mediabunny', { with: { 'resolution-mode': 'import' } })) {
  return async function exactSink(track: InputVideoTrack): Promise<ExactSink> {
    const packets = new mb.EncodedPacketSink(track);
    const config = await track.getDecoderConfig();
    if (!config || !/^(avc[13]|vp09|vp9)(\.|$)/i.test(config.codec)) {
      throw new Error('Exact replay requires H.264 or VP9');
    }
    if (await track.canBeTransparent()) throw new Error('Exact replay requires opaque video');
    const rotation = await track.getRotation();
    const flip = await track.getFlip();
    let busy = false;
    let target = NaN;
    let failure: Error | undefined;
    let resume: (() => void) | undefined;
    const result: { frame?: VideoFrame } = {};
    const decoder = new VideoDecoder({
      output(frame) {
        if (frame.timestamp === target && !result.frame) result.frame = frame;
        else frame.close();
      },
      error(error) { failure = error; },
    });
    decoder.configure(config as VideoDecoderConfig);

    function release() {
      result.frame?.close();
      result.frame = undefined;
    }
    function close() {
      target = NaN;
      resume?.();
      decoder.close();
      release();
    }
    function check() {
      if (decoder.state === 'closed') throw new Error('Exact sink closed');
      if (failure) throw failure;
    }

    return {
      close,
      async getSample(time) {
        check();
        if (busy) throw new Error('Await the previous getSample before seeking');
        if (!Number.isFinite(time)) throw new RangeError('Expected a finite time in seconds');
        busy = true;
        try {
          const packet = await packets.getPacket(time);
          check();
          if (!packet) return null;
          target = packet.microsecondTimestamp;
          const first = await packets.getKeyPacket(packet.timestamp);
          if (!first) throw new Error('No key packet before target');

          // Decode only through the requested packet. If the GOP needs more
          // context, retry from one earlier key with bounded lookahead.
          for (const retry of [false, true]) {
            const start = retry
              ? await packets.getKeyPacket(first.timestamp - 1e-6) ?? first
              : first;
            let found = false;
            let extra = retry ? 12 : 0;
            for await (const p of packets.packets(start)) {
              check();
              // Bound queued compressed packets on long GOPs.
              if (decoder.decodeQueueSize >= 32) {
                await new Promise<void>(resolve => {
                  resume = resolve;
                  decoder.addEventListener('dequeue', resolve, { once: true });
                });
                resume = undefined;
                check();
              }
              decoder.decode(new EncodedVideoChunk({
                timestamp: p.microsecondTimestamp, duration: p.microsecondDuration,
                type: p.type, data: p.data,
              }));
              if (p.sequenceNumber === packet.sequenceNumber) found = true;
              if (found && extra-- === 0) break;
            }
            await decoder.flush();
            check();
            if (found && result.frame) {
              const sample = new mb.VideoSample(result.frame as unknown as globalThis.VideoFrame, {
                timestamp: packet.timestamp, duration: packet.duration, rotation, flip,
              });
              result.frame = undefined; // ownership transferred to sample
              return sample;
            }
            release();
          }
          throw new Error('No decoded frame at ' + target + ' us');
        } catch (error) {
          // An interrupted read can leave queued output. Never reuse it on a later seek.
          close();
          throw error;
        } finally {
          busy = false;
        }
      },
    };
  };
}
