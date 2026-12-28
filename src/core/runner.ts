import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { RULE_REGISTRY } from "../rules/registry.ts";
import { RedChalkError } from "./errors.ts";
import { getChangedFiles } from "./git.ts";
import type {
  CheckResult,
  ResolvedRedChalkConfig,
  Rule,
  RuleContext,
  Severity,
  TierSelection,
  Violation,
} from "./types.ts";

const LOCAL_RULE_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".mts"]);
const DECLARATION_FILE_PATTERN = /\.d\.(ts|mts)$/;
const TEST_FILE_PATTERN = /\.(spec|test)\.(ts|js|mjs|mts)$/;

function isWithinDirectory(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function isRuleLike(value: unknown): value is Rule {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const examples = candidate["examples"];
  const configKeys = candidate["configKeys"];

  return (
    typeof candidate["code"] === "string" &&
    (candidate["tier"] === "static" ||
      candidate["tier"] === "arch" ||
      candidate["tier"] === "ux") &&
    (candidate["defaultSeverity"] === "error" ||
      candidate["defaultSeverity"] === "warn") &&
    typeof candidate["title"] === "string" &&
    typeof candidate["description"] === "string" &&
    typeof candidate["remediation"] === "string" &&
    Array.isArray(configKeys) &&
    configKeys.every((key) => typeof key === "string") &&
    typeof examples === "object" &&
    examples !== null &&
    !Array.isArray(examples) &&
    typeof (examples as Record<string, unknown>)["bad"] === "string" &&
    typeof (examples as Record<string, unknown>)["good"] === "string" &&
    typeof candidate["docsUrl"] === "string" &&
    typeof candidate["run"] === "function"
  );
}

export function ensurePlaywrightAvailable(
  cwd: string,
  resolveFn?: (specifier: string) => string,
): void {
  const targetRequire =
    resolveFn ??
    ((specifier: string) =>
      createRequire(pathToFileURL(path.join(cwd, "package.json")).href).resolve(
        specifier,
      ));
  try {
    targetRequire("playwright");
  } catch (error) {
    throw new RedChalkError(
      "Playwright is required to run `ux` tier rules, but it is not installed. Install it with: pnpm add -D playwright",
      { cause: error },
    );
  }
}

export async function loadLocalRules(
  localRulesDir: string,
  cwd: string,
): Promise<readonly Rule[]> {
  if (localRulesDir.trim().length === 0) {
    throw new RedChalkError(
      "Invalid localRulesDir: path must be a non-empty directory path.",
    );
  }

  const resolvedDir = path.resolve(cwd, localRulesDir);
  if (!existsSync(resolvedDir)) {
    throw new RedChalkError(`Configured localRulesDir not found: ${resolvedDir}`);
  }

  let realCwd: string;
  let realDir: string;
  try {
    const stats = statSync(resolvedDir);
    if (!stats.isDirectory()) {
      throw new RedChalkError(
        `Configured localRulesDir is not a directory: ${resolvedDir}`,
      );
    }
    realCwd = realpathSync(cwd);
    realDir = realpathSync(resolvedDir);
  } catch (error) {
    if (error instanceof RedChalkError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to access localRulesDir ${resolvedDir}: ${detail}`,
      { cause: error },
    );
  }

  if (!isWithinDirectory(realDir, realCwd)) {
    throw new RedChalkError(
      `Configured localRulesDir must reside within the repository root: ${resolvedDir}`,
    );
  }

  let entries;
  try {
    entries = readdirSync(realDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to read localRulesDir ${realDir}: ${detail}`,
      { cause: error },
    );
  }

  const rules: Rule[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (
      DECLARATION_FILE_PATTERN.test(entry.name) ||
      TEST_FILE_PATTERN.test(entry.name)
    ) {
      continue;
    }
    const ext = path.extname(entry.name);
    if (!LOCAL_RULE_EXTENSIONS.has(ext)) {
      continue;
    }

    const filePath = path.join(realDir, entry.name);
    try {
      const realFile = realpathSync(filePath);
      if (!isWithinDirectory(realFile, realDir)) {
        throw new RedChalkError(
          `Local rule file escapes localRulesDir: ${filePath}`,
        );
      }
      const jiti = createJiti(pathToFileURL(realFile).href, {
        moduleCache: false,
      });
      const mod: unknown = await jiti.import(realFile, { default: true });
      if (!isRuleLike(mod)) {
        throw new RedChalkError(
          `Invalid local rule module ${filePath}: default export must implement the Rule interface.`,
        );
      }
      rules.push(mod);
    } catch (error) {
      if (error instanceof RedChalkError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new RedChalkError(
        `Failed to load local rule module ${filePath}: ${detail}`,
        { cause: error },
      );
    }
  }

  return rules;
}

export async function resolveAllRules(
  config: ResolvedRedChalkConfig,
  cwd: string,
): Promise<readonly Rule[]> {
  const seenCodes = new Set(RULE_REGISTRY.map((rule) => rule.code));
  const combined: Rule[] = [...RULE_REGISTRY];

  if (config.localRulesDir !== undefined) {
    const localRules = await loadLocalRules(config.localRulesDir, cwd);
    for (const rule of localRules) {
      if (seenCodes.has(rule.code)) {
        throw new RedChalkError(
          `Duplicate rule code "${rule.code}" found in localRulesDir (${config.localRulesDir}).`,
        );
      }
      seenCodes.add(rule.code);
      combined.push(rule);
    }
  }

  return combined.sort((a, b) => a.code.localeCompare(b.code));
}

function compareViolations(a: Violation, b: Violation): number {
  const fileCmp = a.file.localeCompare(b.file);
  if (fileCmp !== 0) {
    return fileCmp;
  }
  const lineDiff = (a.line ?? 0) - (b.line ?? 0);
  if (lineDiff !== 0) {
    return lineDiff;
  }
  const codeCmp = a.code.localeCompare(b.code);
  if (codeCmp !== 0) {
    return codeCmp;
  }
  return a.message.localeCompare(b.message);
}

export interface RunChecksOptions {
  readonly tier: TierSelection;
  readonly config: ResolvedRedChalkConfig;
  readonly cwd: string;
  readonly changedOnly: boolean;
}

export async function runChecks(options: RunChecksOptions): Promise<CheckResult> {
  const { tier, config, cwd, changedOnly } = options;
  const allRules = await resolveAllRules(config, cwd);

  const selected: Array<{ rule: Rule; severity: Severity }> = [];
  for (const rule of allRules) {
    if (tier !== "all" && rule.tier !== tier) {
      continue;
    }
    if (!config.tiers[rule.tier]) {
      continue;
    }
    const override = config.rules[rule.code];
    if (override === "off") {
      continue;
    }
    selected.push({
      rule,
      severity: override ?? rule.defaultSeverity,
    });
  }

  if (tier === "ux" || selected.some((item) => item.rule.tier === "ux")) {
    ensurePlaywrightAvailable(cwd);
  }

  const changedFiles = changedOnly ? getChangedFiles(cwd) : undefined;
  const violations: Violation[] = [];

  for (const { rule, severity } of selected) {
    const context: RuleContext =
      changedFiles === undefined
        ? { cwd, config, changedOnly, severity }
        : { cwd, config, changedOnly, changedFiles, severity };
    const ruleViolations = await rule.run(context);
    for (const violation of ruleViolations) {
      violations.push({ ...violation, severity });
    }
  }

  violations.sort(compareViolations);

  let errorCount = 0;
  let warningCount = 0;
  for (const violation of violations) {
    if (violation.severity === "error") {
      errorCount += 1;
    } else {
      warningCount += 1;
    }
  }

  return {
    tier,
    violations,
    errorCount,
    warningCount,
    rulesRun: selected.length,
    exitCode: errorCount > 0 ? 1 : 0,
  };
}
