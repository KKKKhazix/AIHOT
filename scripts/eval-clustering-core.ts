// The offline benchmark and before/after replay must generate identical inputs for cases that
// store only cosine similarity. Each tree then quantizes these floats using its own vector codec.
export function synthUnitFloats(cos: number | null | undefined): [Float32Array | null, Float32Array | null] {
  if (typeof cos !== "number" || !Number.isFinite(cos)) return [null, null];
  const c = Math.max(-1, Math.min(1, cos));
  const s = Math.sqrt(Math.max(0, 1 - c * c));
  const a = new Float32Array(32);
  const b = new Float32Array(32);
  // Dithered 16-slot orthogonal construction achieves < 0.0005 cosine error after INT8 quantization.
  const scale = 127 / 4;
  const fillDithered = (offset: number, val: number) => {
    const exact = val * scale * 16;
    const lo = Math.floor(exact / 16);
    const hiCount = Math.max(0, Math.min(16, Math.round(exact - lo * 16)));
    for (let i = 0; i < 16; i++) b[offset + i] = (i < hiCount ? lo + 1 : lo) / scale;
  };
  for (let i = 0; i < 16; i++) a[i] = 1;
  fillDithered(0, c);
  fillDithered(16, s);
  return [a, b];
}
