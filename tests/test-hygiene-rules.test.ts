import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { testNoMockedDbIntegrationRule } from "../src/rules/static/test-no-mocked-db-integration.ts";
import { testNoSleepRule } from "../src/rules/static/test-no-sleep.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-test-hygiene-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("TEST-001 (test-no-sleep)", () => {
  it("flags promise setTimeout sleeps, timers/promises setTimeout, and Playwright waitForTimeout with exact lines and fixes", async () => {
    const cwd = createTempProject({
      "tests/example.test.ts": [
        'import { setTimeout as sleep } from "node:timers/promises";',
        'import * as timers from "timers/promises";',
        "",
        'it("sleeps in multiple ways", async () => {',
        "  await new Promise((r) => setTimeout(r, 200));",
        "  await new Promise((resolve) => {",
        "    setTimeout(() => resolve(undefined), 50);",
        "  });",
        "  await sleep(100);",
        "  await timers.setTimeout(25);",
        "  await page.waitForTimeout(500);",
        "});",
      ].join("\n"),
      "src/app.ts": [
        "// Non-test file must be ignored by TEST-001.",
        "export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));",
      ].join("\n"),
    });

    const violations = await testNoSleepRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(5);
    expect(violations.every((v) => v.code === "TEST-001")).toBe(true);
    expect(violations.every((v) => v.file === "tests/example.test.ts")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#test-001")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([5, 7, 9, 10, 11]);
    expect(violations[0]?.fix).toContain("vi.useFakeTimers()");
    expect(violations[2]?.fix).toContain("timers/promises");
    expect(violations[4]?.fix).toContain("waitForTimeout");
  });

  it("exempts vi.useFakeTimers() and reject/abort timeout harnesses", async () => {
    const cwd = createTempProject({
      "tests/fake-timers.spec.ts": [
        'import { vi, it } from "vitest";',
        'import { setTimeout as sleep } from "node:timers/promises";',
        "",
        "vi.useFakeTimers();",
        "",
        'it("uses fake timers", async () => {',
        "  const p = new Promise((resolve) => setTimeout(resolve, 1000));",
        "  await vi.advanceTimersByTimeAsync(1000);",
        "  await p;",
        "  await sleep(500);",
        "  await page.waitForTimeout(100);",
        "});",
      ].join("\n"),
      "tests/per-test-fake.test.ts": [
        'import { vi, it } from "vitest";',
        "",
        'it("uses fake timers inside test body", async () => {',
        "  vi.useFakeTimers();",
        "  const p = new Promise((resolve) => setTimeout(resolve, 50));",
        "  vi.advanceTimersByTime(50);",
        "  await p;",
        "});",
      ].join("\n"),
      "tests/timeout-harness.test.ts": [
        'it("rejects or aborts on timeout", async () => {',
        "  const race = Promise.race([",
        "    Promise.resolve(1),",
        '    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 500)),',
        "    new Promise((_resolve, reject) => setTimeout(reject, 500)),",
        "  ]);",
        "  const ac = new AbortController();",
        "  new Promise((resolve) => setTimeout(() => ac.abort(), 500));",
        "  await race;",
        "});",
      ].join("\n"),
    });

    const violations = await testNoSleepRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });

  it("handles broken syntax gracefully without throwing and respects changedOnly", async () => {
    const cwd = createTempProject({
      "tests/broken.test.ts": "export const bad = (;\n",
      "tests/untouched.test.ts": "await page.waitForTimeout(100);\n",
      "tests/changed.test.ts": "await page.waitForTimeout(200);\n",
    });

    const violations = await testNoSleepRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: true,
      changedFiles: ["tests/broken.test.ts", "tests/changed.test.ts"],
      severity: "warn",
    });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "TEST-001",
      severity: "warn",
      file: "tests/changed.test.ts",
      line: 1,
    });
  });
});

describe("TEST-002 (test-no-mocked-db-integration)", () => {
  it("flags ORM/DB package mocks, local DB module mocks, spyOn on DB clients, and mockDeep<PrismaClient>()", async () => {
    const cwd = createTempProject({
      "tests/integration/orders.test.ts": [
        'import { vi } from "vitest";',
        'import { mockDeep } from "vitest-mock-extended";',
        'import type { PrismaClient } from "@prisma/client";',
        "",
        'vi.mock("@prisma/client");',
        'vi.mock("drizzle-orm/pg-core");',
        'jest.mock("../src/db");',
        'mock.module("@/lib/prisma-client");',
        'vi.spyOn(prisma.user, "findMany");',
        'jest.spyOn(db, "query");',
        "const fakePrisma = mockDeep<PrismaClient>();",
        "void fakePrisma;",
      ].join("\n"),
      "src/users.integration.spec.ts": [
        'vi.mock("../../database/pool.ts");',
        'vi.mock("pg");',
      ].join("\n"),
    });

    const violations = await testNoMockedDbIntegrationRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(9);
    expect(violations.every((v) => v.code === "TEST-002")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#test-002")).toBe(true);
    expect(
      violations
        .filter((v) => v.file === "tests/integration/orders.test.ts")
        .map((v) => v.line),
    ).toEqual([5, 6, 7, 8, 9, 10, 11]);
    expect(
      violations
        .filter((v) => v.file === "src/users.integration.spec.ts")
        .map((v) => v.line),
    ).toEqual([1, 2]);
    expect(violations[0]?.fix).toContain("real isolated database");
  });

  it("ignores unit tests and non-DB mocks inside integration tests", async () => {
    const cwd = createTempProject({
      "tests/unit/orders.test.ts": [
        'vi.mock("@prisma/client");',
        'vi.mock("../src/db");',
        'vi.spyOn(prisma.user, "findMany");',
        "mockDeep<PrismaClient>();",
      ].join("\n"),
      "tests/integration/clean.test.ts": [
        'import { vi } from "vitest";',
        'vi.mock("nodemailer");',
        'vi.mock("../src/services/feedback");',
        'vi.mock("../src/dashboard/summary");',
        'vi.mock("pg-types");',
        'vi.spyOn(console, "error");',
        'vi.spyOn(emailClient, "send");',
        "const fakeMailer = mockDeep<MailerService>();",
        "void fakeMailer;",
      ].join("\n"),
    });

    const violations = await testNoMockedDbIntegrationRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });
});
