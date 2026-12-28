import type { CheckResult, RuleMeta, Violation } from "../types.ts";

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
