import { DERIVED_CACHE_MAX_BYTES, pruneDerivedCache, pruneOperationalData } from "../operations/retention.ts";
import { pruneExpiredAdminSessions } from "./auth.ts";

export { DERIVED_CACHE_MAX_BYTES, pruneDerivedCache };

/** Daily housekeeping also expires admin sessions, whose writes belong to the admin layer. */
export async function dailyRetention(now = new Date()) {
  const counts = await pruneOperationalData(now);
  return { ...counts, deletedAdminSessions: await pruneExpiredAdminSessions(now) };
}
