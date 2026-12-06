import { pruneOperationalData } from "../operations/retention.ts";
import { pruneExpiredAdminSessions } from "./auth.ts";

/** Daily housekeeping also expires admin sessions, whose writes belong to the admin layer. */
export async function dailyRetention(now = new Date()) {
  const counts = await pruneOperationalData(now);
  return { ...counts, deletedAdminSessions: await pruneExpiredAdminSessions(now) };
}
