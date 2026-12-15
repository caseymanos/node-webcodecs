import type { VideoFrame } from './VideoFrame';

type Crop = { left: number; top: number; width: number; height: number };
type Description = {
  width: number;
  height: number;
  fit: 'fill' | 'contain' | 'cover';
  rotation: number;
  flip?: boolean;
  crop?: Crop;
};

// Both entry points must register on the application's own Mediabunny module.
export function registerTransform(mb: any): void {
  mb.registerVideoSampleTransformer((sample: any, d: Description) => {
    if (d.rotation !== 0 || d.flip) return null;
    const { codedWidth, codedHeight } = sample;
    if (
      (sample.squarePixelWidth ?? codedWidth) !== codedWidth ||
      (sample.squarePixelHeight ?? codedHeight) !== codedHeight
    )
      return null;

    let {
      left = 0,
      top = 0,
      width,
      height,
    } = d.crop ?? { left: 0, top: 0, width: codedWidth, height: codedHeight };
    if (![left, top, width, height].every(Number.isInteger)) return null;
    const ratio = d.width / d.height;
    if (d.fit === 'contain' && Math.abs(width / height - ratio) > 0.001) return null;
    if (d.fit === 'cover') {
      const w = Math.max(1, Math.min(width, Math.round(height * ratio)));
      const h = Math.max(1, Math.min(height, Math.round(width / ratio)));
      left += Math.floor((width - w) / 2);
      top += Math.floor((height - h) / 2);
      width = w;
      height = h;
    }
    const crop =
      left || top || width !== codedWidth || height !== codedHeight
        ? { left, top, width, height }
        : undefined;
    const frame: VideoFrame = sample.toVideoFrame();
    try {
      if (typeof frame._scale !== 'function') return null;
      const scaled = frame._scale(d.width, d.height, crop);
      try {
        return new mb.VideoSample(scaled);
      } catch (error) {
        scaled.close();
        throw error;
      }
    } finally {
      frame.close();
    }
  });
}
