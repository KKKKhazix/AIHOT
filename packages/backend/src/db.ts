import postgres from "postgres";
import { config } from "./config.ts";

// int8 and numeric come back as numbers: ids and scores in this schema stay far below 2^53.
const numberType = (oid: number) => ({
  to: oid,
  from: [oid],
  serialize: (value: unknown) => String(value),
  parse: (value: string) => Number(value),
});

export const sql = postgres(config.databaseUrl, {
  max: Number(process.env.DATABASE_POOL_MAX || 10),
  // Keep connections through quiet minutes: a reconnect costs a SCRAM exchange on the next request.
  idle_timeout: 600,
  connect_timeout: 10,
  onnotice: () => {},
  // Prepared statements keep PostgreSQL's plan cache: planning a detail read took longer than running
  // it. JIT compilation costs more than these short queries ever run.
  connection: { jit: "off" },
  types: {
    int8: numberType(20),
    numeric: numberType(1700),
  },
});

/** Tighten per-session PostgreSQL timeouts before the process opens its first connection. */
export function setDbSessionTimeouts(params: {
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
}): void {
  const conn = sql.options.connection as Record<string, string | number | undefined>;
  if (params.statementTimeoutMs !== undefined) conn.statement_timeout = params.statementTimeoutMs;
  if (params.idleInTransactionTimeoutMs !== undefined) conn.idle_in_transaction_session_timeout = params.idleInTransactionTimeoutMs;
}

export type Sql = typeof sql;
export type Tx = postgres.TransactionSql;
export type Db = Sql | Tx;

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}

/** First row of a query that always returns one (aggregates). */
export function one<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected one row");
  return row;
}

/** Run one bounded statement per transaction until its last partial batch. */
export async function inBatches(size: number, run: (limit: number) => PromiseLike<{ count: number }>): Promise<number> {
  let total = 0;
  for (;;) {
    const { count } = await run(size);
    total += count;
    if (count < size) return total;
  }
}
