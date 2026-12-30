import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { isNonTestCodeFile, isTestFile } from "../src/core/files.ts";
import type { ResolvedRedChalkConfig, RuleContext } from "../src/core/types.ts";
import { nestBootstrapInvariantsRule } from "../src/rules/arch/nest-bootstrap-invariants.ts";
import { nestForwardRefAndGlobalRule } from "../src/rules/arch/nest-forward-ref-and-global.ts";
import { perfBlockingSyncIoRule } from "../src/rules/static/perf-blocking-sync-io.ts";
import { perfCallStackSpreadRule } from "../src/rules/static/perf-call-stack-spread.ts";
import { relPgRollbackAndHealthRule } from "../src/rules/static/rel-pg-rollback-and-health.ts";
import { relPoolBoundsRule } from "../src/rules/static/rel-pool-bounds.ts";
import { relQueueBoundsRule } from "../src/rules/static/rel-queue-bounds.ts";
import { secCryptoAndRedosRule } from "../src/rules/static/sec-crypto-and-redos.ts";
import { testNoSleepRule } from "../src/rules/static/test-no-sleep.ts";
import { tsNoEscapeHatchesRule } from "../src/rules/static/ts-no-escape-hatches.ts";

function makeTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-candlelight-reg-"));
  for (const [relPath, content] of Object.entries(files)) {
    const abs = path.join(dir, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

function makeContext(
  cwd: string,
  overrides: Partial<ResolvedRedChalkConfig> = {},
): RuleContext {
  return {
    cwd,
    config: {
      ...DEFAULT_CONFIG,
      ...overrides,
    },
    changedOnly: false,
    severity: "error",
  };
}

describe("Candlelight v0.2.0 live smoke-test regressions", () => {
  it("Bug 1: excludes test/, tests/, e2e/, *.bench.*, and *test-helper*/*test-harness* via isTestFile() and handles ephemeral pool.end() in REL-006", async () => {
    expect(isTestFile("apps/api/src/common/test-helpers.ts")).toBe(true);
    expect(isTestFile("apps/web/src/lib/test/contract-client.bench.ts")).toBe(true);
    expect(isTestFile("apps/web/src/test/react-harness.ts")).toBe(true);
    expect(isTestFile("apps/billing/src/test/helpers/billing-test-harness.ts")).toBe(true);
    expect(isTestFile("apps/web/e2e/helpers/billing-db.ts")).toBe(true);
    expect(isNonTestCodeFile("apps/api/src/common/test-helpers.ts")).toBe(false);
    expect(isNonTestCodeFile("apps/api/src/modules/orders/orders.service.ts")).toBe(true);

    const cwd = makeTempProject({
      "apps/api/src/common/test-helpers.ts": "export const x = (1 as unknown as string);\n",
      "apps/web/src/lib/test/contract-client.bench.ts": "export const y = (2 as any);\n",
      "apps/web/src/test/react-harness.ts": "export const z = (3 as unknown as number);\n",
      "apps/billing/src/test/helpers/billing-test-harness.ts": [
        'import { Pool } from "pg";',
        "export const p = new Pool({ connectionString: 'postgres://localhost/test' });",
      ].join("\n"),
      "apps/web/e2e/helpers/billing-db.ts": [
        'import { Pool } from "pg";',
        "export async function resetDb() {",
        "  const pool = new Pool({ max: 1, connectionTimeoutMillis: 1000 });",
        "  const client = await pool.connect();",
        "  try {",
        '    await client.query("BEGIN");',
        "  } catch (error) {",
        '    await client.query("ROLLBACK").catch(() => undefined);',
        "    throw error;",
        "  } finally {",
        "    client.release();",
        "    await pool.end();",
        "  }",
        "}",
      ].join("\n"),
      // Also verify REL-006 directly skips ephemeral pool.end() even in a non-test path
      "src/ephemeral-db-check.ts": [
        'import { Pool } from "pg";',
        "export async function runOneShot() {",
        "  const pool = new Pool({ max: 1, connectionTimeoutMillis: 1000 });",
        '  pool.on("error", () => {});',
        "  const client = await pool.connect();",
        "  try {",
        '    await client.query("BEGIN");',
        "  } catch (error) {",
        '    await client.query("ROLLBACK").catch(() => undefined);',
        "    throw error;",
        "  } finally {",
        "    client.release();",
        "    await pool.end();",
        "  }",
        "}",
      ].join("\n"),
      // Positive mutant: production long-lived pool WITHOUT pool.end() still flags REL-006
      "src/live-pool-tx.ts": [
        'import { Pool } from "pg";',
        "export async function runTx(pool: Pool) {",
        "  const client = await pool.connect();",
        "  try {",
        '    await client.query("BEGIN");',
        "  } catch (error) {",
        '    await client.query("ROLLBACK");',
        "    throw error;",
        "  } finally {",
        "    client.release();",
        "  }",
        "}",
      ].join("\n"),
    });

    try {
      const ctx = makeContext(cwd);
      expect(await tsNoEscapeHatchesRule.run(ctx)).toEqual([]);
      expect(await relPoolBoundsRule.run(ctx)).toEqual([]);
      const rel006 = await relPgRollbackAndHealthRule.run(ctx);
      expect(rel006).toHaveLength(1);
      expect(rel006[0]?.file).toBe("src/live-pool-tx.ts");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("Bug 2: REL-002 unwraps options passed through options-wrapper calls like parseRedisConnectionOptions()", async () => {
    const cwd = makeTempProject({
      "src/redis.service.ts": [
        'import Redis from "ioredis";',
        "declare function parseRedisConnectionOptions(url: string, opts: Record<string, unknown>): Record<string, unknown>;",
        "export function makeQueueClient(redisUrl: string) {",
        "  const client = new Redis(",
        "    parseRedisConnectionOptions(redisUrl, {",
        '      connectionName: "queue",',
        "      connectTimeout: 5000,",
        "      maxRetriesPerRequest: null,",
        "      enableReadyCheck: false,",
        "    }),",
        "  );",
        '  client.on("error", () => {});',
        "  return client;",
        "}",
        "export function makeProducerClient(redisUrl: string) {",
        "  const client = new Redis(",
        "    parseRedisConnectionOptions(redisUrl, {",
        '      connectionName: "producer",',
        "      maxRetriesPerRequest: 1,",
        "      connectTimeout: 5000,",
        "      commandTimeout: 3000,",
        "    }),",
        "  );",
        '  client.on("error", () => {});',
        "  return client;",
        "}",
      ].join("\n"),
      // Positive mutants: wrapper call missing connectTimeout/commandTimeout or setting bare maxRetriesPerRequest: null STILL flags!
      "src/bad-redis.service.ts": [
        'import Redis from "ioredis";',
        "declare function parseRedisConnectionOptions(url: string, opts: Record<string, unknown>): Record<string, unknown>;",
        "export function makeBadClient(redisUrl: string) {",
        "  const client = new Redis(",
        "    parseRedisConnectionOptions(redisUrl, {",
        '      connectionName: "bad",',
        "    }),",
        "  );",
        '  client.on("error", () => {});',
        "  return client;",
        "}",
        "export function makeUnboundedRetryClient(redisUrl: string) {",
        "  const client = new Redis(",
        "    parseRedisConnectionOptions(redisUrl, {",
        "      connectTimeout: 5000,",
        "      maxRetriesPerRequest: null,",
        "    }),",
        "  );",
        '  client.on("error", () => {});',
        "  return client;",
        "}",
      ].join("\n"),
    });

    try {
      const violations = await relPoolBoundsRule.run(makeContext(cwd));
      expect(violations.filter((v) => v.file === "src/redis.service.ts")).toEqual([]);
      const bad = violations.filter((v) => v.file === "src/bad-redis.service.ts");
      expect(bad).toHaveLength(2);
      expect(bad[0]?.message).toContain("connectTimeout");
      expect(bad[1]?.message).toContain("maxRetriesPerRequest: null");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("Bug 3: REL-004 recognizes imported error-listener helpers and for...of/forEach loops over worker arrays", async () => {
    const cwd = makeTempProject({
      "src/worker.service.ts": [
        'import { Worker } from "bullmq";',
        'import { attachWorkerErrorListener } from "./broker-sync-jobs.js";',
        "export function startWorker() {",
        '  const worker = new Worker("sync", async () => {}, { concurrency: 4 });',
        "  attachWorkerErrorListener(worker, { queueName: 'sync' });",
        "  return worker;",
        "}",
      ].join("\n"),
      "src/worker.module.ts": [
        'import { Worker } from "bullmq";',
        "function attachBillingWorkerErrorListeners(worker: Worker) {",
        '  worker.on("error", (err) => { console.error(err); });',
        "}",
        "export class WorkerModule {",
        "  private workers: Worker[] = [];",
        "  init() {",
        "    const workerOptions = { concurrency: 2 };",
        "    this.workers = [",
        '      new Worker("renewals", async () => {}, workerOptions),',
        '      new Worker("outbox", async () => {}, workerOptions),',
        '      new Worker("reconcile", async () => {}, workerOptions),',
        "    ];",
        "    for (const worker of this.workers) {",
        "      attachBillingWorkerErrorListeners(worker);",
        "    }",
        "  }",
        "}",
      ].join("\n"),
      // Positive mutant: array of workers with NO error listener loop STILL flags all workers
      "src/bad-worker.module.ts": [
        'import { Worker } from "bullmq";',
        "export class BadWorkerModule {",
        "  private workers: Worker[] = [];",
        "  init() {",
        "    this.workers = [",
        '      new Worker("jobs", async () => {}, { concurrency: 2 }),',
        "    ];",
        "  }",
        "}",
      ].join("\n"),
    });

    try {
      const violations = await relQueueBoundsRule.run(makeContext(cwd));
      expect(violations.filter((v) => v.file === "src/worker.service.ts")).toEqual([]);
      expect(violations.filter((v) => v.file === "src/worker.module.ts")).toEqual([]);
      const bad = violations.filter((v) => v.file === "src/bad-worker.module.ts");
      expect(bad).toHaveLength(1);
      expect(bad[0]?.message).toContain('.on("error"');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("Bug 4: SEC-011 accepts custom escapeRegExp .map().join('|') builders and ForOfStatement over static literal arrays", async () => {
    const cwd = makeTempProject({
      "src/observability-scrubber.ts": [
        'const CANONICAL_KEYS = ["authorization", "cookie", "x-api-key"];',
        "function escapeRegExp(value: string): string {",
        '  return value.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&");',
        "}",
        "const KEY_ALT = [...new Set(CANONICAL_KEYS)]",
        "  .sort((left, right) => right.length - left.length)",
        "  .map((name) => escapeRegExp(name))",
        '  .join("|");',
        "const KEY_PATTERN = `(?:${KEY_ALT}|x-candlelight-[a-z0-9_-]+)`;",
        "export const FIELD_RE = new RegExp(`\"(?<dq>${KEY_PATTERN})\"\\\\s*[:=]`, 'gi');",
      ].join("\n"),
      "src/check-infra.ts": [
        "export function checkSections(text: string): string[] {",
        "  const errors: string[] = [];",
        '  for (const section of ["receivers:", "processors:", "exporters:", "service:"]) {',
        '    if (!new RegExp(`^${section}\\\\s*$`, "m").test(text)) {',
        "      errors.push(section);",
        "    }",
        "  }",
        "  return errors;",
        "}",
      ].join("\n"),
      // Positive mutant: unescaped dynamic input STILL flags SEC-011
      "src/bad-regex.ts": [
        "export function matchUser(pattern: string, text: string): boolean {",
        '  return new RegExp(`^${pattern}$`, "i").test(text);',
        "}",
      ].join("\n"),
    });

    try {
      const violations = await secCryptoAndRedosRule.run(makeContext(cwd));
      expect(violations.filter((v) => v.file === "src/observability-scrubber.ts")).toEqual([]);
      expect(violations.filter((v) => v.file === "src/check-infra.ts")).toEqual([]);
      const bad = violations.filter((v) => v.file === "src/bad-regex.ts");
      expect(bad).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("Bug 5: PERF-004 exempts bounded chunk .subarray(offset, offset + 0x8000) spreads while still flagging unbounded spreads", async () => {
    const cwd = makeTempProject({
      "src/copy-element-png.ts": [
        "export function encodeUtf8ToBase64(input: string): string {",
        "  const bytes = new TextEncoder().encode(input);",
        '  let binary = "";',
        "  const chunkSize = 0x8000;",
        "  for (let offset = 0; offset < bytes.length; offset += chunkSize) {",
        "    const chunk = bytes.subarray(offset, offset + chunkSize);",
        "    binary += String.fromCharCode(...chunk);",
        "  }",
        "  return btoa(binary);",
        "}",
      ].join("\n"),
      "src/unbounded-chart.ts": [
        "export function getRange(bars: number[]): [number, number] {",
        "  return [Math.min(...bars), Math.max(...bars)];",
        "}",
      ].join("\n"),
    });

    try {
      const violations = await perfCallStackSpreadRule.run(makeContext(cwd));
      expect(violations.filter((v) => v.file === "src/copy-element-png.ts")).toEqual([]);
      expect(violations.filter((v) => v.file === "src/unbounded-chart.ts")).toHaveLength(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("Bug 6: PERF-006 exempts synchronous module-startup functions called at top level (loadLocalEnv) while still flagging runtime loops", async () => {
    const cwd = makeTempProject({
      "src/config/load-env.ts": [
        'import { existsSync } from "node:fs";',
        'import path from "node:path";',
        "export function loadLocalEnv(): void {",
        '  const candidates = [path.resolve(process.cwd(), ".env"), path.resolve(process.cwd(), ".env.local")];',
        "  for (const candidate of candidates) {",
        "    if (existsSync(candidate)) {",
        "      return;",
        "    }",
        "  }",
        "}",
        "loadLocalEnv();",
      ].join("\n"),
      // Positive mutant: runtime function NOT called at module startup with sync I/O in loop STILL flags!
      "src/runtime-scanner.ts": [
        'import { readFileSync } from "node:fs";',
        "export function readAll(paths: string[]): string[] {",
        "  const out: string[] = [];",
        "  for (const p of paths) {",
        '    out.push(readFileSync(p, "utf8"));',
        "  }",
        "  return out;",
        "}",
      ].join("\n"),
    });

    try {
      const violations = await perfBlockingSyncIoRule.run(makeContext(cwd));
      expect(violations.filter((v) => v.file === "src/config/load-env.ts")).toEqual([]);
      expect(violations.filter((v) => v.file === "src/runtime-scanner.ts")).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("Bug 7: NEST-003 allows @Global() on core.module.ts and infra.module.ts basenames while still flagging feature modules", async () => {
    const cwd = makeTempProject({
      "apps/api/src/core.module.ts": [
        'import { Global, Module } from "@nestjs/common";',
        "@Global()",
        "@Module({})",
        "export class CoreModule {}",
      ].join("\n"),
      "apps/api/src/infra.module.ts": [
        'import { Global, Module } from "@nestjs/common";',
        "@Global()",
        "@Module({})",
        "export class InfraModule {}",
      ].join("\n"),
      "apps/api/src/billing.module.ts": [
        'import { Global, Module } from "@nestjs/common";',
        "@Global()",
        "@Module({})",
        "export class BillingModule {}",
      ].join("\n"),
    });

    try {
      const violations = await nestForwardRefAndGlobalRule.run(makeContext(cwd));
      expect(violations.filter((v) => v.file === "apps/api/src/core.module.ts")).toEqual([]);
      expect(violations.filter((v) => v.file === "apps/api/src/infra.module.ts")).toEqual([]);
      expect(violations.filter((v) => v.file === "apps/api/src/billing.module.ts")).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("NEST-001 escape valve: customValidationFunctions satisfies validation only when actually called in the NestJS app", async () => {
    const cwd = makeTempProject({
      "apps/billing/package.json": JSON.stringify({
        name: "@app/billing",
        dependencies: { "@nestjs/core": "^11.0.0", "@nestjs/common": "^11.0.0" },
      }),
      "apps/billing/src/app.ts": [
        'import { NestFactory } from "@nestjs/core";',
        "export async function createBillingApp(AppModule: unknown) {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.enableShutdownHooks();",
        "  app.useGlobalFilters({});",
        "  app.useGlobalGuards({});",
        "  return app;",
        "}",
      ].join("\n"),
      "apps/billing/src/billing.controller.ts": [
        'import { Controller, Post } from "@nestjs/common";',
        "declare function parseS2sSubjectBody(req: unknown, schema: unknown): unknown;",
        '@Controller("billing")',
        "export class BillingController {",
        "  @Post()",
        "  handle(req: unknown) {",
        "    return parseS2sSubjectBody(req, {});",
        "  }",
        "}",
      ].join("\n"),
    });

    try {
      // With matching customValidationFunctions -> 0 violations
      const passing = await nestBootstrapInvariantsRule.run(
        makeContext(cwd, {
          nestjs: {
            enabled: true,
            customValidationFunctions: ["parseS2sSubjectBody"],
          },
        }),
      );
      expect(passing).toEqual([]);

      // Mutant: configured function name NOT called in app -> still flags missing validation!
      const failing = await nestBootstrapInvariantsRule.run(
        makeContext(cwd, {
          nestjs: {
            enabled: true,
            customValidationFunctions: ["someUnusedValidator"],
          },
        }),
      );
      expect(failing).toHaveLength(1);
      expect(failing[0]?.message).toContain("validation");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("Bug 8: TEST-001 exempts deadline-bounded condition polling loops and Promise.race timeout caps while still flagging blind sleeps", async () => {
    const cwd = makeTempProject({
      "apps/api/src/common/test-helpers.ts": [
        "export async function waitForCondition(",
        "  predicate: () => Promise<boolean> | boolean,",
        "  timeoutMs = 2_000,",
        "  intervalMs = 15,",
        "): Promise<boolean> {",
        "  const deadline = Date.now() + timeoutMs;",
        "  while (Date.now() <= deadline) {",
        "    if (await predicate()) {",
        "      return true;",
        "    }",
        "    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));",
        "  }",
        "  return await predicate();",
        "}",
      ].join("\n"),
      "apps/web/e2e/helpers/axe.ts": [
        "export async function settleFiniteAnimations(finiteFinished: Promise<unknown>[]) {",
        "  await Promise.race([",
        "    Promise.all(finiteFinished),",
        "    new Promise<void>((resolve) => window.setTimeout(resolve, 500)),",
        "  ]);",
        "}",
      ].join("\n"),
      "apps/api/src/common/bad-sleeps.test.ts": [
        "export async function blindLoopSleep(deadline: number) {",
        "  while (Date.now() < deadline) {",
        "    await new Promise((resolve) => setTimeout(resolve, 100));",
        "  }",
        "}",
        "export async function singleElementRace() {",
        "  await Promise.race([",
        "    new Promise((resolve) => setTimeout(resolve, 250)),",
        "  ]);",
        "}",
        "export async function promiseAllSleep(work: Promise<void>) {",
        "  await Promise.all([",
        "    work,",
        "    new Promise((resolve) => setTimeout(resolve, 250)),",
        "  ]);",
        "}",
        "export async function doubleSleepRace() {",
        "  await Promise.race([",
        "    new Promise((resolve) => setTimeout(resolve, 100)),",
        "    new Promise((resolve) => setTimeout(resolve, 200)),",
        "  ]);",
        "}",
      ].join("\n"),
    });

    try {
      const violations = await testNoSleepRule.run(makeContext(cwd));
      expect(violations.filter((v) => v.file === "apps/api/src/common/test-helpers.ts")).toEqual([]);
      expect(violations.filter((v) => v.file === "apps/web/e2e/helpers/axe.ts")).toEqual([]);
      const badViolations = violations.filter(
        (v) => v.file === "apps/api/src/common/bad-sleeps.test.ts",
      );
      expect(badViolations.map((v) => v.line)).toEqual([3, 8, 14, 19, 20]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
