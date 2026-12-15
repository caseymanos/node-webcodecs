// Opening a hardware session (or an entire software thread pool) on every
// capability query is expensive. Only cache successes, for one second, and
// include every field forwarded to the native probe. configure() always opens
// a real codec. Never retain the caller's config or its description buffer.
type Params = { codec: string | null; width: number; height: number; hardwareAcceleration: string };
const recent = new Map<string, number>();

export function probe(
  kind: 'encode' | 'decode',
  params: Params,
  run: (params: Params) => { supported: boolean },
): boolean {
  const key = [kind, params.codec, params.width, params.height, params.hardwareAcceleration].join('/');
  const now = performance.now();
  if ((recent.get(key) ?? 0) > now) return true;
  const result = run(params).supported;
  if (result) {
    if (recent.size >= 64) recent.delete(recent.keys().next().value!);
    recent.set(key, now + 1000);
  }
  return result;
}
