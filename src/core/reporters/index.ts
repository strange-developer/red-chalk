import type {
  CheckResult,
  OutputFormat,
  RuleMeta,
  StatsSummary,
} from "../types.ts";
import {
  formatAgentCheckResult,
  formatAgentRulesList,
  formatAgentStatsSummary,
} from "./agent.ts";
import {
  formatHumanCheckResult,
  formatHumanRulesList,
  formatHumanStatsSummary,
} from "./human.ts";
import {
  formatJsonCheckResult,
  formatJsonRulesList,
  formatJsonStatsSummary,
} from "./json.ts";

export function formatCheckResult(
  result: CheckResult,
  format: OutputFormat,
): string {
  switch (format) {
    case "agent":
      return formatAgentCheckResult(result);
    case "human":
      return formatHumanCheckResult(result);
    case "json":
      return formatJsonCheckResult(result);
    default: {
      const _exhaustive: never = format;
      return String(_exhaustive);
    }
  }
}

export function formatRulesList(
  rules: readonly RuleMeta[],
  format: OutputFormat,
): string {
  switch (format) {
    case "agent":
      return formatAgentRulesList(rules);
    case "human":
      return formatHumanRulesList(rules);
    case "json":
      return formatJsonRulesList(rules);
    default: {
      const _exhaustive: never = format;
      return String(_exhaustive);
    }
  }
}

export function formatStatsSummary(
  summary: StatsSummary,
  format: OutputFormat,
): string {
  switch (format) {
    case "agent":
      return formatAgentStatsSummary(summary);
    case "human":
      return formatHumanStatsSummary(summary);
    case "json":
      return formatJsonStatsSummary(summary);
    default: {
      const _exhaustive: never = format;
      return String(_exhaustive);
    }
  }
}
