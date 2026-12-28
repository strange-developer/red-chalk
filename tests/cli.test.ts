import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generateRulesMarkdown } from "../scripts/generate-docs.ts";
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

function runCli(args: readonly string[], cwd: string) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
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
    expect(human.stdout).toContain("Registered rules (1):");
    expect(human.stdout).toContain("TS-001");

    const json = runCli(["rules", "--format", "json"], REPO_ROOT);
    expect(json.status).toBe(0);
    const parsed = JSON.parse(json.stdout) as {
      rules: Array<{ code: string; tier: string; docsUrl: string }>;
    };
    expect(parsed.rules).toHaveLength(1);
    expect(parsed.rules[0]?.code).toBe("TS-001");
    expect(parsed.rules[0]?.tier).toBe("static");
    expect(parsed.rules[0]?.docsUrl).toBe("docs/rules.md#ts-001");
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
      expect(parsed.rules.map((r) => r.code)).toEqual(["LOCAL-001", "TS-001"]);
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

    const check = spawnSync(process.execPath, [DOCS_SCRIPT, "--check"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(check.status).toBe(0);
  });
});
