import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { addDays, beijingDate, beijingAt } from "@aihot/contracts/time";
import { identityKeyForUrl } from "@aihot/backend/lib/url";
import { EDITION_TIMES } from "@aihot/site";
import { pollFor } from "./poll.ts";
import { stub } from "./setup.ts";

process.env.AIHOT_NEW_CONTENT_SINCE = new Date(Math.floor(Date.now() / 1000) * 1000 - 2 * 3600_000).toISOString();
process.env.ALLOW_PRIVATE_NETWORK_FETCH = "true";
process.env.PREFILTER_MODEL = "default";
process.env.LLM_MODEL = "recovery-fixture";
process.env.LLM_API_KEY = "local-stub";
const { newContentSince } = await import("@aihot/backend/operations/new-content");
const { sql, closeDb } = await import("@aihot/backend/db");
const { enqueue, ensureQueue, getBoss, QUEUES, stopBoss } = await import("@aihot/backend/jobs/queue");
const { composeDaily, composeDueReports } = await import("@aihot/backend/reports/compose");
const { autoReleaseUnknownReceipts } = await import("@aihot/backend/operations/recover");
const { paidRequest, ProviderRejectedError, ReceiptUnknownError, logicalKeyFor, completeReceipt, rejectReceivedResponse } = await import("@aihot/backend/providers/receipts");
const { processArticle, queueProcessing } = await import("@aihot/backend/jobs/content");
const { publishArticle } = await import("@aihot/backend/publication/publish");
const { upsertMaterial } = await import("@aihot/backend/content/materials");
const cutoff = newContentSince!;
const prior = new Date(cutoff.getTime() - 1000);
after(async () => { await stopBoss(); await closeDb(); });

async function startWorker() {
  const worker = spawn(process.execPath, ["apps/worker/src/main.ts"], { env: { ...process.env, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(worker, "exit");
  const logs: string[] = [];
  createInterface({ input: worker.stdout }).on("line", line => logs.push(line));
  createInterface({ input: worker.stderr }).on("line", line => logs.push(line));
  const stop = async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGTERM");
    const [code] = await exited;
    assert.equal(code, 0, logs.join("\n"));
  };
  try {
    await pollFor(() => {
      assert.equal(worker.exitCode, null, logs.join("\n"));
      return logs.some(line => line.includes('"msg":"worker started"'));
    }, "the worker to start", 25_000);
  } catch (error) {
    if (worker.exitCode === null) await stop();
    throw error;
  }
  return stop;
}

test("worker starts and restarts without claiming old work or revising old articles", async () => {
  let site = "";
  const rss = http.createServer((req, res) => {
    if (req.url !== "/feed") { res.writeHead(404).end(); return; }
    const list = [
      ["old-existing", new Date(cutoff.getTime() + 1000), "Changed headline for the old identity"],
      ["old-unseen", prior, "Unseen but older than the cutoff"],
      ["boundary", cutoff, "Today's weather in a fictional country"],
      ["without-date", null, "Historical-looking item with no source date"],
    ] as const;
    res.setHeader("Content-Type", "application/rss+xml");
    res.end(`<rss version="2.0"><channel><title>Recovery fixture</title>${list.map(([path, date, title]) =>
      `<item><title>${title}</title><link>${site}/${path}</link><guid>${site}/${path}</guid>${
        date ? `<pubDate>${date.toUTCString()}</pubDate>` : ""
      }<description>This fictional local weather announcement describes rainfall and farm visits without any connection to technology or industry.</description></item>`).join("")}</channel></rss>`);
  });
  rss.listen(0, "127.0.0.1");
  await once(rss, "listening");
  const endpoint = rss.address();
  assert(endpoint && typeof endpoint !== "string");
  site = `http://127.0.0.1:${endpoint.port}`;
  const llm = await stub(() => ({ choices: [{ message: { content: JSON.stringify({ label: "BLOCK", reason: "Fixture unrelated to technology" }) } }] }));
  process.env.LLM_BASE_URL = `${llm.url}/v1`;
  const source = "recovery-fixture";
  const article = "old-recovery-fixture";
  let stop: (() => Promise<void>) | null = null;
  try {
    await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,config,cursor,next_fetch_at)
      VALUES (${source}, 'Fixture', 'rss','T1','editorial',${sql.json({ feedUrl: `${site}/feed`, summaryIsBody: true })},
        ${sql.json({ initializedAt: prior.toISOString() })}, now() + interval '1 day')`;
    const url = `${site}/old-existing`;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, discovered_at, published_at, timeline_at)
      VALUES (${article}, ${source}, ${identityKeyForUrl(url)}, ${url}, 'Original archived title', ${prior}, ${prior}, ${prior})`;
    await assert.rejects(upsertMaterial({ sourceId: source, url, title: "Mutation", publishedAt: cutoff, via: "fetch" }), /outside the new-content/i);
    assert.equal(await queueProcessing(article), null);
    assert.equal((await processArticle(article)).state, "outside-new-content-window");
    const boss = await getBoss();
    await ensureQueue(QUEUES.fetchSource);
    const old = await boss.send(QUEUES.fetchSource, { sourceId: source }, { singletonKey: source });
    assert(old);
    const enqueueNew = () => enqueue(QUEUES.fetchSource, { sourceId: source }, { singletonKey: source });
    assert(await enqueueNew(), "the old singleton does not block the recovery producer");
    assert.equal(await enqueueNew(), null, "the new job has its own deduplication");
    stop = await startWorker();
    await pollFor(async () => {
      const [row] = await sql`SELECT processing_state FROM articles WHERE url = ${`${site}/boundary`}`;
      return row?.processing_state === "blocked";
    }, "the boundary article to be processed", 25_000);
    assert.equal(llm.hits(), 1);
    const [fixture] = await sql`SELECT title, revision, processing_state FROM articles WHERE id = ${article}`;
    assert.deepEqual({ ...fixture }, { title: "Original archived title", revision: 1, processing_state: "new" });
    assert.equal((await sql`SELECT id FROM articles WHERE source_id = ${source}`).length, 2);
    assert.equal((await boss.getJobById(QUEUES.fetchSource, old))?.state, "created");
    const currentStop = stop;
    stop = null;
    await currentStop();
    const repeat = await enqueueNew();
    assert(repeat);
    stop = await startWorker();
    await pollFor(async () => (await boss.getJobById(QUEUES.fetchSource, repeat))?.state === "completed", "the repeated fetch to finish", 25_000);
    const [finished] = await sql`SELECT output FROM pgboss.job WHERE id = ${repeat}`;
    assert.equal(finished?.output?.created, 0);
    assert.equal(llm.hits(), 1);
    assert.equal((await sql`SELECT id FROM articles WHERE source_id = ${source}`).length, 2);
    assert.equal((await boss.getJobById(QUEUES.fetchSource, old))?.state, "created");
    const [registry] = await sql`SELECT value FROM settings WHERE key = 'worker.schedules'`;
    assert.deepEqual(Object.keys(registry!.value).sort(), ["content.sweep", "ops.recover", "reports.compose", "sources.schedule"]);
  } finally {
    try { if (stop) await stop(); } finally { await llm.close(); await new Promise<void>(resolve => rss.close(() => resolve())); }
  }
});

test("the entire Beijing edition window must follow the cutoff", async () => {
  const day = beijingDate(cutoff);
  const earliest = beijingAt(day, EDITION_TIMES.daily) >= cutoff ? addDays(day, 1) : addDays(day, 2);
  const priorEdition = addDays(earliest, -1);
  const historicalDay = addDays(day, -17);
  await sql`INSERT INTO reports (kind,key,window_start,window_end,content,generated_at) VALUES
    ('daily',${historicalDay},${prior},${prior},'{}',${prior})`;
  for (const date of [addDays(day, -16), addDays(day, -1), day, priorEdition]) {
    await assert.rejects(composeDaily(date), /outside the new-content/i);
  }
  const scan = await composeDueReports(beijingAt(priorEdition, EDITION_TIMES.daily));
  assert.deepEqual(scan.generated, []);
  assert.deepEqual(scan.failed, []);
  // With no judged material, the first wholly post-boundary edition reaches the real composer.
  await assert.rejects(composeDaily(earliest), /nothing judged/);
  const at = new Date(beijingAt(earliest, EDITION_TIMES.daily).getTime() - 3600_000);
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,next_fetch_at)
    VALUES ('report-recovery-source','Report fixture','rss','T1','editorial','2100-01-01')`;
  const { articleId } = await upsertMaterial({ sourceId: "report-recovery-source", url: "https://example.test/new-issue",
    title: "A new fictional model launch", bodyText: "A new fictional model launch.", bodyStatus: "ok",
    via: "fetch", publishedAt: at, discoveredAt: at });
  await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected)
    VALUES (${articleId},1,'rule','pass','industry','新模型发布','发布了一款用于测试的新模型',86,true)`;
  await publishArticle(articleId, { releasedAt: at });
  const current = await composeDueReports(beijingAt(earliest, EDITION_TIMES.daily));
  assert.deepEqual(current.generated, [`daily:${earliest}`]);
  const rows = await sql`SELECT key FROM reports WHERE kind = 'daily' ORDER BY key`;
  assert.deepEqual(rows.map(r => r.key), [historicalDay, earliest]);
});

test("transport and gateway uncertainty block all automatic attempts even when the logical key changes", async () => {
  const req = { service: "llm", purpose: "recovery-fixture", subject: "article:recovery-unknown@1", identity: { phase: 1 } };
  let calls = 0;
  const dropped = async () => { calls++; throw new ProviderRejectedError("upstream timed out", 504, true); };
  await assert.rejects(paidRequest(req, dropped), ReceiptUnknownError);
  assert.deepEqual(await autoReleaseUnknownReceipts(Date.now() + 3600_000), { released: 0, requeued: 0 });
  await assert.rejects(paidRequest(req, dropped), ReceiptUnknownError);
  await assert.rejects(paidRequest({ ...req, identity: { phase: 2 } }, dropped), ReceiptUnknownError);
  assert.equal(calls, 1);
  const rows = await sql`SELECT status, attempts FROM receipts WHERE subject = ${req.subject}`;
  assert.deepEqual(rows.map(r => ({ ...r })), [{ status: "unknown", attempts: 1 }]);
});

test("a failed paid call is not repeated during recovery", async () => {
  const req = { service: "llm", purpose: "recovery-fixture", subject: "article:recovery-refusal@1", identity: { phase: 3 } };
  let calls = 0;
  const refused = async () => { calls++; throw new ProviderRejectedError("rate limit", 429, true); };
  await assert.rejects(paidRequest(req, refused), ProviderRejectedError);
  await assert.rejects(paidRequest(req, refused), /repeat paid attempts/i);
  assert.equal(calls, 1);
});

test("reusing a pre-boundary paid answer never modifies its historical receipt", async () => {
  const req = { service: "llm", purpose: "recovery-fixture", subject: "article:recovery-reuse@1", identity: { phase: 4 } };
  const [row] = await sql`INSERT INTO receipts (logical_key,service,purpose,subject,status,response,created_at,updated_at)
    VALUES (${logicalKeyFor(req)},${req.service},${req.purpose},${req.subject},'received',${sql.json({ cached: true })},${prior},${prior})
    RETURNING id`;
  const outcome = await paidRequest(req, async () => { throw new Error("must reuse the saved answer"); });
  assert.equal(outcome.reused, true);
  await completeReceipt(sql, row!.id);
  await completeReceipt(sql, row!.id, "cached");
  await rejectReceivedResponse(row!.id, "fixture cannot use a historical answer");
  const [after] = await sql`SELECT status, response, updated_at FROM receipts WHERE id = ${row!.id}`;
  assert.equal(after?.status, "received");
  assert.deepEqual(after?.response, { cached: true });
  assert.equal(after?.updated_at.toISOString(), prior.toISOString());
});
