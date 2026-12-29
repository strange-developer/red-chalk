import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { RedChalkError } from "./errors.ts";
import type { RunMetrics } from "./runner.ts";
import {
  isTierSelection,
  type CheckResult,
  type RuleStatsEntry,
  type RuleStatsRollup,
  type StatsRecord,
  type StatsSummary,
} from "./types.ts";

export const STATS_ENV_VAR = "RED_CHALK_STATS_FILE";
export const STATS_SCHEMA_VERSION = 1;

export type StatsTargetSource = "cli" | "env" | "config";

export interface ResolvedStatsTarget {
  readonly path: string;
  readonly source: StatsTargetSource;
}

export interface ResolveStatsTargetOptions {
  readonly cwd: string;
  readonly cliStatsFile?: string;
  readonly envStatsFile?: string;
  readonly configStatsFile?: string;
}

export interface BuildStatsRecordOptions {
  readonly cwd: string;
  readonly result: CheckResult;
  readonly metrics: RunMetrics;
  readonly changedOnly: boolean;
  readonly version?: string;
  readonly timestamp?: string;
}

export interface ReadStatsRecordsResult {
  readonly records: readonly StatsRecord[];
  readonly skippedLines: number;
}

export interface SummarizeStatsOptions {
  readonly project?: string;
  readonly sinceDays?: number;
  readonly nowMs?: number;
  readonly skippedLines?: number;
}

const MS_PER_DAY = 86_400_000;

let cachedFallbackVersion: string | undefined;

function readFallbackPackageVersion(): string {
  if (cachedFallbackVersion !== undefined) {
    return cachedFallbackVersion;
  }
  const candidates = [
    new URL("../package.json", import.meta.url),
    new URL("../../package.json", import.meta.url),
  ];
  for (const candidate of candidates) {
    try {
      const raw = readFileSync(candidate, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "version" in parsed &&
        typeof parsed.version === "string"
      ) {
        cachedFallbackVersion = parsed.version;
        return cachedFallbackVersion;
      }
    } catch {
      // Try next candidate path.
    }
  }
  cachedFallbackVersion = "0.0.0";
  return cachedFallbackVersion;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 0;
  }
  return Math.round(ms * 100) / 100;
}

function isWithinDirectory(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function expandTilde(rawPath: string): string {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function resolveUserStatsPath(
  rawPath: string,
  cwd: string,
  label: string,
): string {
  if (rawPath.includes("\0")) {
    throw new RedChalkError(
      `Invalid ${label} value: path must not contain null bytes.`,
    );
  }
  const expanded = expandTilde(rawPath);
  const resolved = path.resolve(cwd, expanded);

  try {
    const st = statSync(resolved);
    if (st.isDirectory()) {
      throw new RedChalkError(
        `Invalid ${label} path "${rawPath}": target is a directory (${resolved}).`,
      );
    }
  } catch (error) {
    if (error instanceof RedChalkError) {
      throw error;
    }
    // Non-existent paths or unreadable parents are deferred to append/read.
  }

  return resolved;
}

export function resolveConfinedPathWithinCwd(
  rawPath: string,
  cwd: string,
): string {
  if (rawPath.includes("\0")) {
    throw new RedChalkError(
      "Invalid config.statsFile value: path must not contain null bytes.",
    );
  }
  if (
    rawPath === "~" ||
    rawPath.startsWith("~/") ||
    rawPath.startsWith("~\\")
  ) {
    throw new RedChalkError(
      `Invalid config.statsFile "${rawPath}": home-directory paths are not allowed in repository config.`,
    );
  }

  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to resolve working directory ${cwd}: ${detail}`,
      { cause: error },
    );
  }

  const resolved = path.resolve(realCwd, rawPath);
  if (!isWithinDirectory(resolved, realCwd)) {
    throw new RedChalkError(
      `Configured statsFile must reside within the repository root: ${rawPath}`,
    );
  }
  if (resolved === realCwd) {
    throw new RedChalkError(
      `Configured statsFile cannot be the repository root directory: ${rawPath}`,
    );
  }

  const missingSegments: string[] = [];
  let current = resolved;

  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (error) {
      const code = getErrorCode(error);
      if (code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new RedChalkError(
            `Configured statsFile has no resolvable ancestor within repository root: ${rawPath}`,
            { cause: error },
          );
        }
        missingSegments.unshift(path.basename(current));
        current = parent;
        continue;
      }
      if (code === "ENOTDIR") {
        throw new RedChalkError(
          `Configured statsFile has a non-directory path component: ${rawPath}`,
          { cause: error },
        );
      }
      if (code === "ELOOP") {
        throw new RedChalkError(
          `Configured statsFile contains a symlink loop: ${rawPath}`,
          { cause: error },
        );
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new RedChalkError(
        `Failed to inspect configured statsFile ${rawPath}: ${detail}`,
        { cause: error },
      );
    }

    if (missingSegments.length === 0) {
      if (lst.isSymbolicLink()) {
        throw new RedChalkError(
          `Configured statsFile cannot be a symbolic link: ${rawPath}`,
        );
      }
      if (lst.isDirectory()) {
        throw new RedChalkError(
          `Configured statsFile cannot be a directory: ${rawPath}`,
        );
      }
      if (!lst.isFile()) {
        throw new RedChalkError(
          `Configured statsFile must be a regular file: ${rawPath}`,
        );
      }

      let realTarget: string;
      try {
        realTarget = realpathSync(current);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new RedChalkError(
          `Failed to resolve configured statsFile ${rawPath}: ${detail}`,
          { cause: error },
        );
      }

      if (!isWithinDirectory(realTarget, realCwd) || realTarget === realCwd) {
        throw new RedChalkError(
          `Configured statsFile escapes the repository root: ${rawPath}`,
        );
      }
      return realTarget;
    }

    // `current` is the deepest existing ancestor for a not-yet-existing target.
    let realAncestor: string;
    try {
      realAncestor = realpathSync(current);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new RedChalkError(
        `Configured statsFile traverses a dangling or unresolvable symlink (${current}): ${detail}`,
        { cause: error },
      );
    }

    let ancestorStat;
    try {
      ancestorStat = statSync(realAncestor);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new RedChalkError(
        `Failed to inspect configured statsFile ancestor ${realAncestor}: ${detail}`,
        { cause: error },
      );
    }

    if (!ancestorStat.isDirectory()) {
      throw new RedChalkError(
        `Configured statsFile has a non-directory ancestor: ${rawPath}`,
      );
    }

    if (!isWithinDirectory(realAncestor, realCwd)) {
      throw new RedChalkError(
        `Configured statsFile ancestor escapes the repository root: ${rawPath}`,
      );
    }

    const finalPath = path.join(realAncestor, ...missingSegments);
    if (!isWithinDirectory(finalPath, realCwd) || finalPath === realCwd) {
      throw new RedChalkError(
        `Configured statsFile escapes the repository root: ${rawPath}`,
      );
    }

    return finalPath;
  }
}

export function resolveStatsTarget(
  options: ResolveStatsTargetOptions,
): ResolvedStatsTarget | undefined {
  if (options.cliStatsFile !== undefined) {
    const trimmed = options.cliStatsFile.trim();
    if (trimmed.length === 0) {
      throw new RedChalkError(
        "Invalid --stats-file value: path must be a non-empty file path.",
      );
    }
    return {
      path: resolveUserStatsPath(trimmed, options.cwd, "--stats-file"),
      source: "cli",
    };
  }

  if (options.envStatsFile !== undefined) {
    const trimmed = options.envStatsFile.trim();
    if (trimmed.length > 0) {
      return {
        path: resolveUserStatsPath(trimmed, options.cwd, STATS_ENV_VAR),
        source: "env",
      };
    }
  }

  if (options.configStatsFile !== undefined) {
    const trimmed = options.configStatsFile.trim();
    if (trimmed.length === 0) {
      throw new RedChalkError(
        "Invalid config.statsFile value: path must be a non-empty file path.",
      );
    }
    return {
      path: resolveConfinedPathWithinCwd(trimmed, options.cwd),
      source: "config",
    };
  }

  return undefined;
}

export function buildStatsRecord(
  options: BuildStatsRecordOptions,
): StatsRecord {
  let realCwd: string;
  try {
    realCwd = realpathSync(options.cwd);
  } catch {
    realCwd = path.resolve(options.cwd);
  }
  const project = path.basename(realCwd) || "unknown";

  const disabledRules = Array.from(new Set(options.metrics.disabledRules)).sort(
    (a, b) => a.localeCompare(b),
  );

  const byRuleEntries = Object.entries(options.metrics.byRule)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([code, entry]): [string, RuleStatsEntry] => [
      code,
      {
        errors: entry.errors,
        warnings: entry.warnings,
        durationMs: roundMs(entry.durationMs),
      },
    ]);

  return {
    schemaVersion: STATS_SCHEMA_VERSION,
    timestamp: options.timestamp ?? new Date().toISOString(),
    project,
    version: options.version ?? readFallbackPackageVersion(),
    tier: options.result.tier,
    changedOnly: options.changedOnly,
    durationMs: roundMs(options.metrics.durationMs),
    exitCode: options.result.exitCode,
    rulesRun: options.result.rulesRun,
    errorCount: options.result.errorCount,
    warningCount: options.result.warningCount,
    disabledRules,
    byRule: Object.fromEntries(byRuleEntries),
  };
}

export function appendStatsRecord(
  target: ResolvedStatsTarget,
  record: StatsRecord,
  cwd?: string,
): void {
  let targetPath = target.path;
  let realCwd: string | undefined;

  if (target.source === "config" && cwd !== undefined) {
    targetPath = resolveConfinedPathWithinCwd(target.path, cwd);
    realCwd = realpathSync(cwd);
  }

  const parentDir = path.dirname(targetPath);
  mkdirSync(parentDir, { recursive: true });

  if (target.source === "config" && realCwd !== undefined) {
    let realParent: string;
    try {
      realParent = realpathSync(parentDir);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new RedChalkError(
        `Failed to verify statsFile parent directory ${parentDir}: ${detail}`,
        { cause: error },
      );
    }
    if (!isWithinDirectory(realParent, realCwd)) {
      throw new RedChalkError(
        `Configured statsFile parent directory escapes repository root: ${targetPath}`,
      );
    }
    targetPath = path.join(realParent, path.basename(targetPath));
  }

  const noFollow = constants.O_NOFOLLOW ?? 0;
  const openFlags =
    target.source === "config"
      ? constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollow
      : constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND;

  let fd: number;
  try {
    fd = openSync(targetPath, openFlags, 0o644);
  } catch (error) {
    const code = getErrorCode(error);
    if (
      target.source === "config" &&
      (code === "ELOOP" || code === "EMLINK")
    ) {
      throw new RedChalkError(
        `Refusing to write configured statsFile through a symlink: ${targetPath}`,
        { cause: error },
      );
    }
    throw error;
  }

  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      if (target.source === "config") {
        throw new RedChalkError(
          `Configured statsFile is not a regular file: ${targetPath}`,
        );
      }
      const err = new Error(
        `Stats target is not a regular file: ${targetPath}`,
      ) as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }

    const buf = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function parseStatsRecord(raw: unknown): StatsRecord | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  if (raw["schemaVersion"] !== STATS_SCHEMA_VERSION) {
    return null;
  }

  const timestamp = raw["timestamp"];
  if (
    typeof timestamp !== "string" ||
    timestamp.trim().length === 0 ||
    !Number.isFinite(Date.parse(timestamp))
  ) {
    return null;
  }

  const project = raw["project"];
  if (typeof project !== "string" || project.length === 0) {
    return null;
  }

  const version = raw["version"];
  if (typeof version !== "string") {
    return null;
  }

  const tier = raw["tier"];
  if (typeof tier !== "string" || !isTierSelection(tier)) {
    return null;
  }

  const changedOnly = raw["changedOnly"];
  if (typeof changedOnly !== "boolean") {
    return null;
  }

  const durationMs = raw["durationMs"];
  if (!isNonNegativeFinite(durationMs)) {
    return null;
  }

  const exitCode = raw["exitCode"];
  if (exitCode !== 0 && exitCode !== 1) {
    return null;
  }

  const rulesRun = raw["rulesRun"];
  const errorCount = raw["errorCount"];
  const warningCount = raw["warningCount"];
  if (
    !isNonNegativeInteger(rulesRun) ||
    !isNonNegativeInteger(errorCount) ||
    !isNonNegativeInteger(warningCount)
  ) {
    return null;
  }

  const rawDisabled = raw["disabledRules"];
  if (
    !Array.isArray(rawDisabled) ||
    rawDisabled.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    return null;
  }
  const disabledRules = Array.from(new Set(rawDisabled as string[])).sort(
    (a, b) => a.localeCompare(b),
  );

  const rawByRule = raw["byRule"];
  if (!isPlainObject(rawByRule)) {
    return null;
  }

  const parsedEntries: Array<[string, RuleStatsEntry]> = [];
  for (const [code, entry] of Object.entries(rawByRule)) {
    if (code.length === 0 || !isPlainObject(entry)) {
      return null;
    }
    const errors = entry["errors"];
    const warnings = entry["warnings"];
    const entryDurationMs = entry["durationMs"];
    if (
      !isNonNegativeInteger(errors) ||
      !isNonNegativeInteger(warnings) ||
      !isNonNegativeFinite(entryDurationMs)
    ) {
      return null;
    }
    parsedEntries.push([
      code,
      {
        errors,
        warnings,
        durationMs: entryDurationMs,
      },
    ]);
  }

  return {
    schemaVersion: STATS_SCHEMA_VERSION,
    timestamp,
    project,
    version,
    tier,
    changedOnly,
    durationMs,
    exitCode,
    rulesRun,
    errorCount,
    warningCount,
    disabledRules,
    byRule: Object.fromEntries(parsedEntries),
  };
}

export function readStatsRecords(
  target: ResolvedStatsTarget,
  cwd?: string,
): ReadStatsRecordsResult {
  let targetPath = target.path;
  if (target.source === "config" && cwd !== undefined) {
    targetPath = resolveConfinedPathWithinCwd(target.path, cwd);
  }

  const noFollow = constants.O_NOFOLLOW ?? 0;
  const openFlags =
    target.source === "config"
      ? constants.O_RDONLY | noFollow
      : constants.O_RDONLY;

  let fd: number;
  try {
    fd = openSync(targetPath, openFlags);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === "ENOENT") {
      throw new RedChalkError(`Stats file not found: ${targetPath}`, {
        cause: error,
      });
    }
    if (
      target.source === "config" &&
      (code === "ELOOP" || code === "EMLINK")
    ) {
      throw new RedChalkError(
        `Refusing to read configured statsFile through a symlink: ${targetPath}`,
        { cause: error },
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to read stats file ${targetPath}: ${detail}`,
      { cause: error },
    );
  }

  let content: string;
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new RedChalkError(
        `Stats path is not a regular file: ${targetPath}`,
      );
    }
    content = readFileSync(fd, "utf8");
  } catch (error) {
    if (error instanceof RedChalkError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to read stats file ${targetPath}: ${detail}`,
      { cause: error },
    );
  } finally {
    closeSync(fd);
  }

  const records: StatsRecord[] = [];
  let skippedLines = 0;

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skippedLines += 1;
      continue;
    }
    const record = parseStatsRecord(parsed);
    if (record === null) {
      skippedLines += 1;
      continue;
    }
    records.push(record);
  }

  return { records, skippedLines };
}

interface MutableRuleAccumulator {
  runs: number;
  hits: number;
  errors: number;
  warnings: number;
  timesDisabled: number;
  totalDurationMs: number;
}

export function summarizeStats(
  records: readonly StatsRecord[],
  options: SummarizeStatsOptions = {},
): StatsSummary {
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs =
    options.sinceDays !== undefined
      ? nowMs - options.sinceDays * MS_PER_DAY
      : undefined;

  let totalRuns = 0;
  let passedRuns = 0;
  let failedRuns = 0;
  let totalDurationMs = 0;
  const projectSet = new Set<string>();
  const ruleMap = new Map<string, MutableRuleAccumulator>();

  const getAccumulator = (code: string): MutableRuleAccumulator => {
    let acc = ruleMap.get(code);
    if (acc === undefined) {
      acc = {
        runs: 0,
        hits: 0,
        errors: 0,
        warnings: 0,
        timesDisabled: 0,
        totalDurationMs: 0,
      };
      ruleMap.set(code, acc);
    }
    return acc;
  };

  for (const record of records) {
    if (options.project !== undefined && record.project !== options.project) {
      continue;
    }
    if (cutoffMs !== undefined) {
      const tsMs = Date.parse(record.timestamp);
      if (!Number.isFinite(tsMs) || tsMs < cutoffMs) {
        continue;
      }
    }

    totalRuns += 1;
    if (record.exitCode === 0) {
      passedRuns += 1;
    } else {
      failedRuns += 1;
    }
    totalDurationMs += record.durationMs;
    projectSet.add(record.project);

    for (const [code, entry] of Object.entries(record.byRule)) {
      const acc = getAccumulator(code);
      acc.runs += 1;
      if (entry.errors > 0 || entry.warnings > 0) {
        acc.hits += 1;
      }
      acc.errors += entry.errors;
      acc.warnings += entry.warnings;
      acc.totalDurationMs += entry.durationMs;
    }

    for (const code of new Set(record.disabledRules)) {
      const acc = getAccumulator(code);
      acc.timesDisabled += 1;
    }
  }

  const rules: RuleStatsRollup[] = Array.from(ruleMap.entries()).map(
    ([code, acc]) => ({
      code,
      runs: acc.runs,
      hits: acc.hits,
      errors: acc.errors,
      warnings: acc.warnings,
      timesDisabled: acc.timesDisabled,
      avgDurationMs:
        acc.runs === 0 ? 0 : roundMs(acc.totalDurationMs / acc.runs),
    }),
  );

  rules.sort((a, b) => {
    if (b.hits !== a.hits) {
      return b.hits - a.hits;
    }
    if (b.errors !== a.errors) {
      return b.errors - a.errors;
    }
    if (b.timesDisabled !== a.timesDisabled) {
      return b.timesDisabled - a.timesDisabled;
    }
    if (b.avgDurationMs !== a.avgDurationMs) {
      return b.avgDurationMs - a.avgDurationMs;
    }
    return a.code.localeCompare(b.code);
  });

  const passRate =
    totalRuns === 0 ? 0 : Math.round((passedRuns / totalRuns) * 10_000) / 10_000;
  const avgDurationMs =
    totalRuns === 0 ? 0 : roundMs(totalDurationMs / totalRuns);

  return {
    totalRuns,
    passedRuns,
    failedRuns,
    passRate,
    avgDurationMs,
    projects: Array.from(projectSet).sort((a, b) => a.localeCompare(b)),
    skippedLines: options.skippedLines ?? 0,
    rules,
  };
}
