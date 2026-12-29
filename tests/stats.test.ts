import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { RedChalkError } from "../src/core/errors.ts";
import { formatStatsSummary } from "../src/core/reporters/index.ts";
import { runChecks, type RunMetrics } from "../src/core/runner.ts";
import {
  appendStatsRecord,
  buildStatsRecord,
  readStatsRecords,
  resolveConfinedPathWithinCwd,
  resolveStatsTarget,
  STATS_SCHEMA_VERSION,
  summarizeStats,
} from "../src/core/stats.ts";
import type { CheckResult, StatsRecord } from "../src/core/types.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRecord(overrides: Partial<StatsRecord> = {}): StatsRecord {
  return {
    schemaVersion: STATS_SCHEMA_VERSION,
    timestamp: "2026-12-20T12:00:00.000Z",
    project: "alpha",
    version: "0.2.0",
    tier: "static",
    changedOnly: false,
    durationMs: 100,
    exitCode: 0,
    rulesRun: 2,
    errorCount: 0,
    warningCount: 0,
    disabledRules: [],
    byRule: {
      "TS-001": { errors: 0, warnings: 0, durationMs: 40 },
      "TS-002": { errors: 0, warnings: 0, durationMs: 60 },
    },
    ...overrides,
  };
}

describe("local stats resolution and confinement", () => {
  it("stays opt-in (undefined) when no source is configured and ignores blank env", () => {
    const cwd = makeTempDir("red-chalk-stats-optin-");
    try {
      expect(resolveStatsTarget({ cwd })).toBeUndefined();
      expect(resolveStatsTarget({ cwd, envStatsFile: "   \t  " })).toBeUndefined();
      expect(resolveStatsTarget({ cwd, envStatsFile: "" })).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("enforces cli > env > config precedence", () => {
    const cwd = makeTempDir("red-chalk-stats-prec-");
    try {
      const cliTarget = resolveStatsTarget({
        cwd,
        cliStatsFile: "cli.jsonl",
        envStatsFile: "env.jsonl",
        configStatsFile: "cfg.jsonl",
      });
      expect(cliTarget).toEqual({
        path: path.resolve(cwd, "cli.jsonl"),
        source: "cli",
      });

      const envTarget = resolveStatsTarget({
        cwd,
        envStatsFile: "env.jsonl",
        configStatsFile: "cfg.jsonl",
      });
      expect(envTarget).toEqual({
        path: path.resolve(cwd, "env.jsonl"),
        source: "env",
      });

      const cfgTarget = resolveStatsTarget({
        cwd,
        envStatsFile: "   ",
        configStatsFile: ".red-chalk/stats.jsonl",
      });
      expect(cfgTarget).toEqual({
        path: path.join(realpathSync(cwd), ".red-chalk", "stats.jsonl"),
        source: "config",
      });

      expect(() => resolveStatsTarget({ cwd, cliStatsFile: "  " })).toThrowError(
        RedChalkError,
      );
      expect(() =>
        resolveStatsTarget({ cwd, configStatsFile: "  " }),
      ).toThrowError(RedChalkError);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("expands ~/ and rejects bare ~ (as directory) and null bytes for cli/env", () => {
    const cwd = makeTempDir("red-chalk-stats-tilde-");
    try {
      const home = os.homedir();
      const fromCli = resolveStatsTarget({
        cwd,
        cliStatsFile: "~/.red-chalk/test-stats.jsonl",
      });
      expect(fromCli).toEqual({
        path: path.join(home, ".red-chalk", "test-stats.jsonl"),
        source: "cli",
      });

      const fromEnv = resolveStatsTarget({
        cwd,
        envStatsFile: "~/.red-chalk/env-stats.jsonl",
      });
      expect(fromEnv).toEqual({
        path: path.join(home, ".red-chalk", "env-stats.jsonl"),
        source: "env",
      });

      expect(() => resolveStatsTarget({ cwd, cliStatsFile: "~" })).toThrowError(
        RedChalkError,
      );
      expect(() => resolveStatsTarget({ cwd, envStatsFile: "~" })).toThrowError(
        /directory/,
      );
      expect(() =>
        resolveStatsTarget({ cwd, cliStatsFile: "bad\0path.jsonl" }),
      ).toThrowError(RedChalkError);
      expect(() => resolveStatsTarget({ cwd, cliStatsFile: "." })).toThrowError(
        /directory/,
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("confines repo config.statsFile strictly within realpath(cwd)", () => {
    const cwd = makeTempDir("red-chalk-stats-confine-");
    const outside = makeTempDir("red-chalk-stats-outside-");
    try {
      const realCwd = realpathSync(cwd);
      writeFileSync(path.join(cwd, "package.json"), "{}\n");
      writeFileSync(path.join(outside, "external.jsonl"), "");

      symlinkSync(outside, path.join(cwd, "link-dir"));
      symlinkSync(
        path.join(outside, "does-not-exist"),
        path.join(cwd, "dangling-dir"),
      );
      symlinkSync(
        path.join(outside, "external.jsonl"),
        path.join(cwd, "link-file.jsonl"),
      );

      // Valid relative path (not yet existing) inside repo
      expect(resolveConfinedPathWithinCwd(".red-chalk/stats.jsonl", cwd)).toBe(
        path.join(realCwd, ".red-chalk", "stats.jsonl"),
      );

      // Disallowed shapes
      const blockedPaths = [
        "../outside.jsonl",
        "~/stats.jsonl",
        "~",
        ".",
        "./",
        "link-dir/stats.jsonl",
        "dangling-dir/stats.jsonl",
        "package.json/stats.jsonl",
        "link-file.jsonl",
        "bad\0.jsonl",
      ];
      for (const bad of blockedPaths) {
        expect(() => resolveConfinedPathWithinCwd(bad, cwd), bad).toThrowError(
          RedChalkError,
        );
      }

      // Config symlink target rejected on both write (appendStatsRecord) and read (readStatsRecords)
      const symlinkTarget = {
        path: path.join(realCwd, "link-file.jsonl"),
        source: "config" as const,
      };
      expect(() =>
        appendStatsRecord(symlinkTarget, makeRecord(), cwd),
      ).toThrowError(RedChalkError);
      expect(() => readStatsRecords(symlinkTarget, cwd)).toThrowError(
        RedChalkError,
      );

      // Even if a symlink is swapped in after resolution (no cwd passed), O_NOFOLLOW still blocks
      expect(() => appendStatsRecord(symlinkTarget, makeRecord())).toThrowError(
        RedChalkError,
      );
      expect(() => readStatsRecords(symlinkTarget)).toThrowError(RedChalkError);

      // Outside file stays untouched
      expect(readFileSync(path.join(outside, "external.jsonl"), "utf8")).toBe(
        "",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("JSONL validation, prototype-pollution safety, and aggregation", () => {
  it("skips malformed lines, ignores blank lines, and rejects invalid versions/numbers", () => {
    const cwd = makeTempDir("red-chalk-stats-jsonl-");
    try {
      const statsPath = path.join(cwd, "stats.jsonl");
      const valid = makeRecord({ project: "valid-app" });
      const lines = [
        "",
        "   ",
        JSON.stringify(valid),
        "{not json",
        JSON.stringify({ ...valid, schemaVersion: 2 }),
        JSON.stringify({ ...valid, schemaVersion: "1" }),
        '{"schemaVersion":1,"timestamp":"2026-12-20T12:00:00.000Z","project":"inf","version":"0.2.0","tier":"static","changedOnly":false,"durationMs":1e400,"exitCode":0,"rulesRun":1,"errorCount":0,"warningCount":0,"disabledRules":[],"byRule":{}}',
        JSON.stringify({ ...valid, durationMs: -5 }),
        JSON.stringify({ ...valid, errorCount: -1 }),
        JSON.stringify({ ...valid, rulesRun: 1.5 }),
        JSON.stringify({ ...valid, exitCode: 2 }),
        JSON.stringify({ ...valid, timestamp: "not-a-date" }),
        JSON.stringify({ ...valid, tier: "bogus" }),
        JSON.stringify({
          ...valid,
          byRule: { "TS-001": { errors: 0, warnings: 0, durationMs: -0.1 } },
        }),
        "",
      ];
      writeFileSync(statsPath, `${lines.join("\n")}\n`, "utf8");

      const result = readStatsRecords({ path: statsPath, source: "cli" });
      expect(result.records).toHaveLength(1);
      expect(result.records[0]?.project).toBe("valid-app");
      // 11 invalid non-blank lines
      expect(result.skippedLines).toBe(11);

      // Missing file throws RedChalkError
      expect(() =>
        readStatsRecords({
          path: path.join(cwd, "missing.jsonl"),
          source: "cli",
        }),
      ).toThrowError(RedChalkError);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("handles __proto__ and constructor rule keys without prototype pollution", () => {
    const cwd = makeTempDir("red-chalk-stats-proto-");
    try {
      const statsPath = path.join(cwd, "stats.jsonl");
      const rawLine =
        '{"schemaVersion":1,"timestamp":"2026-12-20T12:00:00.000Z","project":"sec","version":"0.2.0","tier":"static","changedOnly":false,"durationMs":10,"exitCode":1,"rulesRun":2,"errorCount":1,"warningCount":0,"disabledRules":["__proto__","constructor"],"byRule":{"__proto__":{"errors":1,"warnings":0,"durationMs":5},"constructor":{"errors":0,"warnings":1,"durationMs":5}}}';
      writeFileSync(statsPath, `${rawLine}\n`, "utf8");

      const { records, skippedLines } = readStatsRecords({
        path: statsPath,
        source: "cli",
      });
      expect(skippedLines).toBe(0);
      expect(records).toHaveLength(1);
      expect(Object.prototype.hasOwnProperty.call({}, "errors")).toBe(false);

      const summary = summarizeStats(records, { skippedLines });
      expect(summary.totalRuns).toBe(1);
      const protoEntry = summary.rules.find((r) => r.code === "__proto__");
      const ctorEntry = summary.rules.find((r) => r.code === "constructor");
      expect(protoEntry).toEqual({
        code: "__proto__",
        runs: 1,
        hits: 1,
        errors: 1,
        warnings: 0,
        timesDisabled: 1,
        avgDurationMs: 5,
      });
      expect(ctorEntry).toEqual({
        code: "constructor",
        runs: 1,
        hits: 1,
        errors: 0,
        warnings: 1,
        timesDisabled: 1,
        avgDurationMs: 5,
      });
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("aggregates passRate (0..1, 0 on empty), disabled-only rules (avgDurationMs: 0), filters, and deterministic sort", () => {
    const empty = summarizeStats([]);
    expect(empty).toEqual({
      totalRuns: 0,
      passedRuns: 0,
      failedRuns: 0,
      passRate: 0,
      avgDurationMs: 0,
      projects: [],
      skippedLines: 0,
      rules: [],
    });

    const nowMs = Date.parse("2026-12-29T12:00:00.000Z");
    const records: StatsRecord[] = [
      makeRecord({
        timestamp: "2026-12-28T12:00:00.000Z",
        project: "beta",
        durationMs: 200,
        exitCode: 0,
        disabledRules: ["UX-001"],
        byRule: {
          "TS-001": { errors: 0, warnings: 1, durationMs: 10 },
          "TS-002": { errors: 0, warnings: 0, durationMs: 50 },
        },
      }),
      makeRecord({
        timestamp: "2026-12-27T12:00:00.000Z",
        project: "alpha",
        durationMs: 100,
        exitCode: 1,
        errorCount: 2,
        disabledRules: ["UX-001", "UX-001"],
        byRule: {
          "TS-001": { errors: 2, warnings: 0, durationMs: 20 },
          "TS-002": { errors: 0, warnings: 0, durationMs: 30 },
          "ARCH-001": { errors: 0, warnings: 0, durationMs: 80 },
        },
      }),
      makeRecord({
        timestamp: "2026-12-26T12:00:00.000Z",
        project: "alpha",
        durationMs: 150,
        exitCode: 0,
        disabledRules: [],
        byRule: {
          "TS-003": { errors: 0, warnings: 1, durationMs: 15 },
          "ARCH-002": { errors: 0, warnings: 0, durationMs: 80 },
        },
      }),
      // Older than 7 days
      makeRecord({
        timestamp: "2026-12-01T12:00:00.000Z",
        project: "alpha",
        durationMs: 999,
        exitCode: 1,
        errorCount: 5,
        byRule: {
          "OLD-001": { errors: 5, warnings: 0, durationMs: 500 },
        },
      }),
    ];

    const summary = summarizeStats(records, { sinceDays: 7, nowMs });
    expect(summary.totalRuns).toBe(3);
    expect(summary.passedRuns).toBe(2);
    expect(summary.failedRuns).toBe(1);
    expect(summary.passRate).toBe(0.6667);
    expect(summary.avgDurationMs).toBe(150);
    expect(summary.projects).toEqual(["alpha", "beta"]);

    // Deterministic order:
    // TS-001 (hits=2) -> TS-003 (hits=1) -> UX-001 (hits=0, errors=0, disabled=2, avg=0)
    // -> ARCH-001 (hits=0, disabled=0, avg=80, code asc) -> ARCH-002 (avg=80) -> TS-002 (avg=40)
    expect(summary.rules.map((r) => r.code)).toEqual([
      "TS-001",
      "TS-003",
      "UX-001",
      "ARCH-001",
      "ARCH-002",
      "TS-002",
    ]);

    const uxDisabled = summary.rules.find((r) => r.code === "UX-001");
    expect(uxDisabled).toEqual({
      code: "UX-001",
      runs: 0,
      hits: 0,
      errors: 0,
      warnings: 0,
      timesDisabled: 2,
      avgDurationMs: 0,
    });
    expect(Number.isNaN(uxDisabled?.avgDurationMs)).toBe(false);

    const alphaOnly = summarizeStats(records, {
      project: "alpha",
      sinceDays: 7,
      nowMs,
    });
    expect(alphaOnly.totalRuns).toBe(2);
    expect(alphaOnly.projects).toEqual(["alpha"]);
    expect(alphaOnly.passRate).toBe(0.5);

    const agent = formatStatsSummary(summary, "agent");
    expect(agent).toContain("passRate: 66.7%");
    expect(agent).toContain("[UX-001] runs=0 hits=0 errors=0 warnings=0 disabled=2 avgMs=0");

    const human = formatStatsSummary(summary, "human");
    expect(human).toContain("red-chalk stats");
    expect(human).toContain("Pass rate: 66.7%");

    const json = JSON.parse(formatStatsSummary(summary, "json")) as {
      totalRuns: number;
      passRate: number;
    };
    expect(json.totalRuns).toBe(3);
    expect(json.passRate).toBe(0.6667);
  });

  it("scopes disabledRules to the selected tier and builds privacy-safe records", async () => {
    const cwd = makeTempDir("red-chalk-stats-runner-");
    try {
      mkdirSync(path.join(cwd, "src"), { recursive: true });
      writeFileSync(
        path.join(cwd, "src", "clean.ts"),
        "export const answer: number = 42;\n",
      );

      let staticMetrics: RunMetrics | undefined;
      const staticResult = await runChecks({
        tier: "static",
        cwd,
        changedOnly: false,
        config: {
          ...DEFAULT_CONFIG,
          rules: {
            "TS-001": "off",
            "PG-004": "off",
            "UX-001": "off",
          },
        },
        onMetrics: (metrics) => {
          staticMetrics = metrics;
        },
      });
      expect(staticMetrics).toBeDefined();
      expect(staticMetrics?.disabledRules).toEqual(["TS-001"]);
      expect("TS-001" in (staticMetrics?.byRule ?? {})).toBe(false);
      expect(Object.keys(staticMetrics?.byRule ?? {})).toHaveLength(
        staticResult.rulesRun,
      );

      let allMetrics: RunMetrics | undefined;
      await runChecks({
        tier: "all",
        cwd,
        changedOnly: false,
        config: {
          ...DEFAULT_CONFIG,
          rules: {
            "TS-001": "off",
            "PG-004": "off",
            "UX-001": "off",
          },
        },
        onMetrics: (metrics) => {
          allMetrics = metrics;
        },
      });
      // ux.baseUrl is unset, so UX-001 must not be counted in disabledRules
      expect(allMetrics?.disabledRules).toEqual(["PG-004", "TS-001"]);

      const fakeResult: CheckResult = {
        ...staticResult,
      };
      const record = buildStatsRecord({
        cwd,
        result: fakeResult,
        metrics: {
          durationMs: 12.345,
          disabledRules: ["TS-002", "TS-001", "TS-001"],
          byRule: {
            "TS-002": { errors: 0, warnings: 0, durationMs: 5.556 },
            "TS-001": { errors: 1, warnings: 0, durationMs: 2.111 },
          },
        },
        changedOnly: false,
        version: "0.2.0",
        timestamp: "2026-12-29T00:00:00.000Z",
      });
      expect(record.project).toBe(path.basename(realpathSync(cwd)));
      expect(record.project.includes(path.sep)).toBe(false);
      expect(record.durationMs).toBe(12.35);
      expect(record.disabledRules).toEqual(["TS-001", "TS-002"]);
      expect(Object.keys(record.byRule)).toEqual(["TS-001", "TS-002"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
