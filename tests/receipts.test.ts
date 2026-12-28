import { pollFor } from "./poll.ts";
// Paid requests: an answer already received is reused, every request actually sent counts against the
// budget (retries of one logical request included), a lost answer is bought again at most once, an
// answer cut off at the output limit says so, and the valve stops calls before they are sent.
import { gate, Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { z } from "zod";
import { closeDb, sql } from "@aihot/backend/db";
import { chatJson } from "@aihot/backend/providers/llm";
import { embeddingsAvailable, ensureEmbeddings } from "@aihot/backend/providers/embeddings";
import { estimatedCharge, freshTokens } from "@aihot/backend/providers/prices";
import { assertAccepted, completeReceipt, failureKind, isArchivedReceiptResponse, isProviderUnavailable, ModelUnavailableError, ProviderRejectedError, BudgetExceededError, logicalKeyFor, markStalePendingReceipts, ModelOutputError, paidRequest, providerStopKey, pruneCompletedReceiptResponses, ReceiptArchivedError, ReceiptBusyError, ReceiptUnknownError, stopsBatchRun } from "@aihot/backend/providers/receipts";
import { autoReleaseUnknownReceipts } from "@aihot/backend/operations/recover";

const usage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
let answer: (hit: number) => string = () => '{"ok":true}';
const provider = await stub((hit) => ({ id: `stub-${hit}`, choices: [{ message: { content: answer(hit) } }], usage }));
process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";

const ask = (subject: string) =>
  chatJson({ model: "deepseek-flash", purpose: "invariant_test", subject, promptVersion: "t1", system: "s", user: `input ${subject}`, schema: z.object({ ok: z.boolean() }) });

after(async () => {
  await provider.close();
  await closeDb();
});

// HTTP 429 also carries account/plan refusals; the same "insufficient_quota" code means
// temporary TPM throttling at DashScope. A generic quota match gets both decisions wrong.
test("429 distinguishes documented spending refusals from request and token rate limits", () => {
  const cases: [string, unknown, "refused" | "outage"][] = [
    ["llm", { type: "GoUsageLimitError", message: "Go usage limit exceeded" }, "refused"],
    ["llm", { type: "error", error: { type: "GoUsageLimitError", message: "Go usage limit exceeded" } }, "refused"],
    ["llm", { error: { type: "FreeUsageLimitError", message: "Rate limit exceeded. Please try again later." } }, "refused"],
    ["zhipu", { error: { code: "1113", message: "account unavailable" } }, "refused"],
    ["zhipu", { error: { code: 1308, message: "usage window exhausted" } }, "refused"],
    ["zhipu", { error: { code: "1309", message: "subscription expired" } }, "refused"],
    ["zhipu", { error: { code: "1310", message: "weekly or monthly limit reached" } }, "refused"],
    ["dashscope", { code: "BudgetLimitExceeded", message: "budget reached" }, "refused"],
    ["dashscope", { error: { code: "PrepaidBillOverdue", message: "service expired" } }, "refused"],
    ["dashscope", { error: { code: "PostpaidBillOverdue", message: "service expired" } }, "refused"],
    ["dashscope", { code: "CommodityNotPurchased", message: "subscription missing" }, "refused"],
    ["dashscope", { code: "Throttling.AllocationQuota", message: "Free allocated quota exceeded." }, "refused"],
    ["llm", { error: { message: "x".repeat(900), code: "credit_balance_exhausted" } }, "refused"],
    ["llm", { error: { code: "organization_usage_limit_exceeded" } }, "refused"],
    ["llm", { error: { code: "organization_spend_limit_exceeded" } }, "refused"],
    ["llm", { error: { code: "project_spend_limit_exceeded" } }, "refused"],
    ["mimo", { error: { message: "Insufficient balance" } }, "refused"],
    ["zhipu", { error: { code: "1302", message: "请求频率过高" } }, "outage"],
    ["zhipu", { error: { code: "1305", message: "服务暂时不可用" } }, "outage"],
    ["dashscope", { error: { code: "insufficient_quota", message: "You exceeded your current quota, please check your plan and billing details." } }, "outage"],
    ["dashscope", { code: "Throttling.AllocationQuota", message: "Allocated quota exceeded, please increase your quota limit." }, "outage"],
    ["dashscope", { code: "Throttling.RateQuota", message: "Requests rate limit exceeded, please try again later." }, "outage"],
    ["dashscope", { code: "Throttling.ResourceExhausted", message: "Too many requests." }, "outage"],
    ["deepseek", { error: { message: "Rate limit reached" } }, "outage"],
    ["mimo", { error: { message: "quota exceeded" } }, "outage"],
    ["llm", { error: { code: "insufficient_quota", message: "quota exceeded" } }, "outage"],
    ["llm", { error: { code: "slow_down", message: "rate limit reached" } }, "outage"],
  ];
  for (const [service, response, expected] of cases) {
    assert.throws(() => assertAccepted(service, 429, JSON.stringify(response)), (error: unknown) => {
      assert.ok(error instanceof ProviderRejectedError);
      assert.equal(failureKind(error), expected, `${service}: ${JSON.stringify(response)}`);
      return true;
    });
  }
});

test("a DashScope denial cannot extend the caller deadline or leave a phantom paid retry", async () => {
  const denied = await stub(() => new Reply(403, { code: "AccessDenied.Unpurchased" }));
  const env = { ...process.env };
  const subject = `feedback:${tag()}`;
  try {
    process.env.DASHSCOPE_BASE_URL = denied.url;
    process.env.DASHSCOPE_API_KEY = "test-key";
    await assert.rejects(chatJson({ model: "qwen3.7-flash", purpose: "judge_feedback", subject,
      promptVersion: "t1", system: "s", user: subject, schema: z.object({ noise: z.boolean() }), timeoutMs: 500 }), { name: "AbortError" });
    assert.equal(denied.hits(), 1);
    const [row] = await sql`SELECT status, attempts FROM receipts WHERE subject=${subject}`;
    assert.equal(row!.status, "failed");
    assert.equal(row!.attempts, 1);
  } finally {
    for (const key of ["DASHSCOPE_BASE_URL", "DASHSCOPE_API_KEY"]) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    await denied.close();
  }
});

test("feedback stops waiting during a delayed retry commit and returns the unused budget slot", async () => {
  const deadline = new AbortController();
  const request = { service: "dashscope", purpose: "judge_feedback", identity: tag(), deadline: deadline.signal };
  const key = logicalKeyFor(request);
  let sent = 0;
  // Hold COMMIT only for the second reservation, after the last in-transaction deadline check.
  await sql`CREATE FUNCTION hold_retry_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(3136007); RETURN NEW; END $$`;
  try {
    await sql`CREATE CONSTRAINT TRIGGER held_retry AFTER INSERT ON receipt_attempts DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.attempt = 2) EXECUTE FUNCTION hold_retry_commit()`;
    await sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(3136007)`;
      const pending = paidRequest(request, async () => {
        sent++;
        assertAccepted("dashscope", 403, '{"code":"AccessDenied.Unpurchased"}');
        return { response: null };
      });
      await pollFor(async () => (await tx`SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=3136007 AND NOT granted`)[0], "retry COMMIT", 10_000);
      deadline.abort();
      await assert.rejects(pending, { name: "AbortError" });
    });
    await sql.begin(async tx => { await tx`SELECT pg_advisory_xact_lock(3136007)`; });
    await pollFor(async () => (await sql`SELECT 1 FROM receipts WHERE logical_key=${key} AND status='failed' AND attempts=1`)[0], "unused slot returned");
    assert.equal(sent, 1);
    assert.equal((await sql`SELECT 1 FROM receipt_attempts a JOIN receipts r ON r.id=a.receipt_id WHERE r.logical_key=${key}`).length, 1);
  } finally {
    await sql`DROP FUNCTION hold_retry_commit() CASCADE`;
  }
});

test("the migrations seed a budget for every paid service", async () => {
  const rows = await sql<{ service: string }[]>`SELECT service FROM budgets`;
  const services = new Set(rows.map((r) => r.service));
  for (const s of ["jina", "socialdata", "dajiala", "zhipu", "deepseek", "mimo", "dashscope"]) assert.ok(services.has(s), `no budget for ${s}`);
});

test("an answer already received is reused instead of bought again", async () => {
  answer = () => '{"ok":true}';
  const subject = `reuse-${tag()}`;
  const before = provider.hits();
  const first = await ask(subject);
  const second = await ask(subject);
  assert.equal(provider.hits() - before, 1);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.receiptId, first.receiptId);
});

test("stale recovery waiting on a response transaction preserves its committed answer and attempt", async () => {
  const request = { service: "invariant-recovery-race", purpose: "invariant_test", identity: { race: tag() } };
  const asked = gate();
  const answer = gate();
  let sent = 0;
  const first = paidRequest(request, async () => {
    sent += 1;
    asked.open();
    await answer.promise;
    return { response: { saved: true } };
  });
  await asked.promise;
  const [row] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE logical_key = ${logicalKeyFor(request)}`;
  await sql`UPDATE receipts SET updated_at = now() - interval '11 minutes' WHERE id = ${row!.id}`;

  // Hold only the attempt row: paidRequest can write its received response, but cannot commit yet.
  const locked = gate();
  const release = gate();
  const blocker = sql.begin(async (tx) => {
    await tx`SELECT id FROM receipt_attempts WHERE receipt_id = ${row!.id} FOR UPDATE`;
    locked.open();
    await release.promise;
  });
  await locked.promise;
  const waitingOn = async (query: string) => {
    await pollFor(async () => {
      const waiting = await sql`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${query}`;
      return waiting.length;
    }, `transaction never waited on ${query}`);
  };
  let sweep: Promise<number> | undefined;
  try {
    answer.open();
    await waitingOn("%UPDATE receipt_attempts SET%");
    sweep = markStalePendingReceipts();
    await waitingOn("%UPDATE receipts SET status =%");
  } finally {
    release.open();
    await blocker;
  }
  await first;
  assert.equal(await sweep, 0, "a completed response no longer counts as stale pending");
  const again = await paidRequest(request, async () => {
    sent += 1;
    return { response: { saved: false } };
  });
  assert.equal(sent, 1);
  assert.equal(again.reused, true);
  assert.deepEqual(again.response, { saved: true });
  const [attempt] = await sql<{ status: string }[]>`SELECT status FROM receipt_attempts WHERE receipt_id = ${row!.id}`;
  assert.equal(attempt!.status, "received");
});

test("a fully received non-object model response is unusable output, not an unknown paid outcome", async () => {
  const malformed = await stub(() => null);
  const original = process.env.DEEPSEEK_BASE_URL;
  const subject = `malformed-${tag()}`;
  process.env.DEEPSEEK_BASE_URL = `${malformed.url}/v1`;
  try {
    await assert.rejects(ask(subject), ModelOutputError);
    const [r] = await sql`SELECT status,response FROM receipts WHERE subject=${subject}`;
    assert.equal(r!.status, "failed");
    assert.equal(r!.response.unparsable, "null", "the received provider payload remains inspectable");
    assert.equal(malformed.hits(), 1);
  } finally {
    process.env.DEEPSEEK_BASE_URL = original;
    await malformed.close();
  }
});

test("an answer cut off at the output limit is a failed paid answer that says so", async () => {
  const cut = await stub(() => ({ id: "stub-cut", choices: [{ message: { content: "" }, finish_reason: "length" }], usage }));
  const original = process.env.DEEPSEEK_BASE_URL;
  const subject = `length-${tag()}`;
  process.env.DEEPSEEK_BASE_URL = `${cut.url}/v1`;
  try {
    await assert.rejects(
      chatJson({ model: "deepseek-flash-think", purpose: "invariant_test", subject, promptVersion: "t1", system: "s", user: `input ${subject}`, schema: z.object({ ok: z.boolean() }) }),
      (error: unknown) => error instanceof ModelOutputError && /finish_reason=length/.test(error.message));
    const [r] = await sql`SELECT status, error FROM receipts WHERE subject=${subject}`;
    assert.equal(r!.status, "failed");
    assert.match(r!.error, /finish_reason=length/);
  } finally {
    process.env.DEEPSEEK_BASE_URL = original;
    await cut.close();
  }
});

test("retries of unusable answers stop at the budget, and every request sent is counted", async () => {
  answer = () => "sorry, not json";
  const subject = `budget-${tag()}`;
  // Leave room for exactly two more requests in every window.
  const [c] = await sql<{ minute: number; hour: number; day: number }[]>`
    SELECT count(*) FILTER (WHERE started_at > now() - interval '1 minute')::int AS minute,
           count(*) FILTER (WHERE started_at > now() - interval '1 hour')::int AS hour,
           count(*)::int AS day
    FROM receipt_attempts WHERE service = 'deepseek' AND origin = 'live' AND started_at > now() - interval '1 day'`;
  await sql`UPDATE budgets SET per_minute = ${c!.minute + 2}, per_hour = ${c!.hour + 2}, per_day = ${c!.day + 2} WHERE service = 'deepseek'`;

  const before = provider.hits();
  const outcomes: string[] = [];
  for (let i = 0; i < 5; i++) {
    // What a job retry does: the same logical request again.
    await ask(subject).then(
      () => outcomes.push("ok"),
      (error: unknown) => outcomes.push(error instanceof ModelOutputError ? "unusable" : error instanceof BudgetExceededError ? "budget" : String(error)),
    );
  }
  assert.equal(provider.hits() - before, 2, "requests sent");
  assert.deepEqual(outcomes, ["unusable", "unusable", "budget", "budget", "budget"]);
  const attempts = await sql<{ status: string; tokens: number }[]>`
    SELECT a.status, (a.usage->>'total_tokens')::int AS tokens
    FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id WHERE r.subject = ${subject} ORDER BY a.attempt`;
  assert.deepEqual(attempts.map((a) => a.tokens), [100, 100], "each attempt keeps its own usage");
});

// Failure mode: two workers can both see the last budget slot before either saves its attempt.
test("concurrent distinct requests cannot both spend the last service budget slot", async () => {
  const service = `invariant-concurrent-budget-${tag()}`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day) VALUES (${service}, 1, 100, 100)`;
  const locked = gate();
  const release = gate();
  const blocker = sql.begin(async (tx) => {
    // Reads still run, but an attempt cannot commit until both workers reach a database lock.
    await tx`LOCK TABLE receipt_attempts IN SHARE MODE`;
    locked.open();
    await release.promise;
  });
  await locked.promise;
  let sent = 0;
  const send = async () => { sent += 1; return { response: { ok: true } }; };
  const outcomes: Promise<PromiseSettledResult<unknown>>[] = [];
  const request = (identity: string) => {
    outcomes.push(paidRequest({ service, purpose: "invariant_test", identity }, send).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    ));
  };
  const waitForBlocked = async (count: number) => {
    await pollFor(async () => {
      const rows = await sql`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND state = 'active'`;
      return rows.length === count;
    }, `the ${count} blocked requests`);
  };
  try {
    request("first");
    await waitForBlocked(1);
    request("second");
    await waitForBlocked(2);
  } finally {
    release.open();
    await blocker;
  }
  const results = await Promise.all(outcomes);
  assert.equal(sent, 1, "only one request may reach the paid provider");
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(results.some((r) => r.status === "rejected" && r.reason instanceof BudgetExceededError));
  const [attempts] = await sql<{ count: number }[]>`SELECT count(*) FROM receipt_attempts WHERE service = ${service}`;
  assert.equal(attempts!.count, 1, "the refused request must not reserve another paid attempt");
});

// Failure modes: checking only the shortest window loses sustained-spend limits; counting expired
// attempts never restores the allowance. Exercise each longer window without exhausting the others.
for (const window of [
  { name: "hour", insideMs: 2 * 60_000, expiredMs: 61 * 60_000, perHour: 1, perDay: 100 },
  { name: "day", insideMs: 2 * 3_600_000, expiredMs: 25 * 3_600_000, perHour: 100, perDay: 1 },
]) test(`the ${window.name} budget independently refuses a paid request until its attempt expires`, async () => {
  const service = `invariant-${window.name}-budget-${tag()}`;
  await sql`INSERT INTO budgets (service, per_minute, per_hour, per_day)
    VALUES (${service}, 100, ${window.perHour}, ${window.perDay})`;
  let sent = 0;
  const send = async () => { sent += 1; return { response: { ok: true } }; };
  const first = await paidRequest({ service, purpose: "invariant_test", identity: "first" }, send);
  await sql`UPDATE receipt_attempts SET started_at = ${new Date(Date.now() - window.insideMs)} WHERE receipt_id = ${first.receiptId}`;

  const next = { service, purpose: "invariant_test", identity: "next" };
  await assert.rejects(paidRequest(next, send), BudgetExceededError);
  assert.equal(sent, 1, "the exhausted window prevents sending, even when the other windows have room");

  await sql`UPDATE receipt_attempts SET started_at = ${new Date(Date.now() - window.expiredMs)} WHERE receipt_id = ${first.receiptId}`;
  const resumed = await paidRequest(next, send);
  assert.equal(resumed.reused, false);
  assert.equal(sent, 2, "an expired attempt no longer consumes the service allowance");
});

test("with the valve off nothing is sent", async () => {
  const previousModelCalls = process.env.MODEL_CALLS_ENABLED;
  process.env.MODEL_CALLS_ENABLED = "false";
  try {
    const before = provider.hits();
    await assert.rejects(ask(`valve-${tag()}`), /disabled/);
    assert.equal(provider.hits(), before);
    process.env.DASHSCOPE_API_KEY = "test-key";
    assert.equal(embeddingsAvailable(), false);
  } finally {
    if (previousModelCalls === undefined) delete process.env.MODEL_CALLS_ENABLED;
    else process.env.MODEL_CALLS_ENABLED = previousModelCalls;
    delete process.env.DASHSCOPE_API_KEY;
  }
});

test("an unknown outcome is released automatically once, so a lost answer costs at most one repeat", async () => {
  // A service without a budget row: the budget tests above may have used up deepseek's.
  const req = { service: "invariant-unbudgeted", purpose: "invariant_test", subject: `lost-${tag()}`, identity: { lost: tag() } };
  let sent = 0;
  const lost = () => {
    sent += 1;
    return Promise.reject(new Error("socket hang up after sending"));
  };
  const status = async () => (await sql<{ status: string }[]>`SELECT status FROM receipts WHERE subject = ${req.subject}`)[0]!.status;
  const age = () => sql`UPDATE receipts SET updated_at = now() - interval '31 minutes' WHERE subject = ${req.subject}`;

  await assert.rejects(paidRequest(req, lost));
  assert.equal(await status(), "unknown");
  await autoReleaseUnknownReceipts();
  assert.equal(await status(), "unknown", "not within half an hour");

  await age();
  await autoReleaseUnknownReceipts();
  assert.equal(await status(), "failed");
  const [releasedAttempt] = await sql<{ auto_released: boolean }[]>`
    SELECT a.auto_released FROM receipt_attempts a JOIN receipts r ON r.id = a.receipt_id
    WHERE r.subject = ${req.subject} ORDER BY a.id DESC LIMIT 1`;
  assert.equal(releasedAttempt!.auto_released, true, "auto-release records structured auto_released flag");
  await assert.rejects(paidRequest(req, lost));
  assert.equal(sent, 2, "one repeat after the release");

  await age();
  await autoReleaseUnknownReceipts();
  assert.equal(await status(), "unknown", "a second loss waits for the admin");
  await assert.rejects(paidRequest(req, lost), ReceiptUnknownError);
  assert.equal(sent, 2);
});

// The classification the alert layer already uses: a TPM/RPM throttle may pass; an account, spending or
// access refusal stops new calls, because the same request would be refused again in a minute.
test("a throttle is not a spent account: only an access or billing refusal stops calls", () => {
  const throttle = (body: string) => assert.throws(
    () => assertAccepted("dashscope", 429, body),
    (error: unknown) => error instanceof ProviderRejectedError && error.retryable && !error.accessRefused,
  );
  throttle('{"code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}');
  throttle('{"error":{"code":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details."}}');
  const refused = (body: string) => assert.throws(
    () => assertAccepted("dashscope", 429, body),
    (error: unknown) => error instanceof ProviderRejectedError && error.accessRefused,
  );
  refused('{"code":"CommodityNotPurchased","message":"product not purchased"}');
  refused('{"type":"error","error":{"type":"GoUsageLimitError","message":"Go plan usage limit reached"}}');
  refused('{"error":{"message":"insufficient balance"}}');
});

test("an access refusal stops new calls until the cooldown, and a real answer releases the stop", async () => {
  const service = `invariant-stop-${tag()}`;
  let sent = 0;
  const refuse = async () => {
    sent += 1;
    assertAccepted(service, 402, '{"error":{"message":"insufficient balance"}}');
    return { response: null };
  };
  try {
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "first" }, refuse), ProviderRejectedError);
    assert.equal(sent, 1);
    const [stop] = await sql<{ value: { until: string } }[]>`SELECT value FROM settings WHERE key = ${providerStopKey(service)}`;
    assert.ok(stop, "the refusal records a stop");
    // The attempt keeps the provider's own words, so the refused-provider alert classifies it the same way.
    const [attempt] = await sql<{ error: string }[]>`SELECT error FROM receipt_attempts WHERE service = ${service} ORDER BY id DESC LIMIT 1`;
    assert.match(attempt!.error, /insufficient balance/);

    // The next logical request is stopped before it is sent.
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "second" }, refuse), BudgetExceededError);
    assert.equal(sent, 1, "no request reaches the provider while the stop holds");

    // A stop, not a verdict: once the cooldown runs out a probe is allowed.
    await sql`UPDATE settings SET value = jsonb_build_object('until', ${new Date(Date.now() - 1000).toISOString()}::text) WHERE key = ${providerStopKey(service)}`;
    const ok = await paidRequest({ service, purpose: "invariant_test", identity: "third" }, async () => { sent += 1; return { response: { ok: true } }; });
    assert.ok(ok.receiptId);
    assert.equal(sent, 2, "calls resume after the cooldown");
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 0, "a received answer releases the stop");
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
    await sql`DELETE FROM settings WHERE key = ${providerStopKey(service)}`;
  }
});

test("a TPM throttle does not stop the service", async () => {
  const service = `invariant-throttle-${tag()}`;
  let sent = 0;
  try {
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "throttle" }, async () => {
      sent += 1;
      assertAccepted(service, 429, '{"code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}');
      return { response: null };
    }), ProviderRejectedError);
    assert.equal(sent, 1);
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 0, "a temporary throttle leaves the service callable");
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
  }
});
test("a resource-level 403 (a private account) stops nothing", async () => {
  const service = `invariant-private-${tag()}`;
  try {
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "private" }, async () => {
      assertAccepted(service, 403, '{"error":{"message":"Forbidden: user privacy settings"}}');
      return { response: null };
    }), ProviderRejectedError);
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 0, "one private resource does not stop the service");
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
  }
});

test("one model's spent quota stops that model, not the service's other models", async () => {
  // dashscope's free quota is per model: the refused-provider alert is per model too (operations/alerts.ts).
  const vision = `vision-${tag()}`;
  const text = `text-${tag()}`;
  try {
    await assert.rejects(paidRequest({ service: "dashscope", model: vision, purpose: "invariant_test", identity: "vision" }, async () => {
      assertAccepted("dashscope", 429, '{"code":"Throttling.AllocationQuota","message":"Free allocated quota exceeded."}');
      return { response: null };
    }), ProviderRejectedError);
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey("dashscope", vision)}`).length, 1, "the refused model is stopped");
    let sent = 0;
    await paidRequest({ service: "dashscope", model: text, purpose: "invariant_test", identity: "text" }, async () => { sent += 1; return { response: { ok: true } }; });
    assert.equal(sent, 1, "another model of the same service is still called");
  } finally {
    await sql`DELETE FROM receipts WHERE service = 'dashscope' AND model IN (${vision}, ${text})`;
    await sql`DELETE FROM settings WHERE key = ${providerStopKey("dashscope", vision)}`;
  }
});

test("an answer to a call sent before the refusal does not release the stop", async () => {
  // Concurrent calls: one already in flight may have had the last of the quota and answer after another is refused.
  const service = `invariant-inflight-${tag()}`;
  const held = gate();
  const sent = gate();
  try {
    const early = paidRequest({ service, purpose: "invariant_test", identity: "early" }, async () => { sent.open(); await held.promise; return { response: { ok: true } }; });
    await sent.promise;
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "refused" }, async () => {
      assertAccepted(service, 402, '{"error":{"message":"insufficient balance"}}');
      return { response: null };
    }), ProviderRejectedError);
    held.open();
    await early;
    assert.equal((await sql`SELECT 1 FROM settings WHERE key = ${providerStopKey(service)}`).length, 1, "the stop holds");
    await assert.rejects(paidRequest({ service, purpose: "invariant_test", identity: "next" }, async () => ({ response: null })), BudgetExceededError);
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service}`;
    await sql`DELETE FROM settings WHERE key = ${providerStopKey(service)}`;
  }
});

test("freshTokens clamps cached > prompt to zero and stopsBatchRun classifies run-ending failures", () => {
  assert.equal(freshTokens(1000, 300), 700);
  assert.equal(freshTokens(100, 150), 0);
  const price = { service: "deepseek", model: "deepseek-chat", currency: "CNY", input_per_mtok: 2, cached_per_mtok: 0.5, output_per_mtok: 8 };
  const charge = estimatedCharge(price, { fresh: freshTokens(100, 150), cached: 150, output: 0 });
  assert.ok(charge >= 0);
  assert.equal(charge, (150 / 1e6) * 0.5);

  for (const [error, unavailable, stopsBatch] of [
    [new ModelUnavailableError("off"), true, true],
    [new BudgetExceededError("s", "minute", 60), true, true],
    [new ProviderRejectedError("503", 503, true), true, true],
    [new ReceiptBusyError("in flight"), false, true],
    [new ProviderRejectedError("402", 402, false, true), false, true],
    [new ProviderRejectedError("400", 400, false, false), false, false],
    [new ModelOutputError("bad json"), false, false],
    [new ReceiptUnknownError(1, "lost"), false, false],
    [new Error("storage error"), false, false],
  ] as const) {
    assert.equal(isProviderUnavailable(failureKind(error)), unavailable, error.message);
    assert.equal(stopsBatchRun(error), stopsBatch, error.message);
  }
});

test("paidRequest slims chat responses before Tx 2 write while completeReceipt and pruneCompletedReceiptResponses compact legacy rows without paying twice", async () => {
  const service = `invariant-prune-${tag()}`;
  const chatCutoff = new Date("2026-10-01T00:00:00Z");
  const collectionCutoff = new Date("2026-10-28T00:00:00Z");
  const oldAt = new Date("2026-09-15T00:00:00Z");
  const midAt = new Date("2026-10-20T00:00:00Z");
  const freshAt = new Date("2026-10-29T00:00:00Z");
  const chatSubject = `prune-chat-${tag()}`;
  const immediateSubject = `slim-now-${tag()}`;
  const reqPreSlim = { service, model: "m1", purpose: "analyze", subject: `preslim-${tag()}`, identity: { k: "preslim" } };
  const reqEval = { service, model: "m1", purpose: "eval_relation_pair", subject: "eval-item", identity: { k: "eval" }, requestSummary: { promptVersion: "v1" } };
  const reqReceived = { service, model: "m1", purpose: "analyze", subject: "received-item", identity: { k: "rec" } };
  const reqLegacyRecent = { service, model: "m1", purpose: "analyze", subject: "recent-item", identity: { k: "recent" } };
  const reqJinaMid = { service: "jina", model: null, purpose: "source_listing", subject: `jina-mid-${tag()}`, identity: { url: "https://example.org/mid", day: "2026-10-20" }, requestSummary: { url: "https://example.org/mid" } };
  const reqJinaFresh = { service: "jina", model: null, purpose: "source_listing", subject: `jina-fresh-${tag()}`, identity: { url: "https://example.org/fresh", day: "2026-10-29" }, requestSummary: { url: "https://example.org/fresh" } };
  const reqTweet = { service: "socialdata", model: null, purpose: "x_article", subject: `tweet-${tag()}`, identity: { article: "12345" } };
  answer = () => '{"ok":true}';
  await sql`UPDATE budgets SET per_minute = 1000, per_hour = 1000, per_day = 1000 WHERE service = 'deepseek'`;
  try {
    // 0. Pre-write in-memory slimming: Tx 2 persists the slimmed payload immediately (status='received', before completeReceipt),
    // stripping reasoning_content and envelope metadata so large TOAST chunks are never written once only to be rewritten.
    const preSlim = await paidRequest(reqPreSlim, async () => ({
      response: {
        id: "chatcmpl-preslim",
        choices: [{ message: { content: '{"ok":true}', reasoning_content: "long-thought" }, finish_reason: "stop" }],
        usage,
        _latencyMs: 320,
      },
      usage,
    }));
    const [preSlimRow] = await sql<{ status: string; response: Record<string, any> }[]>`
      SELECT status, response FROM receipts WHERE id = ${preSlim.receiptId}`;
    assert.equal(preSlimRow!.status, "received");
    assert.deepEqual(preSlimRow!.response, {
      choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
      usage,
      _slimmed: true,
    });
    assert.deepEqual(preSlim.response, preSlimRow!.response);

    // 1. Write-time slimming via chatJson + legacy completeReceipt fallback: keeps zero-cost replay and ledger intact.
    const immediateReq = {
      model: "deepseek-flash",
      purpose: "score_article",
      subject: immediateSubject,
      promptVersion: "v2",
      system: "s",
      user: `input ${immediateSubject}`,
      schema: z.object({ ok: z.boolean() }),
    };
    const immediateChat = await chatJson(immediateReq);
    const [receivedRow] = await sql<{ status: string; response: Record<string, any> }[]>`
      SELECT status, response FROM receipts WHERE id = ${immediateChat.receiptId}`;
    assert.equal(receivedRow!.status, "received");
    assert.deepEqual(receivedRow!.response, {
      choices: [{ message: { content: '{"ok":true}' } }],
      usage,
      _slimmed: true,
    });
    // Simulate a legacy pre-deploy 'received' row carrying un-slimmed reasoning_content; completeReceipt still compacts it.
    await sql`UPDATE receipts SET response = jsonb_build_object(
          'id', 'chatcmpl-legacy-received',
          'choices', jsonb_build_array(jsonb_build_object('message', jsonb_build_object('content', '{"ok":true}', 'reasoning_content', 'long-thought'))),
          'usage', ${sql.json(usage)}
        ),
        request_id = 'req-now', cost = 0.12, currency = 'CNY', cost_basis = 'estimated'
      WHERE id = ${immediateChat.receiptId}`;
    await completeReceipt(sql, immediateChat.receiptId);
    const [nowRow] = await sql<{ status: string; request_id: string; usage: Record<string, unknown>; cost: string; currency: string; response: Record<string, any> }[]>`
      SELECT status, request_id, usage, cost, currency, response FROM receipts WHERE id = ${immediateChat.receiptId}`;
    assert.equal(nowRow!.status, "completed");
    assert.equal(nowRow!.request_id, "req-now");
    assert.deepEqual(nowRow!.usage, usage);
    assert.equal(Number(nowRow!.cost), 0.12);
    assert.equal(nowRow!.currency, "CNY");
    assert.deepEqual(nowRow!.response, {
      choices: [{ message: { content: '{"ok":true}' } }],
      usage,
      _slimmed: true,
    });
    const immediateHitsBefore = provider.hits();
    const immediateReused = await chatJson(immediateReq);
    assert.equal(provider.hits() - immediateHitsBefore, 0, "write-time slimmed receipt reuses via chatJson at zero cost");
    assert.equal(immediateReused.reused, true);
    assert.equal(immediateReused.receiptId, immediateChat.receiptId);
    assert.deepEqual(immediateReused.data, { ok: true });

    // 2. Legacy un-slimmed chat row older than chatCutoff still compacts via pruneCompletedReceiptResponses and replays at 0 cost.
    const oldChat = await chatJson({
      model: "deepseek-flash",
      purpose: "group_article",
      subject: chatSubject,
      promptVersion: "t1",
      system: "s",
      user: `input ${chatSubject}`,
      schema: z.object({ ok: z.boolean() }),
    });
    await completeReceipt(sql, oldChat.receiptId);
    // Simulate a legacy pre-slimming row carrying bulky reasoning_content and envelope metadata.
    await sql`UPDATE receipts
              SET created_at = ${oldAt}, completed_at = ${oldAt},
                  response = jsonb_build_object(
                    'id', 'chatcmpl-big',
                    'choices', jsonb_build_array(jsonb_build_object(
                      'message', jsonb_build_object('content', '{"ok":true}', 'reasoning_content', repeat('thought ', 500)),
                      'finish_reason', 'stop'
                    )),
                    'usage', ${sql.json(usage)},
                    '_latencyMs', 1200
                  )
              WHERE id = ${oldChat.receiptId}`;

    // 3. Collection feed between chatCutoff and collectionCutoff (e.g. 8 days old) compacts under collectionBefore (3d), while a 1d feed stays warm.
    const jinaMid = await paidRequest(reqJinaMid, async () => ({ response: { text: "x".repeat(20_000), status: 200 }, usage: { bytes: 20_000 } }));
    await sql`UPDATE receipts SET created_at = ${midAt}, received_at = ${midAt} WHERE id = ${jinaMid.receiptId}`;

    const jinaFresh = await paidRequest(reqJinaFresh, async () => ({ response: { text: "fresh-body", status: 200 }, usage: { bytes: 10 } }));
    await sql`UPDATE receipts SET created_at = ${freshAt}, received_at = ${freshAt} WHERE id = ${jinaFresh.receiptId}`;

    const tweetRes = await paidRequest(reqTweet, async () => ({ response: { id_str: "12345", full_text: "kept" } }));
    await completeReceipt(sql, tweetRes.receiptId);
    await sql`UPDATE receipts SET created_at = ${oldAt}, completed_at = ${oldAt} WHERE id = ${tweetRes.receiptId}`;

    const evalRes = await paidRequest(reqEval, async () => ({ response: { choices: [{ message: { content: '{"verdict":"keep"}', reasoning_content: "keep-eval-trace" } }] }, usage }));
    await completeReceipt(sql, evalRes.receiptId);
    await sql`UPDATE receipts SET created_at = ${oldAt}, completed_at = ${oldAt} WHERE id = ${evalRes.receiptId}`;

    const recRes = await paidRequest(reqReceived, async () => ({ response: { choices: [{ message: { content: '{"unapplied":true}' } }] }, usage }));
    await sql`UPDATE receipts SET created_at = ${oldAt},
      response = ${sql.json({ choices: [{ message: { content: '{"unapplied":true}', reasoning_content: "keep" } }] })}
      WHERE id = ${recRes.receiptId}`;

    const recentLegacyRes = await paidRequest(reqLegacyRecent, async () => ({ response: { choices: [{ message: { content: '{"fresh":true}' } }] }, usage }));
    await sql`UPDATE receipts SET status = 'completed', created_at = ${midAt}, completed_at = ${midAt},
      response = ${sql.json({ choices: [{ message: { content: '{"fresh":true}', reasoning_content: "keep" } }] })}
      WHERE id = ${recentLegacyRes.receiptId}`;

    const count = await pruneCompletedReceiptResponses(chatCutoff, { collectionBefore: collectionCutoff });
    assert.equal(count, 2, "only legacy >chatCutoff chat and >collectionCutoff windowed collection payloads are compacted");
    assert.equal(await pruneCompletedReceiptResponses(chatCutoff, { collectionBefore: collectionCutoff }), 0, "compaction is idempotent");

    const [slimmedChat] = await sql<{ status: string; request: Record<string, unknown>; response: Record<string, any>; usage: Record<string, unknown> }[]>`
      SELECT status, request, response, usage FROM receipts WHERE id = ${oldChat.receiptId}`;
    assert.equal(slimmedChat!.status, "completed");
    assert.equal(slimmedChat!.request.promptVersion, "t1", "request summary stays intact for 90-day model analytics");
    assert.equal(slimmedChat!.response.choices[0].message.reasoning_content, undefined, "reasoning trace is stripped");
    assert.equal(slimmedChat!.response.choices[0].message.content, '{"ok":true}', "answer content stays intact");

    // Re-running an untagged historical chat call reuses the slimmed receipt directly with zero provider hits.
    const hitsBefore = provider.hits();
    const reusedChat = await chatJson({
      model: "deepseek-flash",
      purpose: "group_article",
      subject: chatSubject,
      promptVersion: "t1",
      system: "s",
      user: `input ${chatSubject}`,
      schema: z.object({ ok: z.boolean() }),
    });
    assert.equal(provider.hits() - hitsBefore, 0, "historical rerun never pays a second time");
    assert.equal(reusedChat.reused, true);
    assert.equal(reusedChat.receiptId, oldChat.receiptId);
    assert.deepEqual(reusedChat.data, { ok: true });

    // Windowed Jina feed past collectionBefore is archived; fresh feed stays readable; calling archived key refuses rather than paying twice.
    const [archivedJina] = await sql<{ response: unknown }[]>`SELECT response FROM receipts WHERE id = ${jinaMid.receiptId}`;
    assert.equal(isArchivedReceiptResponse(archivedJina!.response), true);
    const [warmJina] = await sql<{ response: Record<string, unknown> }[]>`SELECT response FROM receipts WHERE id = ${jinaFresh.receiptId}`;
    assert.equal(warmJina!.response.text, "fresh-body");
    let jinaSent = 0;
    await assert.rejects(paidRequest(reqJinaMid, async () => { jinaSent += 1; return { response: {} }; }), ReceiptArchivedError);
    assert.equal(jinaSent, 0, "archived collection receipt never triggers a second paid call");

    // Non-windowed single-tweet lookup, eval replays, uncompleted received rows, and recent legacy rows stay untouched.
    const [tweetRow] = await sql<{ response: unknown }[]>`SELECT response FROM receipts WHERE id = ${tweetRes.receiptId}`;
    assert.deepEqual(tweetRow!.response, { id_str: "12345", full_text: "kept" });
    const [evalRow] = await sql<{ response: Record<string, any> }[]>`SELECT response FROM receipts WHERE id = ${evalRes.receiptId}`;
    assert.equal(evalRow!.response.choices[0].message.reasoning_content, "keep-eval-trace");
    const [recRow] = await sql<{ response: Record<string, any> }[]>`SELECT response FROM receipts WHERE id = ${recRes.receiptId}`;
    assert.equal(recRow!.response.choices[0].message.reasoning_content, "keep");
    const [recentRow] = await sql<{ response: Record<string, any> }[]>`SELECT response FROM receipts WHERE id = ${recentLegacyRes.receiptId}`;
    assert.equal(recentRow!.response.choices[0].message.reasoning_content, "keep");
  } finally {
    await sql`DELETE FROM receipts WHERE service = ${service} OR subject IN (${immediateSubject}, ${chatSubject}, ${reqJinaMid.subject}, ${reqJinaFresh.subject}, ${reqTweet.subject})`;
  }
});

test("paidRequest skips DELETE FROM settings when no stop row exists and clears an expired stop row on recovery", async () => {
  const service = `stop-skip-${tag()}`;
  const model = "m1";
  const stopKey = providerStopKey(service, model);
  const queries: string[] = [];
  const origDebug = sql.options.debug;
  sql.options.debug = ((_conn: number, query: string) => { queries.push(query); }) as typeof sql.options.debug;
  try {
    await paidRequest({ service, model, purpose: "test", identity: { k: "healthy" } }, async () => ({ response: { ok: true } }));
    assert.equal(queries.some((q) => /DELETE\s+FROM\s+settings/i.test(q)), false, "healthy call with no stop row must not DELETE FROM settings");

    // Seed an expired stop row; the next successful call must observe it in Tx 1 and clear it in Tx 2.
    await sql`INSERT INTO settings (key, value, updated_by)
      VALUES (${stopKey}, jsonb_build_object('until', ${new Date(Date.now() - 60_000).toISOString()}::text, 'refusedAt', now() - interval '20 minutes'), 'receipts')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    queries.length = 0;
    await paidRequest({ service, model, purpose: "test", identity: { k: "recover" } }, async () => ({ response: { ok: true } }));
    assert.equal(queries.some((q) => /DELETE\s+FROM\s+settings/i.test(q)), true, "expired stop row must be cleared on next success");
    const remaining = await sql`SELECT key FROM settings WHERE key = ${stopKey}`;
    assert.equal(remaining.length, 0);
  } finally {
    sql.options.debug = origDebug;
    await sql`DELETE FROM settings WHERE key = ${stopKey}`;
    await sql`DELETE FROM receipts WHERE service = ${service}`;
  }
});

test("a saved receipt is returned while another transaction holds the service budget lock", async () => {
  const req = { service: "deepseek", purpose: "test-reuse", identity: tag() };
  const saved = await paidRequest(req, async () => ({response:{answer:42}}));
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"budget:" + req.service}))`;
    const reuse = paidRequest(req, async () => { throw new Error("unexpected paid call"); });
    let timer: NodeJS.Timeout | undefined;
    try {
      assert.deepEqual(await Promise.race([reuse, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("receipt reuse waited for the budget lock")), 1500);
      })]), { ...saved, reused:true });
    } finally { clearTimeout(timer); }
  });
});

test("a refused embedding connection records a retryable failed receipt", async t => {
  const id = tag();
  const saved = process.env.DASHSCOPE_API_KEY;
  process.env.DASHSCOPE_API_KEY = "test-embedding";
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed", {cause: Object.assign(new Error("connect failed"), {code: "ECONNREFUSED"})});
  });
  try {
    await assert.rejects(ensureEmbeddings([{id, text: id}]), e => e instanceof ProviderRejectedError && e.retryable && e.status === null);
    const [receipt] = await sql`SELECT status FROM receipts WHERE subject = ${`article:${id}`} AND purpose = 'embedding'`;
    assert.equal(receipt?.status, "failed");
  } finally {
    if (saved === undefined) delete process.env.DASHSCOPE_API_KEY; else process.env.DASHSCOPE_API_KEY = saved;
  }
});

test("collection retention settles only expired windowed reads and preserves billing and request metadata", async () => {
  const old = new Date("2001-01-01Z"), cutoff = new Date("2001-02-01Z");
  const payload = { choices: [{ message: { content: "original", reasoning_content: "trace" } }] };
  for (const [service, purpose, status, archive] of [
    ["jina", "arbitrary_reader", "received", false], ["jina", "arbitrary_reader", "completed", true],
    ["jina", "source_listing", "received", true], ["jina", "source_detail", "received", true],
    ["jina", "body_fallback", "received", true], ["socialdata", "monitor.scan", "completed", true],
    ["socialdata", "monitor.account", "received", true], ["socialdata", "monitor.account", "unknown", false],
    ["socialdata", "source_fetch", "received", true], ["socialdata", "x_rename_check", "received", true],
    ["socialdata", "monitor.lookback", "received", true], ["dajiala", "mp_history", "received", true],
    ["socialdata", "tweet_context", "completed", false], ["socialdata", "x_article", "received", false],
    ["socialdata", "monitor.context", "completed", false], ["dajiala", "mp_article", "completed", false],
    ["jina", "eval_legacy", "received", false], ["jina", "eval_legacy", "completed", false],
    ["jina", "error", "failed", false],
    ["socialdata", "monitor.lookback", "unknown", false],
  ] as const) {
    await sql`INSERT INTO receipts (logical_key, service, purpose, status, subject, request, response, usage, cost,
      cost_basis, currency, attempts, request_id, created_at, received_at, updated_at)
      VALUES (${[service, purpose, status].join("/")}, ${service}, ${purpose}, ${status}, 'archive-fixture',
        ${sql.json({ archive })}, ${sql.json(payload)}, '{"units":13}', 1.25, 'actual', 'CNY', 2, 'trace-id', ${old}, NULL, ${old})`;
  }
  const ledger = () => sql`SELECT to_jsonb(r) - ARRAY['status','response','completed_at'] AS metadata
    FROM receipts r WHERE subject='archive-fixture' ORDER BY id`;
  const before = (await ledger()).map(r => r.metadata);
  assert.equal(await pruneCompletedReceiptResponses(cutoff), 10);
  assert.deepEqual((await ledger()).map(r => r.metadata), before);
  for (const row of await sql`SELECT status, response, completed_at, request, logical_key FROM receipts WHERE subject='archive-fixture'`) {
    assert.deepEqual(row.response, row.request.archive ? { _archived: true } : payload, row.logical_key);
    assert.equal(row.status, row.request.archive ? "completed" : row.logical_key.split("/")[2]);
    assert.deepEqual(row.completed_at, row.request.archive ? old : null);
  }
  assert.equal(await pruneCompletedReceiptResponses(cutoff), 0);
});

test("receipt compaction continues past the first thousand collections and chat responses", async () => {
  await sql`INSERT INTO receipts (logical_key, service, purpose, status, created_at, response)
    SELECT family || n, family, 'read', 'completed', '1999-01-01', '{"choices":[{"message":{"content":"value"}}]}'
    FROM unnest(ARRAY['jina','batch-chat']) family CROSS JOIN generate_series(1,1001) n`;
  const before = new Date("2000-01-01Z");
  assert.equal(await pruneCompletedReceiptResponses(before), 2002);
  assert.equal(await pruneCompletedReceiptResponses(before), 0);
});
