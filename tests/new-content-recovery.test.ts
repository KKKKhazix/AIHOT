import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import http from "node:http";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { addDays, beijingDate, beijingAt } from "@aihot/contracts/time";
import { identityKeyForUrl } from "@aihot/backend/lib/url";
import { EDITION_TIMES } from "@aihot/site";
import { pollFor } from "./poll.ts";
import { embeddingsStub, stub } from "./setup.ts";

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
const { mediaUrlHash } = await import("@aihot/backend/media/revocations");
const { upsertMaterial } = await import("@aihot/backend/content/materials");
const cutoff = newContentSince!;
const prior = new Date(cutoff.getTime() - 1000);
after(async () => { await stopBoss(); await closeDb(); });

async function startWorker(overrides: NodeJS.ProcessEnv = {}) {
  const worker = spawn(process.execPath, ["apps/worker/src/main.ts"], { env: { ...process.env, NODE_ENV: "test", ...overrides }, stdio: ["ignore", "pipe", "pipe"] });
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

test("approved editorial grouping uses its own queue, graph, ledger and daily candidates", async () => {
  const model = await stub(() => ({ choices: [{ message: { content: '{"addsValue":true}' } }] }));
  const embeddings = await embeddingsStub();
  const dir = await mkdtemp(join(tmpdir(), "recovery-group-test-"));
  const manifestPath = join(dir, "manifest.json");
  const since = cutoff;
  const reference = new Date(+since + 2 * 3600_000);
  const before = new Date(+since - 1);
  const after = new Date(+since + 1);
  const batch = "editorial-test";
  const queue = `events.group.recovery.${batch}`;
  const boss = await getBoss();
  const frame = { title: "虚构光谱引擎发布", subject: "虚构实验室", action: "发布", object: "光谱引擎" };
  const title = "虚构实验室发布光谱引擎";
  const summary = "一个合成的测试发布包含可引用的事件事实";
  const scope = { scope: "single", fact: frame };
  const run = promisify(execFile);
  const env = {
    ...process.env, AIHOT_NEW_CONTENT_SINCE: since.toISOString(), AIHOT_RECOVERY_GROUP_ENABLED: "true",
    AIHOT_RECOVERY_GROUP_MANIFEST: manifestPath, COLLECT_ENABLED: "false", GROUP_MODEL: "default",
    LLM_BASE_URL: `${model.url}/v1`, LLM_API_KEY: "stub-key", TZ: "America/Los_Angeles",
  };
  let stop: (() => Promise<void>) | null = null;

  async function article(id: string, at: Date | null, discovered: Date, opts: {
    url?: string; source?: string; backfill?: boolean; dateOnly?: boolean; selected?: boolean; cover?: string; publish?: boolean;
  } = {}) {
    const url = opts.url ?? `https://example.test/${id}`;
    const source = opts.source ?? "batch-source";
    const timeline = at ?? discovered;
    await sql`INSERT INTO articles (id, source_id, identity_key, url, title, revision, body_text, body_status, cover, processing_state,
        published_at, publication_time, discovered_at, created_at, timeline_at, backfill)
      VALUES (${id}, ${source}, ${`fixture:${id}`}, ${url}, ${title}, 1, ${summary}, 'ok', ${opts.cover ? sql.json({ url: opts.cover }) : null}, 'analyzed',
        ${at}, ${opts.dateOnly && at ? at.toISOString().slice(0, 10) : at?.toISOString() ?? null}, ${discovered}, ${discovered}, ${timeline}, ${opts.backfill ?? false})`;
    const [analysis] = await sql<{ id: number }[]>`
      INSERT INTO analyses (article_id,input_revision,origin,relevance,category,title_zh,summary_zh,reason_zh,score,selected,output)
      VALUES (${id},1,'rule','pass','industry',${title},${summary},'测试',95,${opts.selected ?? true},${sql.json(scope)}) RETURNING id`;
    if (opts.publish !== false) await publishArticle(id, id === "batch-old" ? { releasedAt: reference } : {});
    return { articleId: id, revision: 1, analysisId: analysis!.id };
  }

  async function child<T>(expression: string, changes: NodeJS.ProcessEnv = {}): Promise<T> {
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
      import { closeDb } from "@aihot/backend/db";
      try { console.log(JSON.stringify(await (${expression}))); } finally { await closeDb(); }`],
      { env: { ...env, ...changes } });
    return JSON.parse(stdout);
  }

  try {
    await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at,site_fulltext)
      VALUES ('batch-source','Editorial fixture','rss','T1','editorial','2100-01-01',true),
        ('batch-sibling','Other editorial fixture','rss','T2','editorial','2100-01-01',false)`;
    const old = await article("batch-old", before, before);
    const [story] = await sql`INSERT INTO stories(public_id,title,first_report_at,latest_at,created_at)
      VALUES (gen_random_uuid(),${title},${before},${before},${before}) RETURNING id`;
    const [fact] = await sql`INSERT INTO facts(public_id,story_id,title,subject,action,object,created_at)
      VALUES ('batch-old-fact', ${story!.id}, ${title}, ${frame.subject}, ${frame.action}, ${frame.object}, ${before}) RETURNING id`;
    await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${fact!.id}, ${old.articleId}, 'primary')`;
    await sql`INSERT INTO grouping_decisions(article_id,fact_id,story_id,verdict,created_at)
      VALUES (${old.articleId},${fact!.id},${story!.id},'new-story',${before})`;
    await publishArticle(old.articleId, { releasedAt: reference });
    const beforeGraph = await sql`SELECT (SELECT to_jsonb(s) FROM stories s WHERE s.id = ${story!.id}) AS story,
      (SELECT to_jsonb(f) FROM facts f WHERE f.id = ${fact!.id}) AS fact,
      (SELECT to_jsonb(p) FROM publications p WHERE p.article_id = ${old.articleId}) AS publication,
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY seq) FROM selected_ledger l WHERE l.article_id = ${old.articleId}) AS ledger`;

    const at = await article("batch-at", since, since);
    const plus = await article("batch-plus", after, after, { url: "https://example.test/batch-at", source: "batch-sibling", publish: false });
    const pending = await article("batch-pending", after, after, { publish: false });
    const oldReceipt = await article("batch-receipt", after, after);
    const minuteAgo = new Date(+reference - 60_000);
    const unapproved = await article("batch-unapproved", minuteAgo, minuteAgo, { selected: false });
    const mediaUrl = "https://example.test/revoked.png";
    const mediaConflict = await article("batch-media", after, after, { cover: mediaUrl });
    const denied = await Promise.all([
      article("batch-minus", before, after), article("batch-missing", null, after),
      article("batch-one-clock", after, before), article("batch-date-only", after, after, { dateOnly: true }),
      article("batch-backfill", after, after, { backfill: true }),
      article("batch-old-url", after, after, { url: "https://example.test/batch-old", source: "batch-sibling" }),
    ]);
    const linked = await article("batch-old-link", after, after);
    await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES (${fact!.id}, ${linked.articleId}, 'mention')`;
    const wrongRevision = await article("batch-wrong-revision", after, after);
    const wrongAnalysis = await article("batch-wrong-analysis", after, after);
    denied.push(linked, { ...wrongRevision, revision: wrongRevision.revision + 1 }, { ...wrongAnalysis, analysisId: wrongAnalysis.analysisId + 1 });
    await sql`INSERT INTO media_revocations(url_hash,expires_at)
      VALUES (${mediaUrlHash(mediaUrl)}, now() + interval '1 day')`;
    await sql`INSERT INTO receipts(logical_key,service,purpose,subject,status,response,created_at,updated_at)
      VALUES ('legacy-grouping-fixture','llm','group_gray',${`article:${oldReceipt.articleId}:fact`},'received','{}',${before},${before})`;

    const [water] = await sql`SELECT (SELECT max(id) FROM stories) AS stories,
      (SELECT max(id) FROM facts) AS facts, (SELECT max(id) FROM grouping_decisions) AS decisions`;
    const startedAt = new Date(+since + 3600_000);
    const manifest = { since: env.AIHOT_NEW_CONTENT_SINCE, startedAt: startedAt.toISOString(), batch, highWater: water,
      articles: [at, plus, pending, oldReceipt, mediaConflict, ...denied], maxModelCalls: 1 };
    await writeFile(manifestPath, JSON.stringify(manifest));
    await assert.rejects(child('import("@aihot/backend/operations/recovery-group")', { AIHOT_NEW_CONTENT_SINCE: "" }), /requires AIHOT_NEW_CONTENT_SINCE/);
    await assert.rejects(child('import("@aihot/backend/operations/recovery-group")', { INDEXNOW_SUBMIT_ENABLED: "true" }), /delivery switches off/);
    await boss.createQueue(QUEUES.group);
    for (const [retryLimit, fail] of [[0, true], [1, true], [0, false]] as const) {
      const seeded = await boss.send(QUEUES.group, { articleId: at.articleId }, { retryLimit, retryDelay: 120 });
      assert(seeded);
      const [claimed] = await boss.fetch(QUEUES.group);
      assert.equal(claimed?.id, seeded);
      if (fail) await boss.fail(QUEUES.group, seeded);
    }
    for (const priority of [0, 2_000_000]) await boss.send(QUEUES.group, { articleId: at.articleId }, { priority, startAfter: 1 });
    const oldJobs = await sql`SELECT * FROM pgboss.job WHERE name = ${QUEUES.group} ORDER BY id`;
    assert.deepEqual([...new Set(oldJobs.map((job) => job.state))].sort(), ["active", "created", "failed", "retry"]);

    type SharedQueue = typeof QUEUES.analyze | typeof QUEUES.extractBody | typeof QUEUES.fetchSource;
    const key = `${manifest.since}:shared-fixture`;
    async function sharedJob(name: SharedQueue, state: string, createdAt: Date, singletonKey?: string) {
      await ensureQueue(name);
      const data = name === QUEUES.fetchSource ? { sourceId: "shared-fixture" } : { articleId: "shared-fixture" };
      const id = await boss.send(name, data, { priority: 1_000_100, singletonKey, startAfter: "2100-01-01T00:00:00Z" });
      assert(id);
      await sql`UPDATE pgboss.job SET state = ${state}::pgboss.job_state, created_on = ${createdAt} WHERE id = ${id}`;
      return id;
    }
    const sharedHistory = [
      await sharedJob(QUEUES.analyze, "completed", after, key),
      await sharedJob(QUEUES.extractBody, "completed", since, key),
      await sharedJob(QUEUES.fetchSource, "failed", after, key),
    ];
    const historicalSharedJobs = () => sql`SELECT * FROM pgboss.job WHERE id = ANY(${sharedHistory}::uuid[]) ORDER BY id`;
    const sharedSnapshot = await historicalSharedJobs();
    const bind = () => child(`import("@aihot/backend/jobs/queue").then(async q => {
      try { await q.registerRecoveryBatch(await q.getBoss()); } finally { await q.stopBoss(); }
    })`);
    for (const [state, createdAt, singleton] of [
      ["completed", before, key],
      ["completed", after, "wrong-prefix:fixture"],
      ["failed", after, undefined],
      ["created", after, key],
      ["retry", after, key],
      ["active", after, key],
    ] as const) {
      const id = await sharedJob(QUEUES.fetchSource, state, createdAt, singleton);
      await assert.rejects(bind(), /shared job/, state);
      assert.ok(!(await boss.getQueue(queue)));
      await boss.deleteJob(QUEUES.fetchSource, id);
    }

    const observe = async (name: string, articleId: string) => {
      const [job] = await sql`SELECT state, output FROM pgboss.job WHERE name = ${name}
        AND data->>'articleId' = ${articleId} ORDER BY created_on DESC LIMIT 1`;
      return job?.state === "completed" || job?.state === "failed" ? job : null;
    };
    const submit = (id: string) => enqueue(QUEUES.analyze, { articleId: id }, { singletonKey: id });
    const outcome = (id: string) => pollFor(() => observe(queue, id), `grouping ${id}`, 25_000);
    const projection = async (id: string) => (await sql`SELECT visibility, eligible, selected, seat, fact_id, visible_after FROM publications WHERE article_id = ${id}`)[0]!;
    assert.deepEqual({ ...await projection(at.articleId) }, { visibility: "public", eligible: true, selected: false, seat: true, fact_id: null, visible_after: null });
    stop = await startWorker(env);
    assert.equal((await outcome(at.articleId)).state, "completed");
    assert.equal((await sql`SELECT FROM pgboss.job WHERE name = ${QUEUES.analyze} AND data->>'articleId' = ${at.articleId}`).length, 0);
    const chosen = await projection(at.articleId);
    assert.equal(chosen.selected, true);
    assert.equal(chosen.seat, true);
    assert(chosen.visible_after <= new Date());
    assert.notEqual(chosen.fact_id, fact!.id);
    assert.equal((await sql`SELECT op FROM selected_ledger WHERE article_id = ${at.articleId}`)[0]?.op, "upsert");
    const { buildApp } = await import("../apps/api/src/app.ts");
    const publicApi = await buildApp();
    try {
      const result = await publicApi.inject("/api/v1/items?mode=selected&window=7d");
      assert.equal(result.statusCode, 200);
      assert(result.body.includes(at.articleId));
      assert(result.body.includes(old.articleId));
    } finally {
      await publicApi.close();
    }

    const held = await outcome(oldReceipt.articleId);
    assert.equal(held.state, "failed");
    assert.match(JSON.stringify(held.output), /unsettled grouping receipt/);
    const groupingJobs = async (ids: string[]) => [...await sql`SELECT id, state FROM pgboss.job WHERE name = ${queue}
      AND data->>'articleId' = ANY(${ids}::text[]) ORDER BY id`];
    const heldIds = [at.articleId, oldReceipt.articleId];
    const firstRun = await groupingJobs(heldIds);
    assert.equal(firstRun.length, 2);
    assert.deepEqual(await groupingJobs([plus.articleId, pending.articleId]), []);

    const currentStop = stop;
    stop = null;
    await currentStop();
    await publishArticle(plus.articleId);
    await publishArticle(pending.articleId);
    const pendingJob = await boss.send(queue, { ...pending, since: manifest.since, batch }, {
      priority: 1_000_100, singletonKey: "already-queued-fixture", startAfter: "2100-01-01T00:00:00Z",
    });
    assert(pendingJob);
    stop = await startWorker(env);
    assert.equal((await outcome(plus.articleId)).state, "completed");
    assert.equal((await projection(plus.articleId)).fact_id, chosen.fact_id);
    assert.deepEqual(await groupingJobs([pending.articleId]), [{ id: pendingJob, state: "created" }]);
    assert.deepEqual(await groupingJobs(heldIds), firstRun);
    // The analysis producer also observes the same prior job and does not retry it.
    await submit(oldReceipt.articleId);
    const analyzed = await pollFor(() => observe(QUEUES.analyze, oldReceipt.articleId), "receipt-fixture analysis job");
    assert.equal(analyzed.output?.state, "pass", JSON.stringify(analyzed));
    assert.deepEqual(await groupingJobs(heldIds), firstRun);
    assert.deepEqual(await groupingJobs([mediaConflict, unapproved, ...denied].map((item) => item.articleId)), []);
    const payload = { ...at, since: manifest.since, batch };
    const duplicate = await boss.send(queue, payload, { priority: 1_000_500, singletonKey: "duplicate-fixture" });
    const malformed = await boss.send(queue, { ...payload, signalOnly: true }, { priority: 1_000_500, singletonKey: "invalid-fixture" });
    assert(duplicate && malformed);
    await pollFor(async () => (await boss.getJobById(queue, malformed!))?.state === "failed", "invalid payload to fail");
    await pollFor(async () => (await boss.getJobById(queue, duplicate!))?.state === "completed", "duplicate to settle without work");
    assert.equal((await sql`SELECT count(*)::int AS n FROM grouping_decisions WHERE article_id = ${at.articleId}`)[0]?.n, 1);
    assert.equal(model.hits(), 0);
    assert.equal(embeddings.hits(), 0);
    assert.deepEqual(await sql`SELECT * FROM pgboss.job WHERE name = ${QUEUES.group} ORDER BY id`, oldJobs);
    assert.deepEqual(await historicalSharedJobs(), sharedSnapshot);
    assert.equal((await sql`SELECT count(*)::int AS n FROM pgboss.job
      WHERE name IN ('notify.selected','media.prepare','events.group-signal','events.rematch','events.digest')`)[0]?.n, 0);
    assert.equal((await sql`SELECT count(*)::int AS n FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
      WHERE r.logical_key = 'legacy-grouping-fixture'`)[0]?.n, 0);
    assert.equal((await sql`SELECT status FROM receipts WHERE logical_key = 'legacy-grouping-fixture'`)[0]?.status, "received");
    assert.equal((await sql`SELECT count(*)::int AS n FROM media_revocations`)[0]?.n, 1);
    assert.deepEqual(await sql`SELECT (SELECT to_jsonb(s) FROM stories s WHERE s.id = ${story!.id}) AS story,
      (SELECT to_jsonb(f) FROM facts f WHERE f.id = ${fact!.id}) AS fact,
      (SELECT to_jsonb(p) FROM publications p WHERE p.article_id = ${old.articleId}) AS publication,
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY seq) FROM selected_ledger l WHERE l.article_id = ${old.articleId}) AS ledger`, beforeGraph);

    const stopForReport = stop;
    stop = null;
    await stopForReport();
    const bounds = [new Date(+reference - 3600_000).toISOString(), new Date(+reference + 3600_000).toISOString()];
    const selected = await child<{ id: string }[]>(`import("@aihot/backend/reports/edition")
      .then(r => r.periodReports(new Date(${JSON.stringify(bounds[0])}), new Date(${JSON.stringify(bounds[1])})))`);
    assert(selected.some(({ id }) => id === at.articleId));
    assert(!selected.some(({ id }) => id === old.articleId));
    const day = beijingDate(since);
    const first = beijingAt(day, EDITION_TIMES.daily) >= since ? addDays(day, 1) : addDays(day, 2);
    const empty = addDays(first, 1);
    const compose = (key: string) => child<{ key: string; entries: number }>(`import("@aihot/backend/reports/compose")
      .then(r => r.composeDaily(${JSON.stringify(key)}))`);
    await assert.rejects(compose(addDays(first, -1)), /outside the new-content/i);
    await assert.rejects(compose(empty), /nothing judged/);
    const issueTime = new Date(+beijingAt(first, EDITION_TIMES.daily) + 60_000);
    await article("batch-empty-edition", issueTime, issueTime, { selected: false });
    assert.deepEqual(await compose(empty), { key: empty, entries: 0 });
    assert.deepEqual(await compose(empty), { key: empty, entries: 0 });
    assert.equal((await sql`SELECT revision FROM reports WHERE kind = 'daily' AND key = ${empty}`)[0]?.revision, 1);

    const pay = (item: typeof at, suffix: string, user = "Synthetic test prompt") => child<{ data: { addsValue: boolean }; reused: boolean }>(`
      Promise.all([import("@aihot/backend/providers/llm"), import("zod")]).then(([{ chatJson }, { z }]) => chatJson({
        model: "default", purpose: "group_gray", subject: ${JSON.stringify(`article:${item.articleId}:${suffix}`)},
        recovery: ${JSON.stringify({ ...item, since: manifest.since, batch })},
        attemptTag: ${JSON.stringify(item.articleId)}, promptVersion: "fixture", system: "Fixture", user: ${JSON.stringify(user)},
        schema: z.object({ addsValue: z.boolean() })
      }))`);
    await assert.rejects(pay(oldReceipt, "fact"), /prior or unsettled grouping receipt/);
    assert.equal((await pay(at, "fact")).data.addsValue, true);
    assert.equal((await pay(at, "fact")).reused, true);
    await assert.rejects(pay(at, "story"), /grouping request key conflict/);
    await assert.rejects(pay(at, "story", "Another synthetic prompt"), /grouping call budget unavailable/);
    assert.equal(model.hits(), 1);

    // An alias into the batch makes the entire story invalid, even though its known members still match.
    const [newFact] = await sql`SELECT story_id FROM facts WHERE id = ${chosen.fact_id}`;
    await sql`INSERT INTO story_aliases(public_id,story_id) VALUES (gen_random_uuid(), ${newFact!.story_id})`;
    await assert.rejects(child(`import("@aihot/backend/reports/edition")
      .then(r => r.periodReports(new Date(${JSON.stringify(bounds[0])}), new Date(${JSON.stringify(bounds[1])})))`), /unowned association/);
  } finally {
    if (stop) await stop();
    await Promise.all([model.close(), embeddings.close(), rm(dir, { recursive: true, force: true })]);
  }
});
