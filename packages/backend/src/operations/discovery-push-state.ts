import { sql } from "../db.ts";

export async function readPushState<T>(key: string): Promise<T | null> {
  // One snapshot across both locations, even if another worker moves the row during this read.
  const [row] = await sql<{ value: T | null }[]>`SELECT coalesce(
    (SELECT value FROM discovery_push_state WHERE key = ${key}),
    (SELECT value FROM settings WHERE key = ${key})) AS value`;
  return row!.value;
}

export async function savePushState(key: string, value: Parameters<typeof sql.json>[0]) {
  await sql.begin(async tx => {
    await tx`INSERT INTO discovery_push_state (key, value) VALUES (${key}, ${tx.json(value)})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    await tx`DELETE FROM settings WHERE key = ${key}`;
  });
}
