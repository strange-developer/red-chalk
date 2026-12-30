import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateRulesMarkdown } from "../scripts/generate-docs.ts";
import { DEFAULT_CONFIG, DEFAULT_IGNORE, loadConfig } from "../src/core/config-loader.ts";
import { discoverSqlMigrations, resolveTargetFiles } from "../src/core/files.ts";
import { RedChalkError } from "../src/core/errors.ts";
import { ensurePlaywrightAvailable } from "../src/core/runner.ts";
import { RULE_REGISTRY } from "../src/rules/registry.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const DOCS_PATH = path.join(REPO_ROOT, "docs", "rules.md");
const DOCS_SCRIPT = path.join(REPO_ROOT, "scripts", "generate-docs.ts");
const BAD_FIXTURE_DIR = path.join(TEST_DIR, "fixtures", "ts-001", "bad");
const GOOD_FIXTURE_DIR = path.join(TEST_DIR, "fixtures", "ts-001", "good");

const ANSI_PATTERN = /\u001b\[[0-9;]*m/;

function runCli(
  args: readonly string[],
  cwd: string,
  envOverrides?: Readonly<Record<string, string | undefined>>,
) {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env["RED_CHALK_STATS_FILE"];
  if (envOverrides !== undefined) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
    env,
  });
}

describe("red-chalk CLI and docs sync", () => {
  it("exits 0 on clean code with zero-ANSI agent output", () => {
    const res = runCli(["check"], GOOD_FIXTURE_DIR);
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(
      "[PASS] red-chalk (tier: static) — 0 errors",
    );
    expect(ANSI_PATTERN.test(res.stdout)).toBe(false);
  });

  it("exits 1 on violations with exact agent format and zero ANSI", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-agent-"));
    try {
      mkdirSync(path.join(tempDir, "src"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "src", "example.ts"),
        "export const x = (1 as any);\n",
      );

      const res = runCli(["check"], tempDir);
      expect(res.status).toBe(1);
      expect(ANSI_PATTERN.test(res.stdout)).toBe(false);
      expect(res.stdout.trim()).toBe(
        [
          "[FAIL] red-chalk (tier: static) — 1 error",
          "1. [TS-001] src/example.ts:1",
          "   Disallowed type escape hatch `as any`.",
          "   Fix: Replace `as any` with `unknown` and narrow with a type guard.",
          "   Docs: docs/rules.md#ts-001",
        ].join("\n"),
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports human and json check formats", () => {
    const human = runCli(["check", "--format", "human"], BAD_FIXTURE_DIR);
    expect(human.status).toBe(1);
    expect(human.stdout).toContain("red-chalk check [FAIL]");
    expect(human.stdout).toContain("TS-001");

    const json = runCli(["check", "--format", "json"], BAD_FIXTURE_DIR);
    expect(json.status).toBe(1);
    const parsed = JSON.parse(json.stdout) as {
      exitCode: number;
      errorCount: number;
      violations: Array<{ code: string; docsUrl: string }>;
    };
    expect(parsed.exitCode).toBe(1);
    expect(parsed.errorCount).toBe(8);
    expect(parsed.violations[0]?.code).toBe("TS-001");
    expect(parsed.violations[0]?.docsUrl).toBe("docs/rules.md#ts-001");
  });

  it("lists registered rules across agent, human, and json formats", () => {
    const agent = runCli(["rules"], REPO_ROOT);
    expect(agent.status).toBe(0);
    expect(ANSI_PATTERN.test(agent.stdout)).toBe(false);
    expect(agent.stdout).toContain("[TS-001]");
    expect(agent.stdout).toContain("tier: static");

    const human = runCli(["rules", "--format", "human"], REPO_ROOT);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain(`Registered rules (${RULE_REGISTRY.length}):`);
    expect(human.stdout).toContain("TS-001");
    expect(human.stdout).toContain("PG-006");

    const json = runCli(["rules", "--format", "json"], REPO_ROOT);
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout) as {
      rules: Array<{ code: string; tier: string; docsUrl: string }>;
    };
    expect(parsed.rules).toHaveLength(52);
    expect(parsed.rules.filter((r) => r.tier === "static")).toHaveLength(32);
    expect(parsed.rules.filter((r) => r.tier === "arch")).toHaveLength(13);
    expect(parsed.rules.filter((r) => r.tier === "ux")).toHaveLength(7);

    const ts001 = parsed.rules.find((r) => r.code === "TS-001");
    expect(ts001?.tier).toBe("static");
    expect(ts001?.docsUrl).toBe("docs/rules.md#ts-001");
  });

  it("exits 2 on invalid tier, invalid format, missing/invalid config, and ux without playwright", () => {
    const badTier = runCli(["check", "--tier", "bogus"], GOOD_FIXTURE_DIR);
    expect(badTier.status).toBe(2);
    expect(badTier.stderr).toContain("Invalid --tier value");

    const badFormat = runCli(["check", "--format", "xml"], GOOD_FIXTURE_DIR);
    expect(badFormat.status).toBe(2);
    expect(badFormat.stderr).toContain("Invalid --format value");

    const missingConfig = runCli(
      ["check", "--config", "does-not-exist.ts"],
      GOOD_FIXTURE_DIR,
    );
    expect(missingConfig.status).toBe(2);
    expect(missingConfig.stderr).toContain("Config file not found");

    const emptyConfig = runCli(["check", "--config", ""], GOOD_FIXTURE_DIR);
    expect(emptyConfig.status).toBe(2);
    expect(emptyConfig.stderr).toContain("non-empty file path");

    const dirConfig = runCli(["check", "--config", "."], GOOD_FIXTURE_DIR);
    expect(dirConfig.status).toBe(2);
    expect(dirConfig.stderr).toContain("not a file");

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-ux-"));
    try {
      const uxWithoutPlaywright = runCli(["check", "--tier", "ux"], tempDir);
      expect(uxWithoutPlaywright.status).toBe(2);
      expect(uxWithoutPlaywright.stderr).toContain("pnpm add -D playwright");

      writeFileSync(
        path.join(tempDir, "no-default.config.ts"),
        "export const config = {};\n",
      );
      const missingDefault = runCli(
        ["check", "--config", "no-default.config.ts"],
        tempDir,
      );
      expect(missingDefault.status).toBe(2);
      expect(missingDefault.stderr).toContain("default export");

      writeFileSync(
        path.join(tempDir, "bad-key.config.ts"),
        "export default { rule: {} };\n",
      );
      const unknownKey = runCli(
        ["check", "--config", "bad-key.config.ts"],
        tempDir,
      );
      expect(unknownKey.status).toBe(2);
      expect(unknownKey.stderr).toContain('Unknown key "rule"');

      writeFileSync(
        path.join(tempDir, "bad-traversal.config.ts"),
        'export default { localRulesDir: ".." };\n',
      );
      const traversal = runCli(
        ["check", "--config", "bad-traversal.config.ts"],
        tempDir,
      );
      expect(traversal.status).toBe(2);
      expect(traversal.stderr).toContain("reside within the repository root");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails gracefully with an install hint when playwright resolver throws", () => {
    expect(() =>
      ensurePlaywrightAvailable(REPO_ROOT, () => {
        throw new Error("Cannot find module 'playwright'");
      }),
    ).toThrowError(RedChalkError);

    expect(() =>
      ensurePlaywrightAvailable(REPO_ROOT, () => {
        throw new Error("Cannot find module 'playwright'");
      }),
    ).toThrow(/pnpm add -D playwright/);
  });

  it("loads red-chalk.config.ts via jiti, normalizes severity, and skips tests/d.ts in localRulesDir", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-config-"));
    try {
      mkdirSync(path.join(tempDir, ".red-chalk", "rules"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "sample.ts"),
        "export const v = (1 as any);\n",
      );
      writeFileSync(
        path.join(tempDir, ".red-chalk", "rules", "local-001.d.ts"),
        "export declare const ignored: string;\n",
      );
      writeFileSync(
        path.join(tempDir, ".red-chalk", "rules", "local-001.test.ts"),
        "export const ignoredTest = true;\n",
      );
      writeFileSync(
        path.join(tempDir, ".red-chalk", "rules", "local-001.ts"),
        [
          "export default {",
          '  code: "LOCAL-001",',
          '  tier: "arch",',
          '  defaultSeverity: "warn",',
          '  title: "Sample local rule",',
          '  description: "Verifies localRulesDir loading.",',
          '  remediation: "No action required.",',
          '  configKeys: ["localRulesDir"],',
          '  examples: { bad: "", good: "" },',
          '  docsUrl: "docs/rules.md#local-001",',
          "  run() { return []; },",
          "};",
        ].join("\n"),
      );
      writeFileSync(
        path.join(tempDir, "red-chalk.config.ts"),
        [
          "export default {",
          '  rules: { "TS-001": "warn" },',
          '  localRulesDir: ".red-chalk/rules",',
          "};",
        ].join("\n"),
      );

      const check = runCli(["check"], tempDir);
      expect(check.status).toBe(0);
      expect(check.stdout).toContain("[PASS]");
      expect(check.stdout).toContain("1 warning");
      expect(check.stdout).toContain("[TS-001]");

      const rules = runCli(["rules", "--format", "json"], tempDir);
      expect(rules.status).toBe(0);
      const parsed = JSON.parse(rules.stdout) as {
        rules: Array<{ code: string }>;
      };
      const codes = parsed.rules.map((r) => r.code);
      expect(codes).toHaveLength(RULE_REGISTRY.length + 1);
      expect(codes[0]).toBe("LOCAL-001");
      expect(codes).toContain("TS-001");
      expect(codes).toEqual([...codes].sort((a, b) => a.localeCompare(b)));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("skips ux rules cleanly on --tier all when ux.baseUrl is unset and reports exact rulesRun", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-tier-all-"));
    try {
      mkdirSync(path.join(tempDir, "src"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "src", "clean.ts"),
        "export const answer: number = 42;\n",
      );

      const res = runCli(["check", "--tier", "all", "--format", "json"], tempDir);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        tier: string;
        rulesRun: number;
        errorCount: number;
        warningCount: number;
        exitCode: number;
      };
      expect(parsed.tier).toBe("all");
      expect(parsed.rulesRun).toBe(
        RULE_REGISTRY.filter((r) => r.tier !== "ux").length,
      );
      expect(parsed.errorCount).toBe(0);
      expect(parsed.warningCount).toBe(0);
      expect(parsed.exitCode).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails --tier all with exit 2 and install hint when ux.baseUrl is set and playwright is absent", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-all-ux-"));
    try {
      writeFileSync(
        path.join(tempDir, "red-chalk.config.ts"),
        'export default { ux: { baseUrl: "http://127.0.0.1:4173" } };\n',
      );
      const res = runCli(["check", "--tier", "all"], tempDir);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("pnpm add -D playwright");

      const uxOnly = runCli(["check", "--tier", "ux"], tempDir);
      expect(uxOnly.status).toBe(2);
      expect(uxOnly.stderr).toContain("pnpm add -D playwright");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("loads new optional config blocks and strictly rejects unknown keys", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-new-cfg-"));
    try {
      mkdirSync(path.join(tempDir, "src"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "src", "ok.ts"),
        "export const ok: boolean = true;\n",
      );
      writeFileSync(
        path.join(tempDir, "red-chalk.config.ts"),
        [
          "export default {",
          "  database: {",
          '    dialect: "postgres",',
          '    tenantColumns: ["tenant_id", "account_id"],',
          '    rlsExemptTables: ["public.migrations"],',
          '    financialColumnPattern: "(^|_)(amount|price)(_|$)",',
          '    financialColumnIgnore: ["entry_price", "trades.close_price"],',
          '    rlsForcePolicy: "no-force",',
          "  },",
          "  queues: {",
          '    provider: "bullmq",',
          '    dir: "src/queues",',
          "    requireBackoff: true,",
          "  },",
          "  nestjs: {",
          "    enabled: false,",
          '    mainFile: "src/main.ts",',
          "    requireGlobalAuthGuard: false,",
          '    customValidationDecorators: ["ContractRoute"],',
          '    customValidationProviders: ["ContractRouteInterceptor"],',
          '    customValidationFunctions: ["parseS2sSubjectBody"],',
          '    customAuthGuards: ["SessionGuard", "S2sGuard"],',
          '    publicDecorators: ["Public"],',
          '    publicControllers: ["HealthController"],',
          '    globalAllowedPaths: ["core", "db"],',
          "    maxControllerLines: 250,",
          "  },",
          "  pwa: {",
          "    enabled: false,",
          '    manifestPath: "public/manifest.webmanifest",',
          '    swPath: "public/sw.js",',
          '    htmlFiles: ["index.html"],',
          '    publicDir: "public",',
          '    apiPathPrefix: "/v1/",',
          "  },",
          "  security: {",
          "    requireCsp: true,",
          "    allowUnsafeInlineScript: false,",
          "    requireHsts: true,",
          '    timingSafeHelper: "safeCompare",',
          '    forbiddenStorageKeyPattern: "^(?:pii_|ssn)",',
          "    requireStrictZodRequests: true,",
          '    secretCanaryPaths: ["tests/canaries"],',
          "  },",
          "  finops: {",
          '    llmClients: ["openai", "@anthropic-ai/sdk"],',
          "  },",
          "  ux: {",
          "    headless: true,",
          "    navigationTimeoutMs: 10000,",
          "    maxCls: 0.05,",
          "    minTouchTargetPx: 44,",
          "    allowedErrorStatuses: [401, 404],",
          '    apiPathPrefix: "/v1/",',
          "  },",
          "};",
        ].join("\n"),
      );

      const loaded = await loadConfig({ cwd: tempDir });
      expect(loaded.database.tenantColumns).toEqual(["tenant_id", "account_id"]);
      expect(loaded.database.rlsExemptTables).toEqual(["public.migrations"]);
      expect(loaded.database.financialColumnPattern).toBe(
        "(^|_)(amount|price)(_|$)",
      );
      expect(loaded.database.financialColumnIgnore).toEqual([
        "entry_price",
        "trades.close_price",
      ]);
      expect(loaded.database.rlsForcePolicy).toBe("no-force");
      expect(loaded.queues.requireBackoff).toBe(true);
      expect(loaded.nestjs.mainFile).toBe("src/main.ts");
      expect(loaded.nestjs.requireGlobalAuthGuard).toBe(false);
      expect(loaded.nestjs.customValidationDecorators).toEqual(["ContractRoute"]);
      expect(loaded.nestjs.customValidationProviders).toEqual([
        "ContractRouteInterceptor",
      ]);
      expect(loaded.nestjs.customValidationFunctions).toEqual([
        "parseS2sSubjectBody",
      ]);
      expect(loaded.nestjs.customAuthGuards).toEqual(["SessionGuard", "S2sGuard"]);
      expect(loaded.nestjs.publicDecorators).toEqual(["Public"]);
      expect(loaded.nestjs.publicControllers).toEqual(["HealthController"]);
      expect(loaded.nestjs.globalAllowedPaths).toEqual(["core", "db"]);
      expect(loaded.nestjs.maxControllerLines).toBe(250);
      expect(loaded.pwa).toEqual({
        enabled: false,
        manifestPath: "public/manifest.webmanifest",
        swPath: "public/sw.js",
        htmlFiles: ["index.html"],
        publicDir: "public",
        apiPathPrefix: "/v1/",
      });
      expect(loaded.security).toEqual({
        requireCsp: true,
        allowUnsafeInlineScript: false,
        requireHsts: true,
        timingSafeHelper: "safeCompare",
        forbiddenStorageKeyPattern: "^(?:pii_|ssn)",
        requireStrictZodRequests: true,
        secretCanaryPaths: ["tests/canaries"],
      });
      expect(loaded.finops).toEqual({
        llmClients: ["openai", "@anthropic-ai/sdk"],
      });
      expect(loaded.ux.navigationTimeoutMs).toBe(10000);
      expect(loaded.ux.maxCls).toBe(0.05);
      expect(loaded.ux.minTouchTargetPx).toBe(44);
      expect(loaded.ux.allowedErrorStatuses).toEqual([401, 404]);
      expect(loaded.ux.apiPathPrefix).toBe("/v1/");

      const cliCheck = runCli(["check", "--tier", "static"], tempDir);
      expect(cliCheck.status).toBe(0);

      const invalidCases = [
        {
          file: "bad-pwa.config.ts",
          source: "export default { pwa: { unknownPwaKey: true } };\n",
          expectedError: 'Unknown key "unknownPwaKey" in pwa',
        },
        {
          file: "bad-security.config.ts",
          source: "export default { security: { cspMode: 'strict' } };\n",
          expectedError: 'Unknown key "cspMode" in security',
        },
        {
          file: "bad-finops.config.ts",
          source: "export default { finops: { maxBudget: 100 } };\n",
          expectedError: 'Unknown key "maxBudget" in finops',
        },
        {
          file: "bad-db.config.ts",
          source: 'export default { database: { tenantColumn: "org_id" } };\n',
          expectedError: 'Unknown key "tenantColumn" in database',
        },
        {
          file: "bad-rls-policy.config.ts",
          source: 'export default { database: { rlsForcePolicy: "always" } };\n',
          expectedError: "Invalid value for database.rlsForcePolicy",
        },
        {
          file: "bad-regex.config.ts",
          source:
            'export default { database: { financialColumnPattern: "[unclosed" } };\n',
          expectedError: "invalid regular expression",
        },
        {
          file: "bad-redos.config.ts",
          source:
            'export default { database: { financialColumnPattern: "(a+)+$" } };\n',
          expectedError: "nested quantifiers",
        },
        {
          file: "bad-storage-redos.config.ts",
          source:
            'export default { security: { forbiddenStorageKeyPattern: "(a+)+$" } };\n',
          expectedError: "nested quantifiers",
        },
      ];

      for (const testCase of invalidCases) {
        writeFileSync(path.join(tempDir, testCase.file), testCase.source);
        const res = runCli(["check", "--config", testCase.file], tempDir);
        expect(res.status).toBe(2);
        expect(res.stderr).toContain(testCase.expectedError);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps docs/rules.md in sync with RULE_REGISTRY", () => {
    const expected = generateRulesMarkdown(RULE_REGISTRY);
    const actual = readFileSync(DOCS_PATH, "utf8");
    expect(actual).toBe(expected);
    expect(actual).toContain('<a id="ts-001"></a>');
    expect(actual).toContain("| [TS-001](#ts-001) | `static` | `error` |");
    expect(actual).toContain("```sql");
    expect(actual).toContain("```json");
    expect(RULE_REGISTRY).toHaveLength(52);
    for (const rule of RULE_REGISTRY) {
      expect(actual).toContain(`<a id="${rule.code.toLowerCase()}"></a>`);
    }

    const check = spawnSync(process.execPath, [DOCS_SCRIPT, "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(check.status).toBe(0);
  });

  it("ignores .next/ by default and blocks escaping --changed / migrationsDir symlinks", () => {
    expect(DEFAULT_IGNORE).toContain(".next");
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-outside-"));
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-sec-"));
    try {
      mkdirSync(path.join(outsideDir, "migrations"), { recursive: true });
      writeFileSync(path.join(outsideDir, "secret.ts"), "export const s = (1 as any);\n");
      writeFileSync(
        path.join(outsideDir, "migrations", "001_bad.sql"),
        "DROP TABLE secret;\n",
      );

      mkdirSync(path.join(tempDir, ".next", "types"), { recursive: true });
      writeFileSync(
        path.join(tempDir, ".next", "types", "gen.ts"),
        "export const generated = (1 as any);\n",
      );
      mkdirSync(path.join(tempDir, "src"), { recursive: true });
      writeFileSync(path.join(tempDir, "src", "ok.ts"), "export const ok: number = 1;\n");
      symlinkSync(
        path.join(outsideDir, "secret.ts"),
        path.join(tempDir, "src", "escape.ts"),
      );
      symlinkSync(
        path.join(outsideDir, "migrations"),
        path.join(tempDir, "migrations-escape"),
      );

      const cliCheck = runCli(["check"], tempDir);
      expect(cliCheck.status).toBe(0);
      expect(cliCheck.stdout).toContain("[PASS]");

      const changedFiles = resolveTargetFiles(
        {
          cwd: tempDir,
          config: DEFAULT_CONFIG,
          changedOnly: true,
          changedFiles: ["src/ok.ts", "src/escape.ts", `../${path.basename(outsideDir)}/secret.ts`],
          severity: "error",
        },
      );
      expect(changedFiles).toEqual(["src/ok.ts"]);

      const migrationGroups = discoverSqlMigrations({
        cwd: tempDir,
        config: {
          ...DEFAULT_CONFIG,
          database: {
            ...DEFAULT_CONFIG.database,
            migrationsDir: "migrations-escape",
          },
        },
        changedOnly: false,
        severity: "error",
      });
      expect(migrationGroups).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("appends schemaVersion 1 JSONL via --stats-file and RED_CHALK_STATS_FILE without altering stdout or exit code", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-stats-cli-"));
    try {
      mkdirSync(path.join(tempDir, "src"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "src", "clean.ts"),
        "export const ok: number = 1;\n",
      );

      const cliStatsPath = path.join(tempDir, "logs", "cli.jsonl");
      const envStatsPath = path.join(tempDir, "logs", "env.jsonl");

      const passBaseline = runCli(["check", "--format", "json"], tempDir);
      expect(passBaseline.status).toBe(0);

      const passWithCli = runCli(
        ["check", "--format", "json", "--stats-file", cliStatsPath],
        tempDir,
      );
      expect(passWithCli.status).toBe(0);
      expect(passWithCli.stdout).toBe(passBaseline.stdout);
      expect(passWithCli.stderr).toBe("");

      const cliLines = readFileSync(cliStatsPath, "utf8").trim().split("\n");
      expect(cliLines).toHaveLength(1);
      const cliRecord = JSON.parse(cliLines[0] ?? "{}") as {
        schemaVersion: number;
        exitCode: number;
        tier: string;
        project: string;
      };
      expect(cliRecord.schemaVersion).toBe(1);
      expect(cliRecord.exitCode).toBe(0);
      expect(cliRecord.tier).toBe("static");
      expect(cliRecord.project).toBe(path.basename(realpathSync(tempDir)));

      const failBaseline = runCli(["check", "--format", "json"], BAD_FIXTURE_DIR);
      expect(failBaseline.status).toBe(1);

      const failWithEnv = runCli(["check", "--format", "json"], BAD_FIXTURE_DIR, {
        RED_CHALK_STATS_FILE: envStatsPath,
      });
      expect(failWithEnv.status).toBe(1);
      expect(failWithEnv.stdout).toBe(failBaseline.stdout);
      expect(failWithEnv.stderr).toBe("");

      const envLines = readFileSync(envStatsPath, "utf8").trim().split("\n");
      expect(envLines).toHaveLength(1);
      const envRecord = JSON.parse(envLines[0] ?? "{}") as {
        schemaVersion: number;
        exitCode: number;
        errorCount: number;
      };
      expect(envRecord.schemaVersion).toBe(1);
      expect(envRecord.exitCode).toBe(1);
      expect(envRecord.errorCount).toBe(8);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects --no-stats-file, bare --stats-file, and escaping config.statsFile with exit 2 before checks run", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-stats-err-"));
    try {
      const envStatsPath = path.join(tempDir, "should-not-exist.jsonl");

      const noStatsFlag = runCli(["check", "--no-stats-file"], tempDir, {
        RED_CHALK_STATS_FILE: envStatsPath,
      });
      expect(noStatsFlag.status).toBe(2);
      expect(noStatsFlag.stderr).toContain("--stats-file");

      const bareStatsFlag = runCli(["check", "--stats-file"], tempDir, {
        RED_CHALK_STATS_FILE: envStatsPath,
      });
      expect(bareStatsFlag.status).toBe(2);
      expect(bareStatsFlag.stderr).toContain("--stats-file");

      writeFileSync(
        path.join(tempDir, "red-chalk.config.ts"),
        'export default { statsFile: "../escape.jsonl" };\n',
      );
      const escaping = runCli(["check", "--format", "json"], tempDir);
      expect(escaping.status).toBe(2);
      expect(escaping.stdout).toBe("");
      expect(escaping.stderr).toContain("reside within the repository root");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("warns on stderr only when stats append fails and preserves JSON stdout and exit code", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-stats-warn-"));
    try {
      const blockingFile = path.join(tempDir, "not-a-dir");
      writeFileSync(blockingFile, "blocker\n");
      const impossibleStatsPath = path.join(blockingFile, "stats.jsonl");

      const passRun = runCli(
        ["check", "--format", "json", "--stats-file", impossibleStatsPath],
        GOOD_FIXTURE_DIR,
      );
      expect(passRun.status).toBe(0);
      expect(passRun.stderr).toContain("[WARN] Failed to append stats to");
      const passJson = JSON.parse(passRun.stdout) as { exitCode: number };
      expect(passJson.exitCode).toBe(0);

      const failRun = runCli(
        ["check", "--format", "json", "--stats-file", impossibleStatsPath],
        BAD_FIXTURE_DIR,
      );
      expect(failRun.status).toBe(1);
      expect(failRun.stderr).toContain("[WARN] Failed to append stats to");
      const failJson = JSON.parse(failRun.stdout) as {
        exitCode: number;
        errorCount: number;
      };
      expect(failJson.exitCode).toBe(1);
      expect(failJson.errorCount).toBe(8);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supports red-chalk stats formats, filters, untrusted-config skip, malformed warnings, and exit 2 errors", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-stats-cmd-"));
    try {
      const statsPath = path.join(tempDir, "stats.jsonl");
      const recent = new Date(Date.now() - 86_400_000).toISOString();
      const old = "2020-01-01T00:00:00.000Z";
      writeFileSync(
        statsPath,
        [
          JSON.stringify({
            schemaVersion: 1,
            timestamp: recent,
            project: "app-one",
            version: "0.2.0",
            tier: "static",
            changedOnly: false,
            durationMs: 100,
            exitCode: 0,
            rulesRun: 1,
            errorCount: 0,
            warningCount: 0,
            disabledRules: [],
            byRule: { "TS-001": { errors: 0, warnings: 0, durationMs: 25 } },
          }),
          JSON.stringify({
            schemaVersion: 1,
            timestamp: old,
            project: "app-two",
            version: "0.2.0",
            tier: "static",
            changedOnly: false,
            durationMs: 200,
            exitCode: 1,
            rulesRun: 1,
            errorCount: 1,
            warningCount: 0,
            disabledRules: ["UX-001"],
            byRule: { "TS-001": { errors: 1, warnings: 0, durationMs: 50 } },
          }),
          "corrupted-json-line",
        ].join("\n"),
      );

      // Broken/untrusted config in cwd MUST NOT be loaded when --stats-file is passed
      writeFileSync(
        path.join(tempDir, "red-chalk.config.ts"),
        'throw new Error("should not execute");\n',
      );

      const agent = runCli(["stats", "--stats-file", statsPath], tempDir);
      expect(agent.status).toBe(0);
      expect(ANSI_PATTERN.test(agent.stdout)).toBe(false);
      expect(agent.stdout).toContain("[STATS] red-chalk");
      expect(agent.stdout).toContain("runs: 2");
      expect(agent.stderr).toContain("[WARN] Skipped 1 malformed line(s)");

      const human = runCli(
        ["stats", "--stats-file", statsPath, "--format", "human"],
        tempDir,
      );
      expect(human.status).toBe(0);
      expect(human.stdout).toContain("red-chalk stats");
      expect(human.stdout).toContain("TS-001");

      const jsonFiltered = runCli(
        [
          "stats",
          "--stats-file",
          statsPath,
          "--format",
          "json",
          "--project",
          "app-one",
          "--since",
          "7",
        ],
        tempDir,
      );
      expect(jsonFiltered.status).toBe(0);
      expect(jsonFiltered.stderr).toContain("[WARN] Skipped 1 malformed line(s)");
      const parsed = JSON.parse(jsonFiltered.stdout) as {
        totalRuns: number;
        projects: string[];
        skippedLines: number;
        passRate: number;
      };
      expect(parsed.totalRuns).toBe(1);
      expect(parsed.projects).toEqual(["app-one"]);
      expect(parsed.skippedLines).toBe(1);
      expect(parsed.passRate).toBe(1);

      // Also works with RED_CHALK_STATS_FILE without loading untrusted config
      const viaEnv = runCli(["stats", "--format", "json"], tempDir, {
        RED_CHALK_STATS_FILE: statsPath,
      });
      expect(viaEnv.status).toBe(0);

      // Error cases (exit 2)
      const missingFile = runCli(
        ["stats", "--stats-file", path.join(tempDir, "missing.jsonl")],
        tempDir,
      );
      expect(missingFile.status).toBe(2);
      expect(missingFile.stderr).toContain("not found");

      const invalidSince = runCli(
        ["stats", "--stats-file", statsPath, "--since", "7days"],
        tempDir,
      );
      expect(invalidSince.status).toBe(2);
      expect(invalidSince.stderr).toContain("Invalid --since");

      const noSince = runCli(
        ["stats", "--stats-file", statsPath, "--no-since"],
        tempDir,
      );
      expect(noSince.status).toBe(2);
      expect(noSince.stderr).toContain("--since");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
