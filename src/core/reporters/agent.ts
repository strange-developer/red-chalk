import type { CheckResult, RuleMeta, Violation } from "../types.ts";

function formatLocation(violation: Violation): string {
  return violation.line === undefined
    ? violation.file
    : `${violation.file}:${violation.line}`;
}

function formatSummaryCounts(errorCount: number, warningCount: number): string {
  const parts: string[] = [];
  if (errorCount > 0 || warningCount === 0) {
    parts.push(`${errorCount} ${errorCount === 1 ? "error" : "errors"}`);
  }
  if (warningCount > 0) {
    parts.push(`${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`);
  }
  return parts.join(", ");
}

export function formatAgentCheckResult(result: CheckResult): string {
  const status = result.exitCode === 0 ? "PASS" : "FAIL";
  const header = `[${status}] red-chalk (tier: ${result.tier}) — ${formatSummaryCounts(result.errorCount, result.warningCount)}`;

  if (result.violations.length === 0) {
    return header;
  }

  const lines = [header];
  result.violations.forEach((violation, index) => {
    lines.push(`${index + 1}. [${violation.code}] ${formatLocation(violation)}`);
    lines.push(`   ${violation.message}`);
    lines.push(`   Fix: ${violation.fix}`);
    lines.push(`   Docs: ${violation.docsUrl}`);
  });
  return lines.join("\n");
}

export function formatAgentRulesList(rules: readonly RuleMeta[]): string {
  if (rules.length === 0) {
    return "No rules registered.";
  }

  return rules
    .map(
      (rule) =>
        `[${rule.code}] (tier: ${rule.tier}, severity: ${rule.defaultSeverity}) ${rule.description}`,
    )
    .join("\n");
}
