import type {
  CheckResult,
  RuleMeta,
  StatsSummary,
  Violation,
} from "../types.ts";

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

function formatPassRatePercent(passRate: number): string {
  return `${(passRate * 100).toFixed(1)}%`;
}

export function formatAgentStatsSummary(summary: StatsSummary): string {
  const projectsLabel =
    summary.projects.length > 0 ? summary.projects.join(", ") : "none";
  const header = `[STATS] red-chalk — runs: ${summary.totalRuns} (pass: ${summary.passedRuns}, fail: ${summary.failedRuns}, passRate: ${formatPassRatePercent(summary.passRate)}, avgDuration: ${summary.avgDurationMs}ms, projects: ${projectsLabel})`;

  if (summary.rules.length === 0) {
    return `${header}\nNo rule stats recorded.`;
  }

  const lines = [header];
  for (const rule of summary.rules) {
    lines.push(
      `[${rule.code}] runs=${rule.runs} hits=${rule.hits} errors=${rule.errors} warnings=${rule.warnings} disabled=${rule.timesDisabled} avgMs=${rule.avgDurationMs}`,
    );
  }
  return lines.join("\n");
}
