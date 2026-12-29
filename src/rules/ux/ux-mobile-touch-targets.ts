import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";
import {
  DEFAULT_UX_MIN_TOUCH_TARGET_PX,
  resolveUxSnapshot,
} from "../../core/ux-session.ts";

const UX_003_CODE = "UX-003";
const UX_003_DOCS_URL = formatRuleDocsUrl(UX_003_CODE);
const MOBILE_MAX_VIEWPORT_WIDTH_PX = 768;

export const UX_003_REMEDIATION =
  "Ensure visible interactive controls on mobile viewports (width <= 768px) have a rendered hit area of at least `ux.minTouchTargetPx` (default 44x44px). Inline prose links inside `<p>`, `<li>`, `<blockquote>`, or `<figcaption>` are exempt.";

function formatPx(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return String(rounded);
}

export const uxMobileTouchTargetsRule: Rule = {
  code: UX_003_CODE,
  tier: "ux",
  defaultSeverity: "warn",
  title: "Enforce minimum mobile touch target size",
  description:
    "Warns when visible interactive controls on mobile viewports (`width <= 768px`) are smaller than `ux.minTouchTargetPx` (default `44x44px`), exempting inline prose links.",
  remediation: UX_003_REMEDIATION,
  configKeys: [
    "tiers.ux",
    "rules.UX-003",
    "ux.baseUrl",
    "ux.routes",
    "ux.viewports",
    "ux.minTouchTargetPx",
  ],
  examples: {
    lang: "html",
    bad: [
      "<!-- 24x24px icon button is too small for reliable mobile touch -->",
      "<button class=\"h-6 w-6\" aria-label=\"Close\">×</button>",
    ].join("\n"),
    good: [
      "<!-- Minimum 44x44px hit target on mobile viewports -->",
      "<button class=\"min-h-11 min-w-11 inline-flex items-center justify-center\" aria-label=\"Close\">×</button>",
    ].join("\n"),
  },
  docsUrl: UX_003_DOCS_URL,
  async run(context: RuleContext): Promise<readonly Violation[]> {
    const snapshot = await resolveUxSnapshot(context);
    const minPx =
      context.config.ux.minTouchTargetPx ?? DEFAULT_UX_MIN_TOUCH_TARGET_PX;
    const violations: Violation[] = [];

    for (const page of snapshot.pages) {
      if (page.viewport.width > MOBILE_MAX_VIEWPORT_WIDTH_PX) {
        continue;
      }

      const vp = `${page.viewport.width}x${page.viewport.height}`;
      const location = `${page.url} (${vp})`;

      for (const target of page.touchTargets) {
        if (target.isInlineProseLink) {
          continue;
        }
        if (target.width >= minPx && target.height >= minPx) {
          continue;
        }

        const label = target.text.length > 0 ? ` ("${target.text}")` : "";
        violations.push({
          code: UX_003_CODE,
          severity: context.severity,
          file: location,
          message: `Touch target \`${target.selector}\`${label} is ${formatPx(target.width)}x${formatPx(target.height)}px on ${page.route} (${vp}), smaller than the ${minPx}x${minPx}px minimum.`,
          fix: `Increase the interactive hit area of \`${target.selector}\` to at least ${minPx}x${minPx}px (via min-width/min-height or padding) on mobile viewports.`,
          docsUrl: UX_003_DOCS_URL,
        });
      }
    }

    return violations;
  },
};
