import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";
import { resolveUxSnapshot } from "../../core/ux-session.ts";

const UX_001_CODE = "UX-001";
const UX_001_DOCS_URL = formatRuleDocsUrl(UX_001_CODE);

export const UX_001_REMEDIATION =
  "Eliminate runtime console.error logs, uncaught pageerror exceptions, and HTTP >= 400 responses during route loads (or explicitly allow expected statuses via `ux.allowedErrorStatuses`).";

function formatViewportLocation(
  url: string,
  width: number,
  height: number,
): string {
  return `${url} (${width}x${height})`;
}

export const uxNoRuntimeErrorsRule: Rule = {
  code: UX_001_CODE,
  tier: "ux",
  defaultSeverity: "error",
  title: "Disallow runtime console, page, and HTTP errors",
  description:
    "Flags `console.error` logs, uncaught `pageerror` exceptions, and HTTP `>= 400` responses (not listed in `ux.allowedErrorStatuses`) across configured routes and viewports.",
  remediation: UX_001_REMEDIATION,
  configKeys: [
    "tiers.ux",
    "rules.UX-001",
    "ux.baseUrl",
    "ux.routes",
    "ux.viewports",
    "ux.allowedErrorStatuses",
  ],
  examples: {
    lang: "ts",
    bad: [
      "// Route logs an error and fetches a missing asset (404):",
      "console.error('Failed to hydrate user profile');",
      "await fetch('/api/missing-endpoint'); // HTTP 404",
    ].join("\n"),
    good: [
      "// Handle errors cleanly and verify every loaded route returns 2xx/3xx:",
      "const res = await fetch('/api/profile');",
      "if (!res.ok) {",
      "  renderFallbackState();",
      "}",
    ].join("\n"),
  },
  docsUrl: UX_001_DOCS_URL,
  async run(context: RuleContext): Promise<readonly Violation[]> {
    const snapshot = await resolveUxSnapshot(context);
    const allowedStatuses = new Set(context.config.ux.allowedErrorStatuses ?? []);
    const violations: Violation[] = [];

    for (const page of snapshot.pages) {
      const vp = `${page.viewport.width}x${page.viewport.height}`;
      const location = formatViewportLocation(
        page.url,
        page.viewport.width,
        page.viewport.height,
      );

      for (const consoleErr of page.consoleErrors) {
        const sourceLocation =
          consoleErr.locationUrl !== undefined &&
          consoleErr.locationUrl.length > 0
            ? consoleErr.lineNumber !== undefined
              ? ` (${consoleErr.locationUrl}:${consoleErr.lineNumber})`
              : ` (${consoleErr.locationUrl})`
            : "";

        violations.push({
          code: UX_001_CODE,
          severity: context.severity,
          file: location,
          message: `Console error on ${page.route} (${vp}): ${consoleErr.text}${sourceLocation}`,
          fix: "Resolve the underlying client error so loading this route emits zero `console.error` messages.",
          docsUrl: UX_001_DOCS_URL,
        });
      }

      for (const pageErr of page.pageErrors) {
        violations.push({
          code: UX_001_CODE,
          severity: context.severity,
          file: location,
          message: `Uncaught page error on ${page.route} (${vp}): ${pageErr}`,
          fix: "Fix the uncaught runtime exception or guard the failing code path before rendering this route.",
          docsUrl: UX_001_DOCS_URL,
        });
      }

      let sawDocumentErrorInResponses = false;
      for (const response of page.responses) {
        if (response.status < 400 || allowedStatuses.has(response.status)) {
          continue;
        }
        if (response.isDocument && response.status === page.documentStatus) {
          sawDocumentErrorInResponses = true;
        }
        violations.push({
          code: UX_001_CODE,
          severity: context.severity,
          file: location,
          message: `HTTP ${response.status} (${response.resourceType}) for ${response.url} on ${page.route} (${vp}).`,
          fix: `Fix the failing ${response.resourceType} response for ${response.url}, or add ${response.status} to \`ux.allowedErrorStatuses\` if this status is intentional.`,
          docsUrl: UX_001_DOCS_URL,
        });
      }

      if (
        page.documentStatus >= 400 &&
        !allowedStatuses.has(page.documentStatus) &&
        !sawDocumentErrorInResponses
      ) {
        violations.push({
          code: UX_001_CODE,
          severity: context.severity,
          file: location,
          message: `HTTP ${page.documentStatus} (document) for ${page.url} on ${page.route} (${vp}).`,
          fix: `Ensure route ${page.route} responds with a 2xx/3xx status, or add ${page.documentStatus} to \`ux.allowedErrorStatuses\` if intentional.`,
          docsUrl: UX_001_DOCS_URL,
        });
      }
    }

    return violations;
  },
};
