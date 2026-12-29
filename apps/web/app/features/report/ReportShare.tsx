import type { ReportDetail } from "@aihot/contracts/reports";
import { ShareButton } from "../../components/ui/ShareButton";
import { useLocale, useT } from "../../lib/i18n";
import { reportTitle } from "../../lib/seo";
import { reportPath } from "./format";

/** The latest page changes at the next publication. Both its link and its QR code point to the issue on screen. */
export function ReportShare({ report, iconOnly }: { report: ReportDetail; iconOnly?: boolean }) {
  const locale = useLocale();
  const t = useT();
  const path = reportPath(report.kind, report.key);
  const hasContent = report.lead || report.sections.some(s => s.items.some(c => c.available)) || report.flashes.some(c => c.available);
  return (
    <ShareButton
      iconOnly={iconOnly}
      path={path}
      title={reportTitle(report, locale)}
      linkHint={t(`第 ${report.issueNumber} 期`, `Issue ${report.issueNumber}`)}
      poster={hasContent ? async () => (await import("./poster")).reportPoster(report, locale, path) : undefined}
    />
  );
}
