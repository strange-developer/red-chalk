import type { CheckResult, RuleMeta, StatsSummary } from "../types.ts";

export function formatJsonCheckResult(result: CheckResult): string {
  return JSON.stringify(result, null, 2);
}

export function formatJsonRulesList(rules: readonly RuleMeta[]): string {
  const serializable = rules.map((rule) => ({
    code: rule.code,
    tier: rule.tier,
    defaultSeverity: rule.defaultSeverity,
    title: rule.title,
    description: rule.description,
    remediation: rule.remediation,
    configKeys: rule.configKeys,
    examples: rule.examples,
    docsUrl: rule.docsUrl,
  }));
  return JSON.stringify({ rules: serializable }, null, 2);
}

export function formatJsonStatsSummary(summary: StatsSummary): string {
  return JSON.stringify(summary, null, 2);
}
