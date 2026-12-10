// Malformed optional client data must not break cookie parsing or drop valid ingest entries;
// retired engine admin routes stay 404 and never admit legacy session cookies.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { parseCookies } from "@aihot/backend/admin/auth";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { buildApp } from "../apps/api/src/app.ts";

process.env.INGEST_TOKEN = "private-route-test-ingest-token";
const app = await buildApp();
after(async () => {
  await app.close();
  await stopBoss();
  await closeDb();
});

test("malformed cookies leave valid cookies readable, never admit preview/admin access, and retired admin endpoints return 404", async () => {
  assert.deepEqual(parseCookies("unrelated=%; aihot_reader=valid-token; another=%E0%A4"), { aihot_reader: "valid-token" });

  for (const path of ["/api/admin/preview", "/api/admin/page-access"]) {
    for (const cookie of ["unrelated=%", "aihot_admin=legacy-session; unrelated=%E0%A4", "aihot_reader=forged; unrelated=%"]) {
      const denied = await app.inject({ url: path, headers: { cookie } });
      assert.equal(denied.statusCode, 401, `${path} ${cookie}`);
      assert.equal(denied.headers["cache-control"], "private, no-store", path);
    }
  }

  for (const [method, url] of [
    ["GET", "/api/admin/me"],
    ["GET", "/api/admin/sources"],
    ["POST", "/api/admin/sources"],
    ["GET", "/api/auth/login?return=%2Fadmin"],
    ["GET", "/api/auth/options"],
    ["POST", "/api/auth/password"],
    ["POST", "/api/auth/logout"],
  ] as const) {
    assert.equal((await app.inject({ method, url })).statusCode, 404, `${method} ${url}`);
  }
});

test("ingest skips malformed entries and still accepts and deduplicates the valid entries in their batch", async () => {
  const sourceId = `ingest-${tag()}`;
  const url = `https://example.com/${sourceId}`;
  const payload = {
    sourceId,
    items: [null, false, 7, "invalid", [], {}, { title: "valid", url }, null, { title: "duplicate", url: `${url}?utm_source=duplicate` }],
  };
  const denied = await app.inject({ method: "POST", url: "/api/ingest/items", payload });
  assert.equal(denied.statusCode, 401);
  const headers = { authorization: `Bearer ${process.env.INGEST_TOKEN}` };
  const first = await app.inject({ method: "POST", url: "/api/ingest/items", headers, payload });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.json(), { ok: true, created: 1 });
  const again = await app.inject({ method: "POST", url: "/api/ingest/items", headers, payload });
  assert.equal(again.statusCode, 200);
  assert.deepEqual(again.json(), { ok: true, created: 0 });
  const articles = await sql<{ title: string; url: string }[]>`SELECT title, url FROM articles WHERE source_id = ${sourceId}`;
  assert.deepEqual(articles.map((row) => ({ ...row })), [{ title: "valid", url }]);
  const [source] = await sql<{ participation_mode: string }[]>`SELECT participation_mode FROM sources WHERE id = ${sourceId}`;
  assert.equal(source!.participation_mode, "isolated");
});
