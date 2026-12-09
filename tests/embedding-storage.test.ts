// Editorial embeddings persist inline in variable-length `vec_i8` (4B invQNorm + dims*1B signed int8,
// cosine error < 0.005) while writing `vector = '{}'::real[]` (0 TOAST, rollback-safe). Legacy `vector`
// rows stay readable during Release 1 coexistence; empty, corrupt, nested, null-containing and non-finite
// rows must still be replaced; matching id with another model or text hash never suppresses a paid request.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { decodeInt8Vector, dotInt8, encodeInt8Vector } from "@aihot/contracts/grouping";
import { closeDb, sql } from "@aihot/backend/db";
import { sha256 } from "@aihot/backend/lib/ids";

const T = `storage-${tag()}`;
const replacement = [1, 0, 0, 0];
let customReply: number[][] | null = null;
let asked: string[] = [];
const provider = await stub((_hit, req) => {
  asked = JSON.parse(req.body).input as string[];
  return {
    data: asked.map((_text, index) => ({ index, embedding: customReply?.[index] ?? replacement })),
  };
});
process.env.EMBEDDING_MODEL = T;
process.env.EMBEDDING_DIMS = "0";
process.env.EMBEDDING_API_KEY = "test-key";
process.env.EMBEDDING_BASE_URL = `${provider.url}/v1`;
const { ensureEmbeddings, ensureInt8Embeddings } = await import("@aihot/backend/providers/embeddings");
after(async () => { await provider.close(); await closeDb(); });

let serial = 0;
const item = () => ({ id: `${T}-${++serial}`, text: `${T} text ${serial}` });

function assertVecClose(actual: readonly number[] | undefined, expected: readonly number[], tol = 1e-5, msg = "vec") {
  assert.ok(actual, msg);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i]! - expected[i]!) <= tol, `${msg}[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

function floatCos(a: readonly number[], b: readonly number[]): number {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na > 0 && nb > 0 ? d / Math.sqrt(na * nb) : 0;
}

async function storeLegacy(it: { id: string; text: string }, vector: string, model = T, hash = sha256(it.text)) {
  await sql`INSERT INTO embeddings (kind, ref_id, model, text_hash, vector)
    VALUES ('article', ${it.id}, ${model}, ${hash}, ${vector}::real[])`;
}

async function storeCorruptInt8(it: { id: string; text: string }, vecI8: Buffer, vector = "{}") {
  await sql`INSERT INTO embeddings (kind, ref_id, model, text_hash, vector, vec_i8)
    VALUES ('article', ${it.id}, ${T}, ${sha256(it.text)}, ${vector}::real[], ${vecI8})`;
}

test("new writes store inline variable-length vec_i8 with vector='{}' (0 TOAST) and preserve cosine within 0.005", async () => {
  // Deterministic 256d pseudo-random unit-like float vectors
  let seed = 1337;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };
  const rawVecs = Array.from({ length: 8 }, () => Array.from({ length: 256 }, () => rand()));
  const items = rawVecs.map(() => item());
  customReply = rawVecs;
  try {
    const before = provider.hits();
    const first = await ensureInt8Embeddings(items);
    assert.equal(provider.hits(), before + 1);

    // Check PostgreSQL persistence: vec_i8 = 260B inline, vector = '{}' (0 TOAST)
    const rows = await sql<{ ref_id: string; vector: number[]; vec_i8: Buffer | null }[]>`
      SELECT ref_id, vector, vec_i8 FROM embeddings WHERE ref_id IN ${sql(items.map((it) => it.id))}`;
    assert.equal(rows.length, items.length);
    for (const row of rows) {
      assert.deepEqual(row.vector, [], "new writes keep legacy vector empty for zero TOAST bloat");
      assert.equal(row.vec_i8?.byteLength, 260, "256d vec_i8 occupies exactly 4 + 256 = 260 bytes");
      assert.ok(decodeInt8Vector(row.vec_i8) !== null);
    }

    // Re-read hits PostgreSQL vec_i8 without calling provider and keeps cosine error < 0.005
    const second = await ensureInt8Embeddings(items);
    assert.equal(provider.hits(), before + 1, "stored vec_i8 is reused without calling provider");
    let maxErr = 0;
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const cRaw = floatCos(rawVecs[i]!, rawVecs[j]!);
        const cI8 = dotInt8(second.get(items[i]!.id)!, second.get(items[j]!.id)!);
        const err = Math.abs(cI8 - cRaw);
        if (err > maxErr) maxErr = err;
      }
      assert.deepEqual(second.get(items[i]!.id), first.get(items[i]!.id));
    }
    assert.ok(maxErr < 0.005, `INT8 quantized cosine error ${maxErr} exceeded 0.005`);
  } finally {
    customReply = null;
  }
});

test("legacy stored float32 vectors remain readable without asking the provider during coexistence", async () => {
  const a = item();
  const b = item();
  const va = [0.6, 0.8, 0, -0.2, 0.5, -0.4, 0.3, 0.1];
  const vb = [0.5, 0.7, 0.1, -0.1, 0.4, -0.3, 0.2, 0.2];
  await storeLegacy(a, `{${va.join(",")}}`);
  await storeLegacy(b, `{${vb.join(",")}}`);
  const before = provider.hits();
  const got = await ensureInt8Embeddings([a, b]);
  assert.equal(provider.hits(), before, "legacy vector fallback reads without calling provider");
  const err = Math.abs(dotInt8(got.get(a.id)!, got.get(b.id)!) - floatCos(va, vb));
  assert.ok(err < 0.005, `legacy fallback cosine error ${err} exceeded 0.005`);
});

test("unusable stored legacy vectors and corrupt vec_i8 payloads still require a valid replacement", async () => {
  for (const vector of ["{}", "{{1,0},{0,1}}", "{1,NULL,0,0}", "{NaN,0,0,0}", "{Infinity,0,0,0}", "{-Infinity,0,0,0}", "[0:3]={1,0,0,0}"]) {
    const it = item();
    await storeLegacy(it, vector);
    const before = provider.hits();
    assertVecClose((await ensureEmbeddings([it])).get(it.id), replacement, 1e-5, vector);
    assert.equal(provider.hits(), before + 1, vector);
  }
  const nanHeader = Buffer.alloc(8);
  nanHeader.writeFloatBE(Number.NaN, 0);
  const negHeader = Buffer.alloc(8);
  negHeader.writeFloatBE(-1, 0);
  for (const bad of [Buffer.alloc(0), Buffer.alloc(4), nanHeader, negHeader]) {
    const it = item();
    await storeCorruptInt8(it, bad);
    const before = provider.hits();
    assertVecClose((await ensureEmbeddings([it])).get(it.id), replacement, 1e-5, `corrupt vec_i8 len=${bad.length}`);
    assert.equal(provider.hits(), before + 1);
  }
});

test("stored text hashes and model identities are still required for reuse", async () => {
  for (const mismatch of ["hash", "model"]) {
    const it = item();
    await storeLegacy(it, "{0,1,0,0}", mismatch === "model" ? `${T}-other` : T, mismatch === "hash" ? sha256("different") : sha256(it.text));
    const before = provider.hits();
    assertVecClose((await ensureEmbeddings([it])).get(it.id), replacement);
    assert.equal(provider.hits(), before + 1);
  }
});

test("an article with the exact text of another stored article takes its vector without a request", async () => {
  const first = item();
  const twin = { id: `${T}-${++serial}`, text: first.text };
  const bytes = Buffer.from(encodeInt8Vector([0, 0, 1, 0]));
  await sql`INSERT INTO embeddings (kind, ref_id, model, text_hash, vector, vec_i8)
    VALUES ('article', ${first.id}, ${T}, ${sha256(first.text)}, '{}'::real[], ${bytes})`;
  const before = provider.hits();
  assertVecClose((await ensureEmbeddings([twin])).get(twin.id), [0, 0, 1, 0]);
  assert.equal(provider.hits(), before);
});

test("an unusable row of a text does not hide a usable one of the same text", async () => {
  const first = item();
  const twin = { id: `${T}-${++serial}`, text: first.text };
  await storeLegacy(first, "{0,0,0,1}");
  await storeLegacy(twin, "{NaN,0,0,0}");
  const before = provider.hits();
  const got = await ensureEmbeddings([first, twin]);
  assertVecClose(got.get(first.id), [0, 0, 0, 1]);
  assertVecClose(got.get(twin.id), [0, 0, 0, 1]);
  assert.equal(provider.hits(), before);
});

test("articles with the same text asked for together buy that text once", async () => {
  const first = item();
  const twin = { id: `${T}-${++serial}`, text: first.text };
  const other = item();
  const before = provider.hits();
  const got = await ensureEmbeddings([first, twin, other]);
  assert.equal(provider.hits(), before + 1);
  assert.deepEqual(asked, [first.text, other.text]);
  for (const it of [first, twin, other]) assertVecClose(got.get(it.id), replacement);
});

test("non-empty legacy vector written during rollback supersedes stale vec_i8 on re-deploy", async () => {
  const it = item();
  const staleI8 = Buffer.from(encodeInt8Vector([1, 0, 0, 0]));
  // Simulates rollback where the old slot revised text_hash + non-empty `vector` without touching `vec_i8`.
  await sql`INSERT INTO embeddings (kind, ref_id, model, text_hash, vector, vec_i8)
    VALUES ('article', ${it.id}, ${T}, ${sha256(it.text)}, '{0,0,1,0}'::real[], ${staleI8})`;
  const before = provider.hits();
  const got = await ensureEmbeddings([it]);
  assert.equal(provider.hits(), before, "fresh legacy vector is read without re-billing");
  assertVecClose(got.get(it.id), [0, 0, 1, 0], 1e-2, "must ignore stale vec_i8 when legacy vector is non-empty");
});

test("text-embedding-v4 reuses stored 1024d legacy vectors at 256d via Matryoshka prefix without re-billing", async () => {
  const it = { id: `${T}-matryoshka-${++serial}`, text: `${T} matryoshka transition text` };
  const vec1024 = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 0.8 : i === 1 ? 0.6 : i === 500 ? 1.0 : 0));
  await sql`INSERT INTO embeddings (kind, ref_id, model, text_hash, vector)
    VALUES ('article', ${it.id}, 'text-embedding-v4', ${sha256(it.text)}, ${vec1024}::real[])`;
  const before = provider.hits();
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    const { ensureInt8Embeddings } = await import('@aihot/backend/providers/embeddings');
    const { closeDb } = await import('@aihot/backend/db');
    try {
      const m = await ensureInt8Embeddings([${JSON.stringify(it)}]);
      const v = m.get(${JSON.stringify(it.id)});
      console.log(JSON.stringify({ dims: v?.data.length ?? 0, q0: v?.data[0] ?? 0, q1: v?.data[1] ?? 0 }));
    } finally { await closeDb(); }
  `], { env: { ...process.env, EMBEDDING_MODEL: "text-embedding-v4", EMBEDDING_DIMS: "256" } });
  const parsed = JSON.parse(stdout) as { dims: number; q0: number; q1: number };
  assert.equal(provider.hits(), before, "1024d text-embedding-v4 row must be reused at 256d with zero API call");
  assert.equal(parsed.dims, 256);
  assert.ok(parsed.q0 > 100 && parsed.q1 > 70, `expected first 256d prefix preserved, got ${JSON.stringify(parsed)}`);
});
