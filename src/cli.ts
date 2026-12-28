#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { defineCommand, runMain } from "citty";
import { loadConfig } from "./core/config-loader.ts";
import { RedChalkError } from "./core/errors.ts";
import { formatCheckResult, formatRulesList } from "./core/reporters/index.ts";
import { resolveAllRules, runChecks } from "./core/runner.ts";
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

function parseTier(raw: string): TierSelection {
  if (!isTierSelection(raw)) {
    throw new RedChalkError(
      `Invalid --tier value "${raw}". Valid values: static, arch, ux, all.`,
    );
  }
  return raw;
}

function parseFormat(raw: string): OutputFormat {
  if (!isOutputFormat(raw)) {
    throw new RedChalkError(
      `Invalid --format value "${raw}". Valid values: ${OUTPUT_FORMATS.join(", ")}.`,
    );
  }
  return raw;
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
  },
  async run({ args }) {
    try {
      const tier = parseTier(args.tier);
      const format = parseFormat(args.format);
      const cwd = process.cwd();
      const config = await loadConfig(
        args.config === undefined ? { cwd } : { cwd, configPath: args.config },
      );
      const result = await runChecks({
        tier,
        config,
        cwd,
        changedOnly: args.changed,
      });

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
      const cwd = process.cwd();
      const config = await loadConfig(
        args.config === undefined ? { cwd } : { cwd, configPath: args.config },
      );
      const rules = await resolveAllRules(config, cwd);

      process.stdout.write(`${formatRulesList(rules, format)}\n`);
      process.exitCode = 0;
    } catch (error) {
      handleRuntimeError(error);
    }
  },
});

const main = defineCommand({
  meta: {
    name: "red-chalk",
    version: readPackageVersion(),
    description:
      "Deterministic, agent-native verification CLI for TypeScript apps and web frontends.",
  },
  subCommands: {
    check: checkCommand,
    rules: rulesCommand,
  },
});

runMain(main);
