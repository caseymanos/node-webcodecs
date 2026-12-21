import type { BufferSource } from './types';

// Borrowed only for synchronous native calls or as the source of an owned copy.
export function view(data: BufferSource): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return ArrayBuffer.isView(data)
    ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    : Buffer.from(data);
}

// Native callbacks supply fresh JS-owned buffers. Keep this trust boundary
// internal, so constructing a chunk from caller memory still snapshots it.
export const owned = Symbol('owned');
export const readBytes = Symbol('readBytes');
export function snapshot(init: { data: BufferSource; [owned]?: boolean }): Buffer {
  const bytes = view(init.data);
  if (init[owned]) return bytes;
  const result = Buffer.allocUnsafe(bytes.length);
  result.set(bytes);
  return result;
}
export function packetBytes(chunk: {
  byteLength: number;
  copyTo(dest: Buffer): void;
  [readBytes]?: () => Buffer;
}): Buffer {
  if (chunk[readBytes]) return chunk[readBytes]();
  // Also accept chunks created by another WebCodecs implementation.
  const bytes = Buffer.alloc(chunk.byteLength);
  chunk.copyTo(bytes);
  return bytes;
}
