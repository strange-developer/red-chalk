import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, Rule } from "../src/core/types.ts";
import { relHttpTimeoutRule } from "../src/rules/static/rel-http-timeout.ts";
import { relNoIoInTxRule } from "../src/rules/static/rel-no-io-in-tx.ts";
import { relPoolBoundsRule } from "../src/rules/static/rel-pool-bounds.ts";
import { relQueueBoundsRule } from "../src/rules/static/rel-queue-bounds.ts";

const tempDirs: string[] = [];

function createTempRepo(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-rel-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

async function runRule(
  rule: Rule,
  cwd: string,
  options: {
    readonly config?: ResolvedRedChalkConfig;
    readonly changedOnly?: boolean;
    readonly changedFiles?: readonly string[];
  } = {},
) {
  return rule.run({
    cwd,
    config: options.config ?? DEFAULT_CONFIG,
    changedOnly: options.changedOnly ?? false,
    ...(options.changedFiles !== undefined
      ? { changedFiles: options.changedFiles }
      : {}),
    severity: rule.defaultSeverity,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("REL-001 (rel-http-timeout)", () => {
  it("flags fetch, axios, undici, got missing/disabled timeouts and ky timeout: false/0", async () => {
    const cwd = createTempRepo({
      "src/http.ts": [
        'import axios from "axios";',
        'import { request } from "undici";',
        'import got from "got";',
        'import ky from "ky";',
        "",
        'export async function run(url: string) {',
        "  await fetch(url);",
        '  await fetch(url, { method: "POST" });',
        "  await axios.get(url);",
        "  await axios.get(url, { timeout: 0 });",
        "  await axios.post(url, { a: 1 }, { headers: {} });",
        "  await request(url);",
        "  await request(url, { headersTimeout: 0 });",
        "  await got(url);",
        "  await got(url, { timeout: { request: 0 } });",
        "  await ky.get(url, { timeout: false });",
        "  await ky.post(url, { timeout: 0 });",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(relHttpTimeoutRule, cwd);
    expect(violations.every((v) => v.code === "REL-001")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    expect(violations[0]?.fix).toContain("AbortSignal.timeout(5000)");
    expect(violations[2]?.fix).toContain("timeout");
    expect(violations[5]?.fix).toContain("headersTimeout");
    expect(violations[7]?.fix).toContain("timeout: { request: 5000 }");
    expect(violations[9]?.fix).toContain("Remove `timeout: false`/`timeout: 0`");
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#rel-001")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([
      7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
    ]);
  });

  it("passes on signals, spreads, ky defaults, Request passthroughs, SW files, tests, and .d.ts", async () => {
    const cwd = createTempRepo({
      "src/good.ts": [
        'import axios from "axios";',
        'import { request } from "undici";',
        'import got from "got";',
        'import ky from "ky";',
        "",
        "export async function run(url: string, req: Request, opts: RequestInit, event: { request: Request }) {",
        "  await fetch(url, { signal: AbortSignal.timeout(5000) });",
        "  await fetch(url, { ...opts });",
        "  await fetch(req);",
        "  await fetch(event.request);",
        "  await fetch(new Request(url));",
        "  const builtReq = new Request(url);",
        "  await fetch(builtReq);",
        "  await axios.get(url, { timeout: 5000 });",
        "  await request(url, { headersTimeout: 3000, bodyTimeout: 5000 });",
        "  await got(url, { timeout: { request: 5000 } });",
        "  await ky.get(url);",
        '  await ky.post(url, { json: { ok: true } });',
        "  await ky.get(url, { timeout: 3000 });",
        "}",
      ].join("\n"),
      "src/sw.ts": [
        'self.addEventListener("fetch", (event: any) => {',
        '  event.respondWith(fetch("https://example.com/static.js"));',
        "});",
      ].join("\n"),
      "src/http.test.ts": 'await fetch("https://example.com/test");\n',
      "src/http.spec.ts": 'await fetch("https://example.com/spec");\n',
      "src/types.d.ts": "export declare function fetch(url: string): Promise<Response>;\n",
    });

    const violations = await runRule(relHttpTimeoutRule, cwd);
    expect(violations).toEqual([]);
  });

  it("respects --changed filter", async () => {
    const cwd = createTempRepo({
      "src/untouched.ts": 'export const a = fetch("https://a.example.com");\n',
      "src/changed.ts": 'export const b = fetch("https://b.example.com");\n',
    });

    const violations = await runRule(relHttpTimeoutRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/changed.ts"],
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.file).toBe("src/changed.ts");
    expect(violations[0]?.line).toBe(1);
  });
});

describe("REL-002 (rel-pool-bounds)", () => {
  it("flags missing/unbounded pg, postgres, knex, mysql2, ioredis, and redis settings", async () => {
    const cwd = createTempRepo({
      "src/db.ts": [
        'import { Pool } from "pg";',
        'import postgres from "postgres";',
        'import knex from "knex";',
        'import mysql from "mysql2";',
        'import Redis from "ioredis";',
        'import { createClient } from "redis";',
        "",
        "export const p1 = new Pool({ connectionString: process.env.DATABASE_URL });",
        "export const p2 = new Pool({ max: 0, connectionTimeoutMillis: 0, idleTimeoutMillis: 0 });",
        "export const p3 = new Pool({ max: Infinity, connectionTimeoutMillis: 5000 });",
        'export const sql = postgres("postgres://localhost/db", { max: 0, idle_timeout: 0 });',
        'export const k = knex({ client: "pg", pool: { max: 0, acquireTimeoutMillis: 0 } });',
        "export const m = mysql.createPool({ connectionLimit: 0, connectTimeout: 0 });",
        "export const r1 = new Redis({ connectTimeout: 0, maxRetriesPerRequest: null });",
        "export const r2 = createClient({ socket: { connectTimeout: 0 } });",
      ].join("\n"),
    });

    const violations = await runRule(relPoolBoundsRule, cwd);
    expect(violations.every((v) => v.code === "REL-002")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    expect(violations[0]?.fix).toContain("connectionTimeoutMillis");
    expect(violations[1]?.fix).toContain("finite positive number");
    expect(violations[12]?.fix).toContain("bullmq");
    expect(violations.map((v) => v.line)).toEqual([
      8, 9, 9, 9, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15,
    ]);
  });

  it("exempts maxRetriesPerRequest: null when bullmq is imported, passes bounded pools, and ignores non-importing/test files", async () => {
    const cwd = createTempRepo({
      "src/bull-redis.ts": [
        'import Redis from "ioredis";',
        'import { Worker } from "bullmq";',
        "export const connection = new Redis({ maxRetriesPerRequest: null, connectTimeout: 5000 });",
        "export { Worker };",
      ].join("\n"),
      "src/good-db.ts": [
        'import { Pool } from "pg";',
        "export const p = new Pool({ max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });",
        "export const spread = (opts: Record<string, unknown>) => new Pool({ ...opts });",
      ].join("\n"),
      "src/unrelated.ts": "class Pool {} export const x = new Pool();\n",
      "src/db.test.ts": 'import { Pool } from "pg"; export const p = new Pool({ max: 0 });\n',
    });

    const violations = await runRule(relPoolBoundsRule, cwd);
    expect(violations).toEqual([]);
  });

  it("respects --changed filter", async () => {
    const cwd = createTempRepo({
      "src/a.ts": 'import { Pool } from "pg"; export const p = new Pool();\n',
      "src/b.ts": 'import { Pool } from "pg"; export const p = new Pool();\n',
    });

    const violations = await runRule(relPoolBoundsRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/b.ts"],
    });
    expect(violations.map((v) => v.file)).toEqual(["src/b.ts"]);
    expect(violations[0]?.line).toBe(1);
  });
});

describe("REL-003 (rel-no-io-in-tx)", () => {
  it("flags network I/O inside .$transaction, .transaction, and BEGIN..COMMIT blocks", async () => {
    const cwd = createTempRepo({
      "src/tx.ts": [
        'import axios from "axios";',
        "export async function run(prisma: any, db: any, client: any, mailer: any, stripe: any) {",
        "  await prisma.$transaction(async (tx: any) => {",
        "    await tx.order.create({ data: {} });",
        '    await fetch("https://example.com/hook", { signal: AbortSignal.timeout(5000) });',
        "    await mailer.sendMail({ to: 'a@b.com' });",
        "  });",
        "  await db.transaction(async (trx: any) => {",
        '    await axios.post("https://example.com", {}, { timeout: 5000 });',
        "    await stripe.charges.create({ amount: 100 });",
        "  });",
        '  await client.query("BEGIN");',
        "  try {",
        '    await fetch("https://example.com/in-sql-tx", { signal: AbortSignal.timeout(5000) });',
        '    await client.query("COMMIT");',
        "  } catch (err) {",
        '    await client.query("ROLLBACK");',
        "  }",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(relNoIoInTxRule, cwd);
    expect(violations.every((v) => v.code === "REL-003")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    expect(violations.every((v) => v.fix.includes("afterCommit") && v.fix.includes("outbox"))).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([5, 6, 9, 10, 14]);
  });

  it("exempts afterCommit/onCommit, non-invoked nested functions, post-tx calls, and test files", async () => {
    const cwd = createTempRepo({
      "src/good-tx.ts": [
        "export async function run(prisma: any, db: any, client: any) {",
        "  await prisma.$transaction(async (tx: any) => {",
        "    await tx.order.create({ data: {} });",
        '    tx.afterCommit(async () => { await fetch("https://example.com/after"); });',
        '    tx.onCommit(() => fetch("https://example.com/on"));',
        '    const sendLater = async () => fetch("https://example.com/deferred");',
        '    return () => fetch("https://example.com/returned");',
        "  });",
        '  await fetch("https://example.com/outside", { signal: AbortSignal.timeout(5000) });',
        '  await client.query("BEGIN");',
        '  await client.query("COMMIT");',
        '  await fetch("https://example.com/after-commit", { signal: AbortSignal.timeout(5000) });',
        "}",
      ].join("\n"),
      "src/tx.spec.ts": [
        'prisma.$transaction(async () => { await fetch("https://example.com"); });',
      ].join("\n"),
    });

    const violations = await runRule(relNoIoInTxRule, cwd);
    expect(violations).toEqual([]);
  });

  it("respects --changed filter", async () => {
    const cwd = createTempRepo({
      "src/a.ts": 'db.transaction(async () => { await fetch("https://a.test"); });\n',
      "src/b.ts": 'db.transaction(async () => { await fetch("https://b.test"); });\n',
    });

    const violations = await runRule(relNoIoInTxRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/b.ts"],
    });
    expect(violations.map((v) => v.file)).toEqual(["src/b.ts"]);
    expect(violations[0]?.line).toBe(1);
  });
});

describe("REL-004 (rel-queue-bounds)", () => {
  it("flags BullMQ and pg-boss unbounded retries, missing backoff, retention, and concurrency", async () => {
    const cwd = createTempRepo({
      "src/queues.ts": [
        'import { Queue, Worker } from "bullmq";',
        'import PgBoss from "pg-boss";',
        "",
        'const emailQueue = new Queue("email");',
        'await emailQueue.add("send", { to: "a@b.com" });',
        'await emailQueue.add("retry", {}, { attempts: 3 });',
        'await emailQueue.add("keep", {}, { attempts: 1, removeOnComplete: false, removeOnFail: false });',
        'export const worker = new Worker("email", async () => {});',
        "",
        "const boss = new PgBoss(process.env.DATABASE_URL!);",
        'await boss.send("job", {}, { retryLimit: 3 });',
        'await boss.send("job2", {}, { retryLimit: Infinity });',
        'await boss.work("job", async () => {});',
      ].join("\n"),
    });

    const violations = await runRule(relQueueBoundsRule, cwd);
    expect(violations.every((v) => v.code === "REL-004")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    expect(violations[0]?.fix).toContain("attempts");
    expect(violations[1]?.fix).toContain("backoff");
    expect(violations[2]?.fix).toContain("removeOnComplete");
    expect(violations[3]?.fix).toContain("concurrency");
    expect(violations[4]?.fix).toContain("retryBackoff");
    expect(violations[5]?.fix).toContain("retryLimit");
    expect(violations[6]?.fix).toContain("batchSize");
    expect(violations.map((v) => v.line)).toEqual([5, 6, 7, 8, 11, 12, 13]);
  });

  it("respects defaultJobOptions in same file, queues.requireBackoff: false, and excludes tests", async () => {
    const cwd = createTempRepo({
      "src/good-bull.ts": [
        'import { Queue, Worker } from "bullmq";',
        'const emailQueue = new Queue("email", {',
        "  defaultJobOptions: {",
        "    attempts: 3,",
        '    backoff: { type: "exponential", delay: 1000 },',
        "    removeOnComplete: true,",
        "    removeOnFail: 100,",
        "  },",
        "});",
        'await emailQueue.add("send", { to: "a@b.com" });',
        'export const worker = new Worker("email", async () => {}, { concurrency: 5 });',
      ].join("\n"),
      "src/good-boss.ts": [
        'import PgBoss from "pg-boss";',
        "const boss = new PgBoss(process.env.DATABASE_URL!);",
        'await boss.send("job", {}, { retryLimit: 3, retryBackoff: true });',
        'await boss.work("job", { batchSize: 5 }, async () => {});',
      ].join("\n"),
      "src/no-backoff.ts": [
        'import { Queue } from "bullmq";',
        'const q = new Queue("no-backoff", { defaultJobOptions: { attempts: 3 } });',
        "export { q };",
      ].join("\n"),
      "src/queues.test.ts": 'import { Queue } from "bullmq"; export const q = new Queue("t");\n',
    });

    const defaultRun = await runRule(relQueueBoundsRule, cwd);
    expect(defaultRun.map((v) => `${v.file}:${v.line}`)).toEqual(["src/no-backoff.ts:2"]);

    const noBackoffRun = await runRule(relQueueBoundsRule, cwd, {
      config: {
        ...DEFAULT_CONFIG,
        queues: { requireBackoff: false },
      },
    });
    expect(noBackoffRun).toEqual([]);
  });

  it("respects --changed filter and queues.dir", async () => {
    const cwd = createTempRepo({
      "src/other/a.ts": 'import { Queue } from "bullmq"; export const q = new Queue("a");\n',
      "src/queues/b.ts": 'import { Queue } from "bullmq"; export const q = new Queue("b");\n',
      "src/queues/c.ts": 'import { Queue } from "bullmq"; export const q = new Queue("c");\n',
    });

    const dirRun = await runRule(relQueueBoundsRule, cwd, {
      config: { ...DEFAULT_CONFIG, queues: { dir: "src/queues" } },
    });
    expect(dirRun.map((v) => v.file)).toEqual(["src/queues/b.ts", "src/queues/c.ts"]);

    const changedRun = await runRule(relQueueBoundsRule, cwd, {
      config: { ...DEFAULT_CONFIG, queues: { dir: "src/queues" } },
      changedOnly: true,
      changedFiles: ["src/queues/c.ts", "src/other/a.ts"],
    });
    expect(changedRun.map((v) => v.file)).toEqual(["src/queues/c.ts"]);
  });
});
