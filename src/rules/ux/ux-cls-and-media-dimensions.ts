import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";
import {
  DEFAULT_UX_MAX_CLS,
  resolveUxSnapshot,
} from "../../core/ux-session.ts";

const UX_004_CODE = "UX-004";
const UX_004_DOCS_URL = formatRuleDocsUrl(UX_004_CODE);

export const UX_004_REMEDIATION =
  "Keep Cumulative Layout Shift (CLS) at or below `ux.maxCls` (default 0.1) and give every visible in-flow `<img>` and `<video>` explicit `width`+`height` HTML attributes, a CSS `aspect-ratio`, or explicit non-auto CSS `width` and `height` (e.g. Tailwind `w-10 h-10`).";

function formatPx(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return String(rounded);
}

export const uxClsAndMediaDimensionsRule: Rule = {
  code: UX_004_CODE,
  tier: "ux",
  defaultSeverity: "error",
  title: "Enforce CLS budget and explicit media dimensions",
  description:
    "Flags routes whose Cumulative Layout Shift exceeds `ux.maxCls` (default `0.1`) and visible in-flow `<img>`/`<video>` elements lacking explicit `width`+`height` attributes, CSS `aspect-ratio`, or explicit non-auto CSS dimensions (exempting `position: absolute`/`fixed` fill media).",
  remediation: UX_004_REMEDIATION,
  configKeys: [
    "tiers.ux",
    "rules.UX-004",
    "ux.baseUrl",
    "ux.routes",
    "ux.viewports",
    "ux.maxCls",
  ],
  examples: {
    lang: "html",
    bad: [
      "<!-- Unsized image causes layout shift while loading -->",
      "<img src=\"/hero.webp\" alt=\"Hero\" />",
    ].join("\n"),
    good: [
      "<!-- Explicit HTML dimensions, CSS aspect-ratio, or explicit CSS width/height -->",
      "<img src=\"/hero.webp\" alt=\"Hero\" width=\"1200\" height=\"630\" />",
      "<img src=\"/avatar.webp\" alt=\"Avatar\" class=\"w-10 h-10 rounded-full\" />",
    ].join("\n"),
  },
  docsUrl: UX_004_DOCS_URL,
  async run(context: RuleContext): Promise<readonly Violation[]> {
    const snapshot = await resolveUxSnapshot(context);
    const maxCls = context.config.ux.maxCls ?? DEFAULT_UX_MAX_CLS;
    const violations: Violation[] = [];

    for (const page of snapshot.pages) {
      const vp = `${page.viewport.width}x${page.viewport.height}`;
      const location = `${page.url} (${vp})`;

      if (page.cls > maxCls) {
        violations.push({
          code: UX_004_CODE,
          severity: context.severity,
          file: location,
          message: `Cumulative Layout Shift (CLS) on ${page.route} (${vp}) is ${page.cls.toFixed(3)}, exceeding the maximum allowed budget of ${maxCls}.`,
          fix: `Reserve layout space for images, fonts, and dynamically inserted content so CLS stays <= ${maxCls}.`,
          docsUrl: UX_004_DOCS_URL,
        });
      }

      for (const media of page.mediaElements) {
        if (media.isAbsoluteOrFixed) {
          continue;
        }

        const hasExplicitHtmlDimensions =
          media.hasWidthAttr && media.hasHeightAttr;
        if (
          hasExplicitHtmlDimensions ||
          media.hasAspectRatio ||
          media.hasExplicitCssDimensions
        ) {
          continue;
        }

        const srcDetail = media.src.length > 0 ? ` (src="${media.src}")` : "";
        violations.push({
          code: UX_004_CODE,
          severity: context.severity,
          file: location,
          message: `Visible <${media.tag}> \`${media.selector}\`${srcDetail} on ${page.route} (${vp}) lacks explicit dimensions (rendered ${formatPx(media.renderedWidth)}x${formatPx(media.renderedHeight)}px).`,
          fix: `Add explicit \`width\` and \`height\` HTML attributes, a CSS \`aspect-ratio\`, or explicit non-auto CSS \`width\` and \`height\` (e.g. Tailwind \`w-10 h-10\`) to <${media.tag}> \`${media.selector}\`.`,
          docsUrl: UX_004_DOCS_URL,
        });
      }
    }

    return violations;
  },
};
