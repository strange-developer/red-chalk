import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstCache } from "../src/core/ast.ts";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { runChecks, type RunMetrics } from "../src/core/runner.ts";
import {
  extractCodeSuppressions,
  extractSqlSuppressions,
  parseSuppressionDirective,
  SuppressionCache,
} from "../src/core/suppression.ts";
import type { ResolvedRedChalkConfig } from "../src/core/types.ts";

const tempDirs: string[] = [];

function createTempRepo(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-suppress-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

function configWithRules(
  overrides: Partial<ResolvedRedChalkConfig> = {},
): ResolvedRedChalkConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("parseSuppressionDirective", () => {
  it("accepts valid explicit rule codes with non-trivial reasons and normalizes code uppercase", () => {
    expect(
      parseSuppressionDirective(
        " red-chalk-ignore TS-001: third-party SDK lacks typings",
        4,
      ),
    ).toEqual({
      code: "TS-001",
      reason: "third-party SDK lacks typings",
      line: 4,
    });

    expect(
      parseSuppressionDirective(
        " * red-chalk-ignore perf-003: interval managed by host container ",
        9,
      ),
    ).toEqual({
      code: "PERF-003",
      reason: "interval managed by host container",
      line: 9,
    });

    // Boundary: exactly 10 chars with exactly 3 alphanumeric characters
    expect(
      parseSuppressionDirective("red-chalk-ignore PG-001: a1b-------", 2),
    ).toEqual({
      code: "PG-001",
      reason: "a1b-------",
      line: 2,
    });
  });

  it("rejects short reasons, low-alphanumeric reasons, wildcards, missing codes, and missing colons", () => {
    expect(parseSuppressionDirective("red-chalk-ignore TS-001: ok", 1)).toBeNull();
    expect(
      parseSuppressionDirective("red-chalk-ignore TS-001: too short", 1),
    ).toBeNull(); // 9 chars
    expect(
      parseSuppressionDirective("red-chalk-ignore TS-001: ----------", 1),
    ).toBeNull(); // 10 chars, 0 alnum
    expect(
      parseSuppressionDirective("red-chalk-ignore TS-001: a1--------", 1),
    ).toBeNull(); // 10 chars, 2 alnum
    expect(
      parseSuppressionDirective("red-chalk-ignore *: wildcard is forbidden here", 1),
    ).toBeNull();
    expect(
      parseSuppressionDirective("red-chalk-ignore TS-*: glob wildcard forbidden", 1),
    ).toBeNull();
    expect(
      parseSuppressionDirective("red-chalk-ignore: missing rule code altogether", 1),
    ).toBeNull();
    expect(
      parseSuppressionDirective("red-chalk-ignore TS-001 missing colon separator", 1),
    ).toBeNull();
    expect(
      parseSuppressionDirective("Note: red-chalk-ignore TS-001: prose mention only", 1),
    ).toBeNull();
  });
});

describe("extractCodeSuppressions", () => {
  it("supports same-line trailing, preceding line, block comments, and stacked comment-only lines", () => {
    const source = [
      "const a = x as any; // red-chalk-ignore TS-001: legacy bridge return value",
      "const b = y as any;",
      "// red-chalk-ignore TS-001: justified preceding line comment",
      "const c = z as any;",
      "/* red-chalk-ignore TS-001: justified block comment on preceding line */",
      "const d = w as any;",
      "// red-chalk-ignore TS-001: first stacked rule suppression",
      "// red-chalk-ignore PERF-003: second stacked rule suppression",
      "setInterval(() => (q as any)(), 1000);",
      "/*",
      " * red-chalk-ignore TS-001: multiline block comment justification",
      " */",
      "const e = r as any;",
    ].join("\n");

    const table = extractCodeSuppressions(source, "src/sample.ts");

    // Line 1 suppressed by trailing inline comment; line 2 NOT affected by line 1
    expect(table.isSuppressed("TS-001", 1)).toBe(true);
    expect(table.isSuppressed("TS-001", 2)).toBe(false);

    // Line 4 suppressed by line 3
    expect(table.isSuppressed("TS-001", 4)).toBe(true);
    // Wrong code not suppressed
    expect(table.isSuppressed("PERF-003", 4)).toBe(false);

    // Line 6 suppressed by block comment on line 5
    expect(table.isSuppressed("TS-001", 6)).toBe(true);

    // Line 9 suppressed for BOTH stacked rules (lines 7 and 8)
    expect(table.isSuppressed("TS-001", 9)).toBe(true);
    expect(table.isSuppressed("PERF-003", 9)).toBe(true);
    expect(table.isSuppressed("REL-001", 9)).toBe(false);

    // Line 13 suppressed by multiline block comment lines 10-12
    expect(table.isSuppressed("TS-001", 13)).toBe(true);
  });

  it("does not allow suppression across blank lines or inside string literals", () => {
    const source = [
      "// red-chalk-ignore TS-001: separated by a blank line below",
      "",
      "const a = x as any;",
      'const str = "// red-chalk-ignore TS-001: fake suppression in string";',
      "const b = y as any;",
    ].join("\n");

    const table = extractCodeSuppressions(source, "src/sample.ts");
    expect(table.isSuppressed("TS-001", 3)).toBe(false);
    expect(table.isSuppressed("TS-001", 4)).toBe(false);
    expect(table.isSuppressed("TS-001", 5)).toBe(false);
  });

  it("falls back safely when a TS/JS file has syntax errors", () => {
    const broken = [
      "// red-chalk-ignore TS-001: syntax broken file fallback check",
      "const a = (((;",
    ].join("\n");

    const table = extractCodeSuppressions(broken, "src/broken.ts");
    expect(table.isSuppressed("TS-001", 2)).toBe(true);
  });
});

describe("extractSqlSuppressions", () => {
  it("supports -- and /* */ SQL comments while ignoring strings and blank-line gaps", () => {
    const sql = [
      "-- red-chalk-ignore PG-001: intentional table cleanup during maintenance",
      "DROP TABLE legacy_tmp;",
      "/* red-chalk-ignore PG-001: block comment suppression in SQL */",
      "TRUNCATE TABLE scratch_events;",
      "DROP TABLE unsuppressed_a; -- red-chalk-ignore PG-001: same-line trailing SQL reason",
      "DROP TABLE unsuppressed_b;",
      "SELECT '-- red-chalk-ignore PG-001: inside sql string literal';",
      "DROP TABLE unsuppressed_c;",
      "-- red-chalk-ignore PG-001: separated by blank line below",
      "",
      "DROP TABLE unsuppressed_d;",
    ].join("\n");

    const table = extractSqlSuppressions(sql);
    expect(table.isSuppressed("PG-001", 2)).toBe(true);
    expect(table.isSuppressed("PG-001", 4)).toBe(true);
    expect(table.isSuppressed("PG-001", 5)).toBe(true);
    expect(table.isSuppressed("PG-001", 6)).toBe(false);
    expect(table.isSuppressed("PG-001", 8)).toBe(false);
    expect(table.isSuppressed("PG-001", 11)).toBe(false);
  });
});

describe("SuppressionCache", () => {
  it("caches suppression tables per file and handles missing or unsupported files safely", () => {
    const cwd = createTempRepo({
      "src/app.ts": [
        "// red-chalk-ignore TS-001: cached table verification reason",
        "export const x = 1 as any;",
      ].join("\n"),
      "README.md": "# hello\n",
    });

    const cache = new SuppressionCache(cwd, new AstCache());
    const first = cache.getTable("src/app.ts");
    const second = cache.getTable("./src/app.ts");
    expect(first).toBe(second);
    expect(first.isSuppressed("TS-001", 2)).toBe(true);

    // Unsupported extension & non-existent file return empty without throwing
    expect(cache.getTable("README.md").isSuppressed("TS-001", 1)).toBe(false);
    expect(cache.getTable("src/does-not-exist.ts").isSuppressed("TS-001", 1)).toBe(
      false,
    );
  });
});

describe("runChecks suppression & severity integration", () => {
  it("filters suppressed TS/JS and SQL violations before stats and exitCode calculation", async () => {
    const cwd = createTempRepo({
      "src/suppressed.tsx": [
        'import { useEffect } from "react";',
        "export function Widget(input: unknown) {",
        "  // red-chalk-ignore TS-001: third-party bridge lacks type definitions",
        "  // red-chalk-ignore PERF-003: managed by host runtime scheduler",
        "  useEffect(() => {",
        "    // red-chalk-ignore TS-001: legacy bridge callback typing",
        "    // red-chalk-ignore PERF-003: host frame cleans up interval externally",
        "    setInterval(() => (input as any).tick(), 1000);",
        "  }, [input]);",
        "  return null;",
        "}",
      ].join("\n"),
      "migrations/001_cleanup.sql": [
        "-- red-chalk-ignore PG-001: verified empty staging table removal",
        "DROP TABLE legacy_stage;",
      ].join("\n"),
    });

    let metrics: RunMetrics | undefined;
    const result = await runChecks({
      tier: "static",
      cwd,
      changedOnly: false,
      config: configWithRules(),
      onMetrics(m) {
        metrics = m;
      },
    });

    expect(result.violations).toEqual([]);
    expect(result.errorCount).toBe(0);
    expect(result.warningCount).toBe(0);
    expect(result.exitCode).toBe(0);
    expect(metrics?.byRule["TS-001"]?.errors).toBe(0);
    expect(metrics?.byRule["PERF-003"]?.warnings).toBe(0);
    expect(metrics?.byRule["PG-001"]?.errors).toBe(0);
  });

  it("does NOT suppress violations when reason is trivial, wildcarded, or for a different code", async () => {
    const cwd = createTempRepo({
      "src/bad.ts": [
        "// red-chalk-ignore TS-001: ok",
        "export const a = 1 as any;",
        "// red-chalk-ignore TS-001: ----------",
        "export const b = 2 as any;",
        "// red-chalk-ignore *: wildcard should never suppress",
        "export const c = 3 as any;",
        "// red-chalk-ignore PERF-003: wrong rule code for this line",
        "export const d = 4 as any;",
      ].join("\n"),
    });

    let metrics: RunMetrics | undefined;
    const result = await runChecks({
      tier: "static",
      cwd,
      changedOnly: false,
      config: configWithRules(),
      onMetrics(m) {
        metrics = m;
      },
    });

    const tsViolations = result.violations.filter((v) => v.code === "TS-001");
    expect(tsViolations.map((v) => v.line)).toEqual([2, 4, 6, 8]);
    expect(result.errorCount).toBe(4);
    expect(result.exitCode).toBe(1);
    expect(metrics?.byRule["TS-001"]?.errors).toBe(4);
  });

  it("preserves intentional sub-check warn severity when rule is error, and downgrades errors when rule is warn", async () => {
    const cwd = createTempRepo({
      "local-rules/mixed-severity.mjs": [
        "export default {",
        '  code: "LOCAL-001",',
        '  tier: "static",',
        '  defaultSeverity: "error",',
        '  title: "Mixed severity test rule",',
        '  description: "Emits one error and one sub-check warning",',
        '  remediation: "Fix both",',
        "  configKeys: [],",
        '  examples: { bad: "bad", good: "good" },',
        '  docsUrl: "docs/rules.md#local-001",',
        "  run(context) {",
        "    return [",
        "      {",
        '        code: "LOCAL-001",',
        "        severity: context.severity,",
        '        file: "src/app.ts",',
        "        line: 1,",
        '        message: "hard error finding",',
        '        fix: "fix error",',
        '        docsUrl: "docs/rules.md#local-001",',
        "      },",
        "      {",
        '        code: "LOCAL-001",',
        '        severity: "warn",',
        '        file: "src/app.ts",',
        "        line: 2,",
        '        message: "sub-check warn finding",',
        '        fix: "fix warn",',
        '        docsUrl: "docs/rules.md#local-001",',
        "      },",
        "    ];",
        "  },",
        "};",
      ].join("\n"),
      "src/app.ts": "export const x = 1;\nexport const y = 2;\n",
    });

    // When LOCAL-001 is configured as "error", sub-check "warn" stays "warn"
    let errorMetrics: RunMetrics | undefined;
    const errorRun = await runChecks({
      tier: "static",
      cwd,
      changedOnly: false,
      config: configWithRules({ localRulesDir: "local-rules" }),
      onMetrics(m) {
        errorMetrics = m;
      },
    });

    const localFindings = errorRun.violations.filter((v) => v.code === "LOCAL-001");
    expect(localFindings.map((v) => ({ line: v.line, severity: v.severity }))).toEqual([
      { line: 1, severity: "error" },
      { line: 2, severity: "warn" },
    ]);
    expect(errorRun.errorCount).toBe(1);
    expect(errorRun.warningCount).toBe(1);
    expect(errorRun.exitCode).toBe(1);
    expect(errorMetrics?.byRule["LOCAL-001"]?.errors).toBe(1);
    expect(errorMetrics?.byRule["LOCAL-001"]?.warnings).toBe(1);

    // When LOCAL-001 is overridden to "warn", BOTH findings become "warn"
    let warnMetrics: RunMetrics | undefined;
    const warnRun = await runChecks({
      tier: "static",
      cwd,
      changedOnly: false,
      config: configWithRules({
        localRulesDir: "local-rules",
        rules: { "LOCAL-001": "warn" },
      }),
      onMetrics(m) {
        warnMetrics = m;
      },
    });

    const warnFindings = warnRun.violations.filter((v) => v.code === "LOCAL-001");
    expect(warnFindings.map((v) => ({ line: v.line, severity: v.severity }))).toEqual([
      { line: 1, severity: "warn" },
      { line: 2, severity: "warn" },
    ]);
    expect(warnRun.errorCount).toBe(0);
    expect(warnRun.warningCount).toBe(2);
    expect(warnRun.exitCode).toBe(0);
    expect(warnMetrics?.byRule["LOCAL-001"]?.errors).toBe(0);
    expect(warnMetrics?.byRule["LOCAL-001"]?.warnings).toBe(2);
  });
});
