// Text embeddings through receipts, used only for recall and clustering. Any OpenAI-compatible
// /embeddings endpoint (EMBEDDING_BASE_URL, EMBEDDING_API_KEY, EMBEDDING_MODEL); with a DashScope
// key and nothing else set, Aliyun text-embedding-v4 at 256 Matryoshka dimensions (override via
// EMBEDDING_DIMS). Without either, clustering falls back to the bilingual sparse signature layer.
//
// Persistent editorial vectors are stored inline in `embeddings.vec_i8` as variable-length
// `4B float32 BE norm + dims*1B signed int8` (260 bytes at 256d — zero PostgreSQL TOAST bloat).
// During Release 1 blue-green coexistence with the legacy NOT NULL `vector real[]` column, new
// rows write `vector = '{}'::real[]` (24 bytes inline, zero TOAST; the old slot treats `{}` as
// stale and recomputes safely on rollback), while reads fall back to legacy `vector` if `vec_i8`
// is NULL. Ephemeral hot_signal vectors NEVER write to PostgreSQL.
import {
  decodeInt8ToFloat, decodeInt8Vector, dotInt8, encodeInt8Vector, type Int8Vector,
} from "@aihot/contracts/grouping";
import { z } from "zod";
import { rejectConnectFailure } from "./llm.ts";
import { credential, modelCallsEnabled } from "../config.ts";
import { sql } from "../db.ts";
import { sha256 } from "../lib/ids.ts";
import { assertAccepted, completeReceipt, ModelOutputError, ModelUnavailableError, paidRequest, rejectReceivedResponse } from "./receipts.ts";

export { decodeInt8Vector, dotInt8, encodeInt8Vector, type Int8Vector };

const own = !!credential("models", "EMBEDDING_API_KEY");
export const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || (own ? "text-embedding-3-small" : "text-embedding-v4");
/** Requested dimensions, when the provider takes the parameter (0 leaves it to the model). */
export const EMBEDDING_DIMS = Number(process.env.EMBEDDING_DIMS ?? (own ? 0 : 256));
const SERVICE = own ? "embedding" : "dashscope";
/** A vector of the configured size; a stored one of another size (EMBEDDING_DIMS changed) is computed again. */
const VECTOR = EMBEDDING_DIMS > 0 ? z.array(z.number()).length(EMBEDDING_DIMS) : z.array(z.number()).min(1);

/** Embeddings are paid model calls: MODEL_CALLS_ENABLED=false switches them off like every other call. */
export function embeddingsAvailable(): boolean {
  return modelCallsEnabled() && !!(credential("models", "EMBEDDING_API_KEY") ?? credential("models", "DASHSCOPE_API_KEY"));
}

/** Null vectors: the receipt of a batch already stored, which keeps none. */
async function embedBatch(texts: string[], subject: string, attemptTag?: string): Promise<{ vectors: number[][] | null; receiptId: number }> {
  if (!modelCallsEnabled()) throw new ModelUnavailableError("Model calls are disabled (MODEL_CALLS_ENABLED=false)");
  const base = own ? credential("models", "EMBEDDING_BASE_URL") ?? "https://api.openai.com/v1" : credential("models", "DASHSCOPE_BASE_URL") ?? "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const key = own ? credential("models", "EMBEDDING_API_KEY") : credential("models", "DASHSCOPE_API_KEY");
  if (!key) throw new ModelUnavailableError("EMBEDDING_API_KEY (or DASHSCOPE_API_KEY) missing");
  const request = { service: SERVICE, model: EMBEDDING_MODEL, purpose: "embedding", subject, identity: { model: EMBEDDING_MODEL, dims: EMBEDDING_DIMS, texts: texts.map((t) => sha256(t)) }, requestSummary: { count: texts.length }, attemptTag };
  const call = async () => {
    const res = await fetch(`${base.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts, ...(EMBEDDING_DIMS > 0 ? { dimensions: EMBEDDING_DIMS } : {}), encoding_format: "float" }),
      redirect: "error", signal: AbortSignal.timeout(60_000),
    }).catch(rejectConnectFailure);
    const text = await res.text();
    assertAccepted(SERVICE, res.status, text);
    let response: unknown;
    try { response = JSON.parse(text); }
    catch { response = { unparsable: text.slice(0, 20000) }; }
    const usage = response && typeof response === "object" && "usage" in response
      ? response.usage as Record<string, unknown> : null;
    return { response, usage, cost: null };
  };
  const receipt = await paidRequest(request, call);
  if (receipt.reused && !(receipt.response && typeof receipt.response === "object" && "data" in receipt.response)) {
    return { vectors: null, receiptId: receipt.receiptId };
  }
  try {
    const { data } = z.object({ data: z.array(z.object({
      index: z.number().int().nonnegative(), embedding: VECTOR,
    })).length(texts.length) }).parse(receipt.response);
    data.sort((a, b) => a.index - b.index);
    if (data.some((item, index) => item.index !== index)) throw new Error("Embedding indices do not match inputs");
    return { vectors: data.map((item) => item.embedding), receiptId: receipt.receiptId };
  } catch (error) {
    await rejectReceivedResponse(receipt.receiptId, `unusable embeddings: ${String(error).slice(0, 500)}`);
    throw new ModelOutputError(`Embedding response is unusable for ${subject}: ${String(error).slice(0, 300)}`, receipt.receiptId);
  }
}

// Legacy real[] binary reader for Release 1 blue-green transition (dropped in Release 2).
function storedLegacyVector(data: Buffer | null): number[] | null {
  if (!data || data.length < 20) return null;
  if (data.readInt32BE(0) !== 1 || data.readInt32BE(16) !== 1) return null;
  const len = data.readInt32BE(12);
  if (len <= 0 || data.length < 20 + len * 8) return null;
  const vector = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    if (data.readInt32BE(20 + i * 8) === -1) return null;
    const v = data.readFloatBE(24 + i * 8);
    if (!Number.isFinite(v)) return null;
    vector[i] = v;
  }
  return vector;
}

function validInt8(vec: Int8Vector | null): vec is Int8Vector {
  if (!vec || vec.data.length === 0) return false;
  return EMBEDDING_DIMS === 0 || vec.data.length === EMBEDDING_DIMS;
}

/**
 * The stored, usable quantized vectors of these editorial items, found by text hash and model.
 * Reads inline `vec_i8` first and falls back to legacy `vector` during Release 1 coexistence.
 */
async function storedInt8Vectors(items: Array<{ id: string }>, hashes: Map<string, string>): Promise<Map<string, Int8Vector>> {
  const ids = items.map((i) => i.id);
  const uniqueHashes = [...new Set(ids.map((id) => hashes.get(id)!))];
  const rows = await sql<{ ref_id: string; text_hash: string; vec_i8: Buffer | null; vector: Buffer | null }[]>`
    SELECT ref_id, text_hash,
           CASE WHEN cardinality(vector) = 0 THEN vec_i8 ELSE NULL END AS vec_i8,
           CASE WHEN cardinality(vector) > 0 OR vec_i8 IS NULL THEN array_send(vector) ELSE NULL END AS vector
    FROM embeddings
    WHERE kind = 'article' AND model = ${EMBEDDING_MODEL} AND text_hash = ANY(${uniqueHashes}::text[])
    ORDER BY created_at DESC`;
  const ownMap = new Map<string, Int8Vector>();
  const byText = new Map<string, Int8Vector>();
  for (const row of rows) {
    let vec = decodeInt8Vector(row.vec_i8);
    if (!validInt8(vec)) {
      let legacy = storedLegacyVector(row.vector);
      if (
        legacy
        && EMBEDDING_MODEL === "text-embedding-v4"
        && EMBEDDING_DIMS >= 64
        && EMBEDDING_DIMS < 1024
        && legacy.length === 1024
      ) {
        // Matryoshka prefix transition: reuse existing 1024d text-embedding-v4 vectors at EMBEDDING_DIMS without re-billing.
        legacy = legacy.slice(0, EMBEDDING_DIMS);
      }
      if (!legacy || !VECTOR.safeParse(legacy).success) continue;
      vec = decodeInt8Vector(encodeInt8Vector(legacy));
      if (!validInt8(vec)) continue;
    }
    if (row.text_hash === hashes.get(row.ref_id)) ownMap.set(row.ref_id, vec);
    if (!byText.has(row.text_hash)) byText.set(row.text_hash, vec);
  }
  const out = new Map<string, Int8Vector>();
  for (const id of ids) {
    const vector = ownMap.get(id) ?? byText.get(hashes.get(id)!);
    if (vector) out.set(id, vector);
  }
  return out;
}

/** Buys and stores one batch's editorial vectors inline in `vec_i8` (0 TOAST). */
async function fillBatch(batch: Array<{ id: string; text: string }>, hashes: Map<string, string>, out: Map<string, Int8Vector>, attemptTag?: string): Promise<void> {
  const { vectors, receiptId } = await embedBatch(batch.map((b) => b.text.slice(0, 2000)), `article:${batch[0]!.id}`, attemptTag);
  if (!vectors) {
    const now = await storedInt8Vectors(batch, hashes);
    for (const [id, vector] of now) out.set(id, vector);
    const rest = batch.filter((b) => !now.has(b.id));
    if (rest.length) await fillBatch(rest, hashes, out, rest.length === batch.length ? `again:${receiptId}` : undefined);
    return;
  }
  const encoded = vectors.map((v) => {
    const bytes = encodeInt8Vector(v);
    return { buf: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), vec: decodeInt8Vector(bytes)! };
  });
  await sql.begin(async (tx) => {
    for (let j = 0; j < batch.length; j++) {
      const item = batch[j]!;
      const { buf } = encoded[j]!;
      // Empty real[] (24B inline) satisfies the legacy NOT NULL column with zero TOAST and safe rollback.
      await tx`INSERT INTO embeddings (kind, ref_id, model, text_hash, vector, vec_i8)
               VALUES ('article', ${item.id}, ${EMBEDDING_MODEL}, ${hashes.get(item.id)!}, '{}'::real[], ${buf})
               ON CONFLICT (kind, ref_id, model) DO UPDATE
               SET text_hash = EXCLUDED.text_hash, vector = '{}'::real[], vec_i8 = EXCLUDED.vec_i8, created_at = now()`;
    }
    await completeReceipt(tx, receiptId, "data");
  });
  for (let j = 0; j < batch.length; j++) out.set(batch[j]!.id, encoded[j]!.vec);
}

/** Returns quantized INT8 embeddings of editorial texts, computing and storing missing ones in batches of 10. */
export async function ensureInt8Embeddings(items: Array<{ id: string; text: string }>): Promise<Map<string, Int8Vector>> {
  if (items.length === 0) return new Map();
  const hashes = new Map(items.map((item) => [item.id, sha256(item.text)]));
  const out = await storedInt8Vectors(items, hashes);
  const missing = items.filter((i) => !out.has(i.id));
  // One purchase per text: articles sharing it take the vector bought for the first of them.
  const first = new Map<string, string>();
  for (const i of missing) if (!first.has(hashes.get(i.id)!)) first.set(hashes.get(i.id)!, i.id);
  const buy = missing.filter((i) => first.get(hashes.get(i.id)!) === i.id);
  for (let i = 0; i < buy.length; i += 10) await fillBatch(buy.slice(i, i + 10), hashes, out);
  for (const i of missing) {
    const vector = out.get(first.get(hashes.get(i.id)!)!);
    if (vector) out.set(i.id, vector);
  }
  return out;
}

/** Returns float-decoded embeddings of editorial texts (backward-compatible signature). */
export async function ensureEmbeddings(items: Array<{ id: string; text: string }>): Promise<Map<string, number[]>> {
  const quantized = await ensureInt8Embeddings(items);
  const out = new Map<string, number[]>();
  for (const [id, vec] of quantized) out.set(id, decodeInt8ToFloat(vec));
  return out;
}

// Small bounded in-process cache (~1.5 MiB max) so duplicate/retried hot_signal texts never re-pay
// while staying completely out of PostgreSQL `embeddings`.
const EPHEMERAL_CACHE_LIMIT = 6_000;
const ephemeralCache = new Map<string, Int8Vector>();

function ephemeralKey(textHash: string): string {
  return `${EMBEDDING_MODEL}:${EMBEDDING_DIMS}:${textHash}`;
}

function cacheEphemeral(key: string, vec: Int8Vector): void {
  ephemeralCache.delete(key);
  if (ephemeralCache.size >= EPHEMERAL_CACHE_LIMIT) {
    ephemeralCache.delete(ephemeralCache.keys().next().value!);
  }
  ephemeralCache.set(key, vec);
}

/**
 * Ephemeral micro-batched embeddings for high-volume hot_signal posts (10 texts per HTTP call).
 * NEVER reads or writes PostgreSQL `embeddings` (zero DB write amplification / zero TOAST churn).
 */
export async function embedTextsEphemeral(items: Array<{ id: string; text: string }>): Promise<Map<string, Int8Vector>> {
  if (items.length === 0) return new Map();
  const out = new Map<string, Int8Vector>();
  const hashes = new Map<string, string>();
  const missingByHash = new Map<string, { id: string; text: string; key: string }>();
  for (const it of items) {
    const h = sha256(it.text);
    const k = ephemeralKey(h);
    hashes.set(it.id, h);
    const cached = ephemeralCache.get(k);
    if (cached && validInt8(cached)) {
      ephemeralCache.delete(k);
      ephemeralCache.set(k, cached);
      out.set(it.id, cached);
    } else if (!missingByHash.has(h)) {
      missingByHash.set(h, { id: it.id, text: it.text, key: k });
    }
  }
  const buy = [...missingByHash.values()];
  for (let i = 0; i < buy.length; i += 10) {
    const batch = buy.slice(i, i + 10);
    let { vectors, receiptId } = await embedBatch(batch.map((b) => b.text.slice(0, 2000)), `signal-batch:${batch[0]!.id}`);
    if (!vectors) {
      ({ vectors, receiptId } = await embedBatch(batch.map((b) => b.text.slice(0, 2000)), `signal-batch:${batch[0]!.id}`, `again:${receiptId}`));
    }
    await completeReceipt(sql, receiptId, "data");
    if (vectors) {
      for (let j = 0; j < batch.length; j++) {
        const vec = decodeInt8Vector(encodeInt8Vector(vectors[j]!));
        if (vec) cacheEphemeral(batch[j]!.key, vec);
      }
    }
  }
  for (const it of items) {
    if (!out.has(it.id)) {
      const vec = ephemeralCache.get(ephemeralKey(hashes.get(it.id)!));
      if (vec) out.set(it.id, vec);
    }
  }
  return out;
}

/**
 * Removes editorial article vectors past the active/reading windows AND cleans legacy `kind='fact'`
 * zombie rows that older retention left behind.
 */
export async function pruneExpiredEmbeddings(opts: { candidateBefore: Date; selectedBefore: Date }): Promise<number> {
  const removedArticles = await sql`
    DELETE FROM embeddings e
    WHERE e.kind = 'article'
      AND e.created_at < ${opts.candidateBefore}
      AND NOT EXISTS (
        SELECT 1 FROM articles a WHERE a.id = e.ref_id AND GREATEST(a.discovered_at, a.created_at) >= ${opts.candidateBefore}
      )
      AND (
        e.created_at < ${opts.selectedBefore}
        OR NOT EXISTS (
          SELECT 1 FROM publications p
          WHERE p.article_id = e.ref_id AND p.selected AND p.discovered_at >= ${opts.selectedBefore}
        )
      )`;
  const removedLegacyFacts = await sql`DELETE FROM embeddings WHERE kind = 'fact'`;
  return removedArticles.count + removedLegacyFacts.count;
}
