// Industry-agnostic event clustering contracts and zero-dependency binary INT8 vector primitives.
// Kept inside @aihot/contracts so pure engine modules (events/signature.ts, events/graph.ts)
// never transitively import db.ts or paid providers.

export type ActionClass =
  | "ROUNDUP"
  | "MARKET"
  | "BENCHMARK"
  | "LISTING"
  | "RESPONSE"
  | "TEASER"
  | "MILESTONE"
  | "INCIDENT"
  | "LAUNCH"
  | "REVIEW"
  | "OTHER";

export type ConflictLevel = "HARD_M" | "HARD_D" | "DIFF_OCC" | null;

export interface IndustryGroupingPack {
  readonly entities: ReadonlyArray<{ readonly id: string; readonly pattern: RegExp }>;
  readonly productFamilies: readonly string[];
  /** Optional prefix/alias normalization for product families (e.g. "opus" -> "claude-opus"). */
  readonly familyAliases?: Readonly<Record<string, string>>;
  /** Optional product families that are common words requiring an entity match when version is bare 1/2/3. */
  readonly ambiguousBareFamilies?: readonly string[];
  readonly hostSurfaces: readonly RegExp[];
  readonly benchmarks: ReadonlyArray<{ readonly id: string; readonly pattern: RegExp }>;
  readonly researchOrgs: readonly string[];
  /** Rolling changelog / hub URL prefixes where exact URL equality MUST NOT force same-url merge. */
  readonly rollingUrlPrefixes: readonly string[];
}

export interface Int8Vector {
  /** Precomputed reciprocal quantized norm `1 / ||q||_2` (0 for zero vectors), eliminating sqrt in dotInt8. */
  readonly invQNorm: number;
  readonly data: Int8Array;
}

const INT8_SCALE = 127;

/**
 * Encodes a float vector into variable-length inline bytes using max-abs INT8 quantization:
 *   [0..3]   float32 BE `invQNorm = 1 / ||q||_2` (0 for zero vector)
 *   [4..N+3] signed int8 coordinates quantized by `round(x * 127 / maxAbs(vec))`
 * Maximizes full 8-bit dynamic range, keeps 256d inline (260 bytes, zero PostgreSQL TOAST),
 * and supports arbitrary dimensions (EMBEDDING_DIMS=0).
 */
export function encodeInt8Vector(vec: readonly number[] | Float32Array): Uint8Array {
  const dims = vec.length;
  const out = new Uint8Array(4 + dims);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let maxAbs = 0;
  for (let i = 0; i < dims; i++) {
    const x = vec[i]!;
    if (!Number.isFinite(x)) throw new Error("Cannot encode non-finite embedding coordinate");
    const a = Math.abs(x);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs === 0) {
    view.setFloat32(0, 0, false);
    return out;
  }
  const scale = INT8_SCALE / maxAbs;
  let qNormSq = 0;
  for (let i = 0; i < dims; i++) {
    let q = Math.round(vec[i]! * scale);
    if (q > 127) q = 127;
    else if (q < -127) q = -127;
    qNormSq += q * q;
    out[4 + i] = q & 0xff;
  }
  const invQNorm = qNormSq > 0 ? 1 / Math.sqrt(qNormSq) : 0;
  view.setFloat32(0, invQNorm, false);
  return out;
}

/**
 * Decodes variable-length `vec_i8` bytes (Buffer or Uint8Array).
 * Returns null if payload is truncated, empty, or carries a non-finite/negative invQNorm.
 */
export function decodeInt8Vector(buf: Uint8Array | null | undefined): Int8Vector | null {
  if (!buf || buf.byteLength < 5) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const invQNorm = view.getFloat32(0, false);
  if (!Number.isFinite(invQNorm) || invQNorm < 0) return null;
  const dims = buf.byteLength - 4;
  const data = new Int8Array(dims);
  for (let i = 0; i < dims; i++) {
    const b = buf[4 + i]!;
    data[i] = b >= 128 ? b - 256 : b;
  }
  return { invQNorm, data };
}

/** Reconstructs unit-normalized float coordinates (`q[i] * invQNorm`) for callers expecting `number[]`. */
export function decodeInt8ToFloat(vec: Int8Vector): number[] {
  const dims = vec.data.length;
  const out = new Array<number>(dims);
  if (vec.invQNorm === 0) {
    out.fill(0);
    return out;
  }
  const s = vec.invQNorm;
  for (let i = 0; i < dims; i++) out[i] = vec.data[i]! * s;
  return out;
}

/**
 * Exact zero-sqrt cosine similarity between two quantized INT8 vectors (`dot(a, b) * invQNormA * invQNormB`).
 * Returns 0 if dimensions differ (e.g. EMBEDDING_DIMS=0 across providers) or either vector is zero.
 */
export function dotInt8(a: Int8Vector, b: Int8Vector): number {
  const dims = a.data.length;
  if (dims === 0 || dims !== b.data.length || a.invQNorm === 0 || b.invQNorm === 0) return 0;
  let dot = 0;
  const da = a.data;
  const db = b.data;
  for (let i = 0; i < dims; i++) dot += da[i]! * db[i]!;
  return dot * a.invQNorm * b.invQNorm;
}

/** Computes a quantized unit centroid from a non-empty list of equal-dimension Int8Vectors. */
export function averageInt8Vectors(vectors: readonly Int8Vector[]): Int8Vector | null {
  if (vectors.length === 0) return null;
  const dims = vectors[0]!.data.length;
  if (dims === 0) return null;
  const acc = new Float32Array(dims);
  let used = 0;
  for (const v of vectors) {
    if (v.data.length !== dims || v.invQNorm === 0) continue;
    const d = v.data;
    const s = v.invQNorm;
    for (let i = 0; i < dims; i++) acc[i] = acc[i]! + d[i]! * s;
    used++;
  }
  if (used === 0) return vectors[0]!;
  return decodeInt8Vector(encodeInt8Vector(acc));
}
