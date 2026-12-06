import { API_BASE_URL } from "./api.server.ts";
import { logError } from "./errors.server.ts";

interface ReadCount {
  headers: Record<string, string>;
  status: number;
  count: number;
}

const counts = new Map<string, ReadCount>();
let flushing: Promise<void> | undefined;
let timer: NodeJS.Timeout | undefined;

export function enqueueDocumentRead(headers: Record<string, string>, status: number) {
  const key = JSON.stringify([headers["x-aihot-client-ua"], headers["x-aihot-client-path"], status]);
  const existing = counts.get(key);
  if (existing) existing.count++;
  else if (counts.size < 2_000) counts.set(key, { headers, status, count: 1 });

  timer ??= setInterval(() => void flushDocumentReads(), 15_000).unref();
  if (!existing && counts.size >= 500) void flushDocumentReads();
}

export function flushDocumentReads(): Promise<void> {
  if (flushing) return flushing;
  if (!counts.size) return Promise.resolve();
  flushing = drain().catch((err: unknown) => logError(err, { msg: "bot read batch failed" })).finally(() => {
    flushing = undefined;
    if (!counts.size) {
      clearInterval(timer);
      timer = undefined;
    }
  });
  return flushing;
}

async function drain() {
  while (counts.size) {
    const items: ReadCount[] = [];
    for (const [key, read] of counts) {
      const count = Math.min(read.count, 100_000);
      items.push({ ...read, count });
      read.count -= count;
      if (read.count === 0) counts.delete(key);
      if (items.length === 500) break;
    }
    // Once dispatched, a lost acknowledgement cannot safely be replayed as new reads.
    const result = await fetch(API_BASE_URL + "/api/internal/bot-reads", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ items }), signal: AbortSignal.timeout(8_000),
    });
    await result.body?.cancel();
    if (!result.ok) throw new Error(`bot read batch returned ${result.status}`);
  }
}
