import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import {
  scanTypeScriptEscapeHatches,
  tsNoEscapeHatchesRule,
} from "../src/rules/static/ts-no-escape-hatches.ts";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const BAD_FIXTURE_DIR = path.join(TEST_DIR, "fixtures", "ts-001", "bad");
const GOOD_FIXTURE_DIR = path.join(TEST_DIR, "fixtures", "ts-001", "good");

describe("TS-001 (ts-no-escape-hatches)", () => {
  it("flags @ts-ignore, bare @ts-expect-error, and as any with exact metadata", async () => {
    const violations = await tsNoEscapeHatchesRule.run({
      cwd: BAD_FIXTURE_DIR,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 1,
        message: "Disallowed TypeScript directive `@ts-ignore`.",
        fix: "Remove `@ts-ignore`; fix the underlying type error or use `@ts-expect-error -- <reason>`.",
        docsUrl: "docs/rules.md#ts-001",
      },
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 4,
        message: "Disallowed TypeScript directive `@ts-ignore`.",
        fix: "Remove `@ts-ignore`; fix the underlying type error or use `@ts-expect-error -- <reason>`.",
        docsUrl: "docs/rules.md#ts-001",
      },
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 7,
        message:
          "Disallowed `@ts-expect-error` directive without a justification comment.",
        fix: "Add a concise justification comment after `@ts-expect-error`, e.g. `// @ts-expect-error -- <reason>`.",
        docsUrl: "docs/rules.md#ts-001",
      },
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 10,
        message:
          "Disallowed `@ts-expect-error` directive without a justification comment.",
        fix: "Add a concise justification comment after `@ts-expect-error`, e.g. `// @ts-expect-error -- <reason>`.",
        docsUrl: "docs/rules.md#ts-001",
      },
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 13,
        message: "Disallowed type escape hatch `as any`.",
        fix: "Replace `as any` with `unknown` and narrow with a type guard.",
        docsUrl: "docs/rules.md#ts-001",
      },
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 15,
        message: "Disallowed TypeScript directive `@ts-ignore`.",
        fix: "Remove `@ts-ignore`; fix the underlying type error or use `@ts-expect-error -- <reason>`.",
        docsUrl: "docs/rules.md#ts-001",
      },
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 18,
        message:
          "Disallowed `@ts-expect-error` directive without a justification comment.",
        fix: "Add a concise justification comment after `@ts-expect-error`, e.g. `// @ts-expect-error -- <reason>`.",
        docsUrl: "docs/rules.md#ts-001",
      },
      {
        code: "TS-001",
        severity: "error",
        file: "escape-hatches.ts",
        line: 21,
        message: "Disallowed type escape hatch `as any`.",
        fix: "Replace `as any` with `unknown` and narrow with a type guard.",
        docsUrl: "docs/rules.md#ts-001",
      },
    ]);
  });

  it("passes on clean code, justified @ts-expect-error, strings, and spec/test files", async () => {
    const violations = await tsNoEscapeHatchesRule.run({
      cwd: GOOD_FIXTURE_DIR,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });

  it("handles trailing comments without newline", () => {
    const findings = scanTypeScriptEscapeHatches("// @ts-ignore");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(1);
  });

  it("handles regex literals, JSX apostrophes, prose comments, and hyphenated non-directives", () => {
    const regexWithQuotes = "const re = /'/;\nconst x = 1 as any;";
    expect(scanTypeScriptEscapeHatches(regexWithQuotes).map((f) => f.line)).toEqual([2]);

    const regexWithBacktick = "const re = /`/;\nconst x = 1 as any;";
    expect(scanTypeScriptEscapeHatches(regexWithBacktick).map((f) => f.line)).toEqual([2]);

    const regexWithCharClassSlash =
      "const re = /[//] @ts-ignore/;\nconst x = 1 as any;";
    expect(
      scanTypeScriptEscapeHatches(regexWithCharClassSlash).map((f) => f.line),
    ).toEqual([2]);

    const jsxApostrophe = "const el = <p>Don't</p>;\nconst x = 1 as any;";
    expect(scanTypeScriptEscapeHatches(jsxApostrophe).map((f) => f.line)).toEqual([2]);

    const proseAndHyphenated = [
      "// Do not use @ts-ignore here.",
      "/**",
      " * Never use @ts-expect-error in production.",
      " */",
      "// @ts-ignore-foo",
      "// @ts-expect-error-foo",
      "// @ts-expect-error: valid justification",
    ].join("\n");
    expect(scanTypeScriptEscapeHatches(proseAndHyphenated)).toEqual([]);
  });

  it("scans only git-changed and untracked files via CLI --changed, including from subdirectories", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-changed-"));
    try {
      execFileSync("git", ["init"], { cwd: tempDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: tempDir,
      });
      execFileSync("git", ["config", "user.name", "Test User"], {
        cwd: tempDir,
      });

      mkdirSync(path.join(tempDir, "apps", "web"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "apps", "web", "untouched.ts"),
        "export const untouched = (1 as any);\n",
      );
      writeFileSync(
        path.join(tempDir, "apps", "web", "changed.ts"),
        "export const changed = 1;\n",
      );
      execFileSync("git", ["add", "."], { cwd: tempDir });
      execFileSync("git", ["commit", "-m", "chore: initial"], { cwd: tempDir });

      writeFileSync(
        path.join(tempDir, "apps", "web", "changed.ts"),
        "export const changed = (1 as any);\n",
      );
      writeFileSync(
        path.join(tempDir, "apps", "web", "untracked.ts"),
        "export const untracked = (2 as any);\n",
      );

      const res = spawnSync(
        process.execPath,
        [CLI_PATH, "check", "--changed", "--format", "json"],
        {
          cwd: path.join(tempDir, "apps", "web"),
          encoding: "utf8",
        },
      );

      expect(res.status).toBe(1);
      const parsed = JSON.parse(res.stdout) as {
        exitCode: number;
        errorCount: number;
        violations: Array<{ file: string; code: string; docsUrl: string }>;
      };
      expect(parsed.exitCode).toBe(1);
      expect(parsed.errorCount).toBe(2);
      expect(parsed.violations.map((v) => v.file)).toEqual([
        "changed.ts",
        "untracked.ts",
      ]);
      expect(parsed.violations.every((v) => v.code === "TS-001")).toBe(true);
      expect(
        parsed.violations.every((v) => v.docsUrl === "docs/rules.md#ts-001"),
      ).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
