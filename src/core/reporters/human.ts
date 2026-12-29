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

export function formatHumanCheckResult(result: CheckResult): string {
  const status = result.exitCode === 0 ? "PASS" : "FAIL";
  const lines = [
    `red-chalk check [${status}]`,
    `Tier: ${result.tier} | Rules run: ${result.rulesRun} | Errors: ${result.errorCount} | Warnings: ${result.warningCount}`,
  ];

  if (result.violations.length === 0) {
    lines.push("No violations found.");
    return lines.join("\n");
  }

  lines.push("");
  for (const violation of result.violations) {
    lines.push(
      `  ${violation.severity.toUpperCase()} ${violation.code}  ${formatLocation(violation)}`,
    );
    lines.push(`    ${violation.message}`);
    lines.push(`    Fix: ${violation.fix}`);
    lines.push(`    Docs: ${violation.docsUrl}`);
  }
  return lines.join("\n");
}

export function formatHumanRulesList(rules: readonly RuleMeta[]): string {
  if (rules.length === 0) {
    return "No rules registered.";
  }

  const lines = [`Registered rules (${rules.length}):`, ""];
  for (const rule of rules) {
    lines.push(`${rule.code}  [${rule.tier}]  (${rule.defaultSeverity})  ${rule.title}`);
    lines.push(`  ${rule.description}`);
    lines.push(`  Docs: ${rule.docsUrl}`);
  }
  return lines.join("\n");
}

function formatPassRatePercent(passRate: number): string {
  return `${(passRate * 100).toFixed(1)}%`;
}

export function formatHumanStatsSummary(summary: StatsSummary): string {
  const projectsLabel =
    summary.projects.length > 0 ? summary.projects.join(", ") : "none";
  const lines = [
    "red-chalk stats",
    `Runs: ${summary.totalRuns} | Passed: ${summary.passedRuns} | Failed: ${summary.failedRuns} | Pass rate: ${formatPassRatePercent(summary.passRate)} | Avg duration: ${summary.avgDurationMs}ms`,
    `Projects: ${projectsLabel}`,
  ];

  if (summary.rules.length === 0) {
    lines.push("No rule stats recorded.");
    return lines.join("\n");
  }

  lines.push("");

  const headers = [
    "RULE",
    "RUNS",
    "HITS",
    "ERRORS",
    "WARNINGS",
    "DISABLED",
    "AVG MS",
  ] as const;
  const rows = summary.rules.map((rule) => [
    rule.code,
    String(rule.runs),
    String(rule.hits),
    String(rule.errors),
    String(rule.warnings),
    String(rule.timesDisabled),
    String(rule.avgDurationMs),
  ]);

  const widths = headers.map((header, colIdx) => {
    let max = header.length;
    for (const row of rows) {
      const cell = row[colIdx] ?? "";
      if (cell.length > max) {
        max = cell.length;
      }
    }
    return max;
  });

  const formatRow = (cells: readonly string[]): string =>
    cells
      .map((cell, colIdx) => {
        const width = widths[colIdx] ?? 0;
        return colIdx === 0 ? cell.padEnd(width) : cell.padStart(width);
      })
      .join("  ");

  lines.push(formatRow(headers));
  lines.push(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows) {
    lines.push(formatRow(row));
  }

  return lines.join("\n");
}
