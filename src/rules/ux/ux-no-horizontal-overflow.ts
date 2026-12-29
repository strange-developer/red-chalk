import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";
import { resolveUxSnapshot } from "../../core/ux-session.ts";

const UX_002_CODE = "UX-002";
const UX_002_DOCS_URL = formatRuleDocsUrl(UX_002_CODE);
const OVERFLOW_TOLERANCE_PX = 1;

export const UX_002_REMEDIATION =
  "Eliminate horizontal overflow across all configured viewports using responsive widths (`max-w-full`, `min-w-0` on flex/grid children, or `overflow-x-auto` on wide tables/code blocks) so `scrollWidth <= innerWidth + 1`.";

export const uxNoHorizontalOverflowRule: Rule = {
  code: UX_002_CODE,
  tier: "ux",
  defaultSeverity: "error",
  title: "Disallow horizontal layout overflow",
  description:
    "Flags routes where `document.documentElement.scrollWidth` exceeds `window.innerWidth + 1` across any configured viewport.",
  remediation: UX_002_REMEDIATION,
  configKeys: [
    "tiers.ux",
    "rules.UX-002",
    "ux.baseUrl",
    "ux.routes",
    "ux.viewports",
  ],
  examples: {
    lang: "html",
    bad: [
      "<!-- Fixed-width element wider than a 390px mobile viewport -->",
      "<div style=\"width: 640px\">Wide content</div>",
    ].join("\n"),
    good: [
      "<!-- Constrain width responsively and scroll wide inner content -->",
      "<div class=\"w-full max-w-full overflow-x-auto\">Wide content</div>",
    ].join("\n"),
  },
  docsUrl: UX_002_DOCS_URL,
  async run(context: RuleContext): Promise<readonly Violation[]> {
    const snapshot = await resolveUxSnapshot(context);
    const violations: Violation[] = [];

    for (const page of snapshot.pages) {
      if (page.scrollWidth <= page.innerWidth + OVERFLOW_TOLERANCE_PX) {
        continue;
      }

      const overflowPx = Math.round((page.scrollWidth - page.innerWidth) * 10) / 10;
      const vp = `${page.viewport.width}x${page.viewport.height}`;

      violations.push({
        code: UX_002_CODE,
        severity: context.severity,
        file: `${page.url} (${vp})`,
        message: `Horizontal overflow on ${page.route} at ${vp}: scrollWidth (${page.scrollWidth}px) exceeds innerWidth (${page.innerWidth}px) by ${overflowPx}px.`,
        fix: "Constrain overflowing elements with responsive widths (`max-w-full`, `min-w-0` on flex/grid children, or `overflow-x-auto` on wide tables) so `scrollWidth <= innerWidth + 1`.",
        docsUrl: UX_002_DOCS_URL,
      });
    }

    return violations;
  },
};
