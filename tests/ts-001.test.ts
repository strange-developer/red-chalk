import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { runChecks } from "../src/core/runner.ts";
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

  it("flags as unknown as T, <any>x, and <T>(<unknown>x) without double-reporting as unknown as any", () => {
    const source = [
      "interface User { id: string; }",
      "declare const raw: string;",
      "export const a = raw as unknown as User;",
      "export const b = (raw as unknown) as User;",
      "export const c = raw as unknown as any;",
      "export const d = <any>raw;",
      "export const e = <User>(<unknown>raw);",
      "export const f = <any>(<unknown>raw);",
    ].join("\n");

    const findings = scanTypeScriptEscapeHatches(source, "src/casts.ts");
    expect(findings.map((f) => f.line)).toEqual([3, 4, 5, 6, 7, 8]);
    expect(findings[0]?.message).toContain("as unknown as T");
    expect(findings[1]?.message).toContain("as unknown as T");
    expect(findings[2]?.message).toContain("as any");
    expect(findings[3]?.message).toContain("<any>");
    expect(findings[4]?.message).toContain("<T>(<unknown>x)");
    expect(findings[5]?.message).toContain("<any>");
  });

  it("does not flag single as unknown, regular type assertions, JSX elements, or __tests__ files", async () => {
    const safeTs = [
      "interface User { id: string; }",
      "declare const raw: string;",
      "export const widened = raw as unknown;",
      "export const narrowed = raw as string;",
      "export const literal = { ok: true } as const;",
      "export function identity<T>(value: T): T { return value; }",
      "export const generic = identity<string>(raw);",
    ].join("\n");
    expect(scanTypeScriptEscapeHatches(safeTs, "src/safe.ts")).toEqual([]);

    const safeTsx = [
      "export function Component({ label }: { label: string }) {",
      "  return <section><span data-role=\"tag\">{label}</span></section>;",
      "}",
    ].join("\n");
    expect(scanTypeScriptEscapeHatches(safeTsx, "src/Component.tsx")).toEqual([]);

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-ts001-"));
    try {
      mkdirSync(path.join(tempDir, "src", "__tests__"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "src", "__tests__", "helper.ts"),
        "export const x = 1 as unknown as string;\nexport const y = <any>1;\n",
      );
      writeFileSync(
        path.join(tempDir, "src", "Component.tsx"),
        `${safeTsx}\n`,
      );

      const violations = await tsNoEscapeHatchesRule.run({
        cwd: tempDir,
        config: DEFAULT_CONFIG,
        changedOnly: false,
        severity: "error",
      });
      expect(violations).toEqual([]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("respects justified red-chalk-ignore TS-001 inline comments in runChecks", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-ts001-ign-"));
    try {
      mkdirSync(path.join(tempDir, "src"), { recursive: true });
      writeFileSync(
        path.join(tempDir, "src", "bridge.ts"),
        [
          "interface Legacy { id: string; }",
          "declare const raw: string;",
          "// red-chalk-ignore TS-001: third-party SDK returns opaque runtime object",
          "export const allowed = raw as unknown as Legacy;",
          "// red-chalk-ignore TS-001: ok",
          "export const rejectedShort = raw as unknown as Legacy;",
          "export const inlineAllowed = <any>raw; // red-chalk-ignore TS-001: legacy CJS interop requires raw cast",
        ].join("\n"),
      );

      const result = await runChecks({
        tier: "static",
        cwd: tempDir,
        changedOnly: false,
        config: DEFAULT_CONFIG,
      });

      const ts001 = result.violations.filter((v) => v.code === "TS-001");
      expect(ts001.map((v) => v.line)).toEqual([6]);
      expect(result.exitCode).toBe(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

