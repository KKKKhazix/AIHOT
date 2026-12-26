// The same two kinds have plural JSON paths, singular Agent paths and optional MCP keys.
import type { FastifyRequest } from "fastify";
import type { Locale } from "@aihot/contracts/i18n";
import { isReportKey, REPORT_NAMES, REPORT_NAMES_EN, type PeriodKind } from "@aihot/contracts/reports";
import { QueryError } from "../http/respond.ts";

export const PERIOD_ROUTES = {
  weekly: {
    kind: "weekly", path: "weeklies", param: "week", latest: "latestWeekly", byKey: "weeklyByWeek",
    form: "有效的 ISO 周（例如 2026-W39）", formEn: "a real ISO week such as 2026-W39",
  },
  monthly: {
    kind: "monthly", path: "monthlies", param: "month", latest: "latestMonthly", byKey: "monthlyByMonth",
    form: "有效的月份（例如 2026-09）", formEn: "a real month such as 2026-09",
  },
} as const;

export function periodKey(req: FastifyRequest, period: typeof PERIOD_ROUTES[PeriodKind]) {
  const key = (req.params as Record<string, string>)[period.param]!;
  if (!isReportKey(period.kind, key)) throw new QueryError(`${period.param} must be ${period.formEn}.`);
  return key;
}

export function missingPeriod(kind: PeriodKind, lang: Locale, key?: string) {
  const name = REPORT_NAMES_EN[kind].toLowerCase();
  if (key) return lang === "en" ? `There is no ${name} for ${key}; don't pass off another issue.` : `没有 ${key} 的${REPORT_NAMES[kind]}；不要换一期冒充。`;
  return lang === "en" ? `No ${name} has been published yet.` : `还没有发布过${REPORT_NAMES[kind]}。`;
}
