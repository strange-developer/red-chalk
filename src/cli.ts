#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { defineCommand, runMain } from "citty";
import { loadConfig } from "./core/config-loader.ts";
import { RedChalkError } from "./core/errors.ts";
import {
  formatCheckResult,
  formatRulesList,
  formatStatsSummary,
} from "./core/reporters/index.ts";
import { resolveAllRules, runChecks, type RunMetrics } from "./core/runner.ts";
import {
  appendStatsRecord,
  buildStatsRecord,
  readStatsRecords,
  resolveStatsTarget,
  STATS_ENV_VAR,
  summarizeStats,
} from "./core/stats.ts";
import {
  isOutputFormat,
  isTierSelection,
  OUTPUT_FORMATS,
  type OutputFormat,
  type TierSelection,
} from "./core/types.ts";

function readPackageVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string"
    ) {
      return parsed.version;
    }
  } catch {
    // Fall through to default below if package.json is unavailable.
  }
  return "0.0.0";
}

const PACKAGE_VERSION = readPackageVersion();

function parseTier(raw: unknown): TierSelection {
  if (typeof raw !== "string" || !isTierSelection(raw)) {
    throw new RedChalkError(
      `Invalid --tier value "${String(raw)}". Valid values: static, arch, ux, all.`,
    );
  }
  return raw;
}

function parseFormat(raw: unknown): OutputFormat {
  if (typeof raw !== "string" || !isOutputFormat(raw)) {
    throw new RedChalkError(
      `Invalid --format value "${String(raw)}". Valid values: ${OUTPUT_FORMATS.join(", ")}.`,
    );
  }
  return raw;
}

function parseOptionalNonEmptyStringArg(
  raw: unknown,
  flagName: string,
  expectedLabel = "a non-empty string",
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new RedChalkError(
      `Invalid ${flagName} value: expected ${expectedLabel}.`,
    );
  }
  return raw.trim();
}

function parseSinceDays(raw: unknown): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new RedChalkError(
      "Invalid --since value: expected a positive number of days.",
    );
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RedChalkError(
      `Invalid --since value "${raw}": expected a positive finite number of days.`,
    );
  }
  return parsed;
}

function handleRuntimeError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[ERROR] ${message}\n`);
  process.exitCode = 2;
}

const checkCommand = defineCommand({
  meta: {
    name: "check",
    description: "Run verification rules against the current repository.",
  },
  args: {
    tier: {
      type: "string",
      description: "Rule tier to execute: static | arch | ux | all",
      default: "static",
    },
    format: {
      type: "string",
      description: "Output format: agent | human | json",
      default: "agent",
    },
    config: {
      type: "string",
      description: "Path to red-chalk config file (defaults to red-chalk.config.ts)",
    },
    changed: {
      type: "boolean",
      description: "Only check files changed in git diff",
      default: false,
    },
    "stats-file": {
      type: "string",
      description: "Append run metrics as JSONL to the specified file path",
    },
  },
  async run({ args }) {
    try {
      const tier = parseTier(args.tier);
      const format = parseFormat(args.format);
      const configArg = parseOptionalNonEmptyStringArg(
        args.config,
        "--config",
        "a non-empty file path",
      );
      const cliStatsFile = parseOptionalNonEmptyStringArg(
        args["stats-file"],
        "--stats-file",
        "a non-empty file path",
      );
      const cwd = process.cwd();
      const config = await loadConfig(
        configArg === undefined ? { cwd } : { cwd, configPath: configArg },
      );
      const envStatsFile = process.env[STATS_ENV_VAR];
      const statsTarget = resolveStatsTarget({
        cwd,
        ...(cliStatsFile !== undefined ? { cliStatsFile } : {}),
        ...(envStatsFile !== undefined ? { envStatsFile } : {}),
        ...(config.statsFile !== undefined
          ? { configStatsFile: config.statsFile }
          : {}),
      });

      let capturedMetrics: RunMetrics | undefined;
      const result = await runChecks({
        tier,
        config,
        cwd,
        changedOnly: args.changed,
        ...(statsTarget !== undefined
          ? {
              onMetrics: (metrics: RunMetrics) => {
                capturedMetrics = metrics;
              },
            }
          : {}),
      });

      if (statsTarget !== undefined && capturedMetrics !== undefined) {
        const record = buildStatsRecord({
          cwd,
          result,
          metrics: capturedMetrics,
          changedOnly: args.changed,
          version: PACKAGE_VERSION,
        });
        try {
          appendStatsRecord(statsTarget, record, cwd);
        } catch (error) {
          if (error instanceof RedChalkError) {
            throw error;
          }
          const detail = error instanceof Error ? error.message : String(error);
          process.stderr.write(
            `[WARN] Failed to append stats to ${statsTarget.path}: ${detail}\n`,
          );
        }
      }

      process.stdout.write(`${formatCheckResult(result, format)}\n`);
      process.exitCode = result.exitCode;
    } catch (error) {
      handleRuntimeError(error);
    }
  },
});

const rulesCommand = defineCommand({
  meta: {
    name: "rules",
    description: "List all registered verification rules.",
  },
  args: {
    format: {
      type: "string",
      description: "Output format: agent | human | json",
      default: "agent",
    },
    config: {
      type: "string",
      description: "Optional path to red-chalk config file to include local rules",
    },
  },
  async run({ args }) {
    try {
      const format = parseFormat(args.format);
      const configArg = parseOptionalNonEmptyStringArg(
        args.config,
        "--config",
        "a non-empty file path",
      );
      const cwd = process.cwd();
      const config = await loadConfig(
        configArg === undefined ? { cwd } : { cwd, configPath: configArg },
      );
      const rules = await resolveAllRules(config, cwd);

      process.stdout.write(`${formatRulesList(rules, format)}\n`);
      process.exitCode = 0;
    } catch (error) {
      handleRuntimeError(error);
    }
  },
});

const statsCommand = defineCommand({
  meta: {
    name: "stats",
    description: "Summarize local verification metrics from a JSONL stats log.",
  },
  args: {
    "stats-file": {
      type: "string",
      description: "Path to JSONL stats log file",
    },
    config: {
      type: "string",
      description: "Path to red-chalk config file (defaults to red-chalk.config.ts)",
    },
    format: {
      type: "string",
      description: "Output format: agent | human | json",
      default: "agent",
    },
    project: {
      type: "string",
      description: "Filter stats to a single project name",
    },
    since: {
      type: "string",
      description: "Only include runs from the last N days",
    },
  },
  async run({ args }) {
    try {
      const format = parseFormat(args.format);
      const configArg = parseOptionalNonEmptyStringArg(
        args.config,
        "--config",
        "a non-empty file path",
      );
      const cliStatsFile = parseOptionalNonEmptyStringArg(
        args["stats-file"],
        "--stats-file",
        "a non-empty file path",
      );
      const project = parseOptionalNonEmptyStringArg(args.project, "--project");
      const sinceDays = parseSinceDays(args.since);
      const cwd = process.cwd();
      const envStatsFile = process.env[STATS_ENV_VAR];
      const hasEnvStatsFile =
        envStatsFile !== undefined && envStatsFile.trim().length > 0;

      let configStatsFile: string | undefined;
      if (
        configArg !== undefined ||
        (cliStatsFile === undefined && !hasEnvStatsFile)
      ) {
        const config = await loadConfig(
          configArg === undefined ? { cwd } : { cwd, configPath: configArg },
        );
        configStatsFile = config.statsFile;
      }

      const statsTarget = resolveStatsTarget({
        cwd,
        ...(cliStatsFile !== undefined ? { cliStatsFile } : {}),
        ...(envStatsFile !== undefined ? { envStatsFile } : {}),
        ...(configStatsFile !== undefined ? { configStatsFile } : {}),
      });

      if (statsTarget === undefined) {
        throw new RedChalkError(
          `No stats file configured. Pass --stats-file <path>, set ${STATS_ENV_VAR}, or configure statsFile in red-chalk.config.ts.`,
        );
      }

      const { records, skippedLines } = readStatsRecords(statsTarget, cwd);
      if (skippedLines > 0) {
        process.stderr.write(
          `[WARN] Skipped ${skippedLines} malformed line(s) in ${statsTarget.path}\n`,
        );
      }

      const summary = summarizeStats(records, {
        skippedLines,
        ...(project !== undefined ? { project } : {}),
        ...(sinceDays !== undefined ? { sinceDays } : {}),
      });

      process.stdout.write(`${formatStatsSummary(summary, format)}\n`);
      process.exitCode = 0;
    } catch (error) {
      handleRuntimeError(error);
    }
  },
});

const main = defineCommand({
  meta: {
    name: "red-chalk",
    version: PACKAGE_VERSION,
    description:
      "Deterministic, agent-native verification CLI for TypeScript apps and web frontends.",
  },
  subCommands: {
    check: checkCommand,
    rules: rulesCommand,
    stats: statsCommand,
  },
});

runMain(main);
