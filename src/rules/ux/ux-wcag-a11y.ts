import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";
import { resolveUxSnapshot } from "../../core/ux-session.ts";

const UX_006_CODE = "UX-006";
const UX_006_DOCS_URL = formatRuleDocsUrl(UX_006_CODE);

export const UX_006_REMEDIATION =
  "Set `<html lang=\"en\">` (or the appropriate BCP 47 tag), wrap primary page content in a single visible `<main>` landmark, render at most one visible `<h1>` heading per page, give every interactive control an accessible name (`textContent`, `aria-label`, `aria-labelledby`, or associated `<label>`), and resolve any WCAG 2.2 A/AA `axe-core` violations.";

function formatTargets(
  nodes: readonly {
    readonly target: readonly string[];
    readonly html?: string;
  }[],
): string {
  const selectors: string[] = [];
  for (const node of nodes) {
    const joined = node.target.join(" ").trim();
    if (joined.length > 0 && !selectors.includes(joined)) {
      selectors.push(joined);
    }
    if (selectors.length >= 3) {
      break;
    }
  }
  if (selectors.length === 0) {
    return "";
  }
  const extraCount = nodes.length - selectors.length;
  const suffix = extraCount > 0 ? ` (+${extraCount} more)` : "";
  return ` [${selectors.join(", ")}${suffix}]`;
}

export const uxWcagA11yRule: Rule = {
  code: UX_006_CODE,
  tier: "ux",
  defaultSeverity: "error",
  title: "Enforce live WCAG 2.2 A/AA accessibility and landmark/heading hygiene",
  description:
    "Audits live rendered pages for deterministic accessibility hygiene (`<html lang>`, visible `<main>` landmark, at most one visible `<h1>`, and accessible names on interactive controls) and reports WCAG 2.2 A/AA `axe-core` violations when `axe-core` is installed.",
  remediation: UX_006_REMEDIATION,
  configKeys: [
    "tiers.ux",
    "rules.UX-006",
    "ux.baseUrl",
    "ux.routes",
    "ux.viewports",
  ],
  examples: {
    lang: "html",
    bad: [
      "<html>",
      "  <body>",
      "    <h1>Dashboard</h1>",
      "    <h1>Secondary Banner</h1>",
      "    <button><svg viewBox=\"0 0 24 24\"></svg></button>",
      "  </body>",
      "</html>",
    ].join("\n"),
    good: [
      "<html lang=\"en\">",
      "  <body>",
      "    <main>",
      "      <h1>Dashboard</h1>",
      "      <button aria-label=\"Close dialog\"><svg aria-hidden=\"true\" viewBox=\"0 0 24 24\"></svg></button>",
      "    </main>",
      "  </body>",
      "</html>",
    ].join("\n"),
  },
  docsUrl: UX_006_DOCS_URL,
  async run(context: RuleContext): Promise<readonly Violation[]> {
    const snapshot = await resolveUxSnapshot(context);
    const violations: Violation[] = [];

    const seenMissingLang = new Set<string>();
    const seenMissingMain = new Set<string>();
    const seenMultipleH1 = new Set<string>();
    const seenUnlabeledControls = new Set<string>();
    const seenAxeViolations = new Set<string>();

    for (const page of snapshot.pages) {
      const a11y = page.a11y;
      if (a11y === undefined) {
        continue;
      }

      const vp = `${page.viewport.width}x${page.viewport.height}`;
      const routeKey = page.url.length > 0 ? page.url : page.route;

      // 1. Missing or empty <html lang>
      if (
        (a11y.htmlLang === undefined || a11y.htmlLang.trim().length === 0) &&
        !seenMissingLang.has(routeKey)
      ) {
        seenMissingLang.add(routeKey);
        violations.push({
          code: UX_006_CODE,
          severity: context.severity,
          file: page.url,
          message: `Page ${page.route} is missing a non-empty \`lang\` attribute on \`<html>\`.`,
          fix: 'Add a valid BCP 47 language tag to the root element (e.g. `<html lang="en">`).',
          docsUrl: UX_006_DOCS_URL,
        });
      }

      // 2. Missing <main> landmark
      if (a11y.mainLandmarkCount === 0 && !seenMissingMain.has(routeKey)) {
        seenMissingMain.add(routeKey);
        violations.push({
          code: UX_006_CODE,
          severity: context.severity,
          file: `${page.url} (${vp})`,
          message: `Page ${page.route} (${vp}) has no visible \`<main>\` landmark (or \`role="main"\`).`,
          fix: "Wrap the page's primary content inside a visible `<main>` landmark so keyboard and screen-reader users can jump directly to main content.",
          docsUrl: UX_006_DOCS_URL,
        });
      }

      // 3. Multiple visible <h1> headings (0 or 1 is allowed)
      if (a11y.visibleH1Count > 1 && !seenMultipleH1.has(routeKey)) {
        seenMultipleH1.add(routeKey);
        violations.push({
          code: UX_006_CODE,
          severity: context.severity,
          file: `${page.url} (${vp})`,
          message: `Page ${page.route} (${vp}) renders ${a11y.visibleH1Count} visible \`<h1>\` headings; expected at most one visible \`<h1>\`.`,
          fix: "Use a single visible `<h1>` for the primary page title and demote secondary headings to `<h2>`–`<h6>`.",
          docsUrl: UX_006_DOCS_URL,
        });
      }

      // 4. Unlabeled interactive controls (deduped by selector per route)
      for (const control of a11y.unlabeledControls) {
        const controlKey = `${routeKey}::${control.selector}`;
        if (seenUnlabeledControls.has(controlKey)) {
          continue;
        }
        seenUnlabeledControls.add(controlKey);

        const roleDetail =
          control.role !== undefined && control.role.length > 0
            ? ` (role="${control.role}")`
            : "";
        violations.push({
          code: UX_006_CODE,
          severity: context.severity,
          file: `${page.url} (${vp})`,
          message: `Interactive control \`${control.selector}\` (\`<${control.tag}>\`${roleDetail}) on ${page.route} has no accessible name.`,
          fix: `Provide visible text, an \`aria-label\`, \`aria-labelledby\`, or an associated \`<label>\` for \`${control.selector}\`.`,
          docsUrl: UX_006_DOCS_URL,
        });
      }

      // 5. Live axe-core WCAG 2.2 A/AA violations (deduped by id + route)
      for (const axeViolation of a11y.axeViolations) {
        const axeKey = `${routeKey}::${axeViolation.id}`;
        if (seenAxeViolations.has(axeKey)) {
          continue;
        }
        seenAxeViolations.add(axeKey);

        const impactTag =
          axeViolation.impact !== undefined && axeViolation.impact.length > 0
            ? ` (${axeViolation.impact})`
            : "";
        const targets = formatTargets(axeViolation.nodes);
        const helpRef =
          axeViolation.helpUrl !== undefined && axeViolation.helpUrl.length > 0
            ? ` See ${axeViolation.helpUrl}`
            : "";
        violations.push({
          code: UX_006_CODE,
          severity: context.severity,
          file: `${page.url} (${vp})`,
          message: `WCAG 2.2 accessibility violation \`${axeViolation.id}\`${impactTag} on ${page.route}: ${axeViolation.help}${targets}.`,
          fix: `Fix axe-core rule \`${axeViolation.id}\` (${axeViolation.description || axeViolation.help}).${helpRef}`,
          docsUrl: UX_006_DOCS_URL,
        });
      }
    }

    return violations;
  },
};
