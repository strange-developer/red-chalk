import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, Rule } from "../src/core/types.ts";
import { perfBlockingSyncIoRule } from "../src/rules/static/perf-blocking-sync-io.ts";
import { perfCallStackSpreadRule } from "../src/rules/static/perf-call-stack-spread.ts";
import { perfUnabortedUseEffectRule } from "../src/rules/static/perf-unaborted-use-effect.ts";
import { perfUnboundedCacheRule } from "../src/rules/static/perf-unbounded-cache.ts";
import { relPgRollbackAndHealthRule } from "../src/rules/static/rel-pg-rollback-and-health.ts";
import { relZlibMaxOutputRule } from "../src/rules/static/rel-zlib-max-output.ts";

const tempDirs: string[] = [];

function createTempRepo(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-w2-rel-perf-"));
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

describe("Wave 2 Reliability & Performance rule metadata", () => {
  const rules: readonly {
    readonly rule: Rule;
    readonly code: string;
    readonly severity: "error" | "warn";
  }[] = [
    { rule: relZlibMaxOutputRule, code: "REL-005", severity: "error" },
    { rule: relPgRollbackAndHealthRule, code: "REL-006", severity: "error" },
    { rule: perfCallStackSpreadRule, code: "PERF-004", severity: "error" },
    { rule: perfUnboundedCacheRule, code: "PERF-005", severity: "warn" },
    { rule: perfBlockingSyncIoRule, code: "PERF-006", severity: "error" },
    { rule: perfUnabortedUseEffectRule, code: "PERF-007", severity: "warn" },
  ];

  it("exposes complete metadata, configKeys, examples, and docsUrl for all 6 rules", () => {
    for (const { rule, code, severity } of rules) {
      expect(rule.code).toBe(code);
      expect(rule.tier).toBe("static");
      expect(rule.defaultSeverity).toBe(severity);
      expect(rule.title.length).toBeGreaterThan(5);
      expect(rule.description.length).toBeGreaterThan(20);
      expect(rule.remediation.length).toBeGreaterThan(20);
      expect(rule.configKeys).toEqual(["tiers.static", `rules.${code}`, "ignore"]);
      expect(rule.examples.lang).toBeTruthy();
      expect(rule.examples.bad.length).toBeGreaterThan(10);
      expect(rule.examples.good.length).toBeGreaterThan(10);
      expect(rule.docsUrl).toBe(`docs/rules.md#${code.toLowerCase()}`);
    }
  });
});

describe("REL-005 (rel-zlib-max-output)", () => {
  it("flags streaming, sync, callback, namespace, and promisified decompression without valid maxOutputLength", async () => {
    const cwd = createTempRepo({
      "src/decompress.ts": [
        'import zlib, { createGunzip, gunzip, gunzipSync, inflateRawSync, brotliDecompress } from "node:zlib";',
        'import { promisify } from "node:util";',
        "",
        "const gunzipAsync = promisify(gunzip);",
        "const inflateAsync = promisify(zlib.inflate);",
        "",
        "export async function unsafeDecompress(buf: Buffer, baseOpts: Record<string, unknown>) {",
        "  const s1 = createGunzip();",
        "  const s2 = zlib.createInflate({});",
        "  const s3 = zlib.createBrotliDecompress({ maxOutputLength: 0 });",
        "  const s4 = zlib.createUnzip({ maxOutputLength: -10 });",
        "  const s5 = zlib.createInflateRaw({ maxOutputLength: Infinity });",
        "  const s6 = createGunzip({ ...baseOpts, maxOutputLength: Number.POSITIVE_INFINITY });",
        "  const b1 = gunzipSync(buf);",
        "  const b2 = inflateRawSync(buf, { maxOutputLength: null as unknown as number });",
        "  const b3 = zlib.unzipSync(buf, { maxOutputLength: undefined });",
        "  gunzip(buf, (_err, _out) => {});",
        "  brotliDecompress(buf, { chunkSize: 1024 }, (_err, _out) => {});",
        "  await gunzipAsync(buf);",
        "  await inflateAsync(buf, { maxOutputLength: 0 });",
        "  return { s1, s2, s3, s4, s5, s6, b1, b2, b3 };",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(relZlibMaxOutputRule, cwd);
    expect(violations.every((v) => v.code === "REL-005")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#rel-005")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([
      8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ]);
  });

  it("allows bounded maxOutputLength, spread options, compression APIs, non-zlib code, and test files", async () => {
    const cwd = createTempRepo({
      "src/safe.ts": [
        'import * as zlib from "zlib";',
        'import util from "util";',
        "",
        "const gunzipAsync = util.promisify(zlib.gunzip);",
        "const MAX_OUT = 10 * 1024 * 1024;",
        "",
        "export async function safeDecompress(buf: Buffer, sharedOpts: zlib.ZlibOptions) {",
        "  const s1 = zlib.createGunzip({ maxOutputLength: MAX_OUT });",
        "  const s2 = zlib.createBrotliDecompress({ maxOutputLength: 5 * 1024 * 1024 });",
        "  const s3 = zlib.createInflate({ ...sharedOpts });",
        "  const s4 = zlib.createUnzip(sharedOpts);",
        "  const b1 = zlib.gunzipSync(buf, { maxOutputLength: 1024 });",
        "  const b2 = await gunzipAsync(buf, { maxOutputLength: MAX_OUT });",
        "  zlib.gunzip(buf, { maxOutputLength: 4096 }, (_err, _out) => {});",
        "  const compressed = zlib.gzipSync(buf);",
        "  const gzStream = zlib.createGzip();",
        "  return { s1, s2, s3, s4, b1, b2, compressed, gzStream };",
        "}",
      ].join("\n"),
      "src/unrelated.ts": [
        "function createGunzip() { return null; }",
        "export const x = createGunzip();",
      ].join("\n"),
      "src/decompress.spec.ts": [
        'import { gunzipSync } from "node:zlib";',
        "export const out = gunzipSync(Buffer.alloc(0));",
      ].join("\n"),
    });

    const violations = await runRule(relZlibMaxOutputRule, cwd);
    expect(violations).toEqual([]);
  });

  it("respects changedOnly filtering", async () => {
    const cwd = createTempRepo({
      "src/a.ts": 'import { gunzipSync } from "node:zlib";\nexport const a = gunzipSync(Buffer.alloc(0));\n',
      "src/b.ts": 'import { gunzipSync } from "node:zlib";\nexport const b = gunzipSync(Buffer.alloc(0));\n',
    });

    const violations = await runRule(relZlibMaxOutputRule, cwd, {
      changedOnly: true,
      changedFiles: ["src/b.ts"],
    });
    expect(violations.map((v) => v.file)).toEqual(["src/b.ts"]);
  });
});

describe("REL-006 (rel-pg-rollback-and-health)", () => {
  it("flags pg ROLLBACK paths that release the client with 0 arguments", async () => {
    const cwd = createTempRepo({
      "src/tx.ts": [
        'import { Pool } from "pg";',
        "const pool = new Pool();",
        "",
        "export async function unguardedRollback() {",
        "  const client = await pool.connect();",
        "  try {",
        '    await client.query("BEGIN");',
        '    await client.query("INSERT INTO items VALUES (1)");',
        '    await client.query("COMMIT");',
        "  } catch (err) {",
        '    await client.query("ROLLBACK");',
        "    throw err;",
        "  } finally {",
        "    client.release();",
        "  }",
        "}",
        "",
        "export async function swallowedNestedRollback() {",
        "  const client = await pool.connect();",
        "  try {",
        '    await client.query("BEGIN");',
        '    await client.query("COMMIT");',
        "  } catch (err) {",
        "    try {",
        '      await client.query("ROLLBACK");',
        "    } catch (rollbackErr) {",
        "      console.error(rollbackErr);",
        "    }",
        "    throw err;",
        "  } finally {",
        "    client.release();",
        "  }",
        "}",
        "",
        "export async function nestedCatchZeroArgRelease() {",
        "  const client = await pool.connect();",
        "  try {",
        '    await client.query("BEGIN");',
        '    await client.query("COMMIT");',
        "  } catch (err) {",
        "    try {",
        '      await client.query("ROLLBACK");',
        "    } catch (_rollbackErr) {",
        "      client.release();",
        "      throw err;",
        "    }",
        "    client.release();",
        "    throw err;",
        "  }",
        "  client.release();",
        "}",
      ].join("\n"),
      "src/tx-no-import.ts": [
        "export async function runTx(pool: { connect: () => Promise<any> }) {",
        "  const conn = await pool.connect();",
        "  try {",
        '    await conn.query("BEGIN");',
        '    await conn.query("COMMIT");',
        "  } catch (e) {",
        '    await conn.query("ROLLBACK;");',
        "    throw e;",
        "  } finally {",
        "    conn.release();",
        "  }",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(relPgRollbackAndHealthRule, cwd);
    expect(violations.every((v) => v.code === "REL-006")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      "src/tx-no-import.ts:10",
      "src/tx.ts:14",
      "src/tx.ts:31",
      "src/tx.ts:44",
    ]);
  });

  it("allows pg ROLLBACK paths that pass a destroy/error arg to client.release()", async () => {
    const cwd = createTempRepo({
      "src/tx-safe.ts": [
        'import { Pool } from "pg";',
        "const pool = new Pool();",
        "",
        "export async function safeFlagFinally() {",
        "  const client = await pool.connect();",
        "  let rollbackFailed = false;",
        "  try {",
        '    await client.query("BEGIN");',
        '    await client.query("COMMIT");',
        "  } catch (err) {",
        "    try {",
        '      await client.query("ROLLBACK");',
        "    } catch {",
        "      rollbackFailed = true;",
        "    }",
        "    throw err;",
        "  } finally {",
        "    client.release(rollbackFailed);",
        "  }",
        "}",
        "",
        "export async function safeNestedCatchRelease() {",
        "  const client = await pool.connect();",
        "  try {",
        '    await client.query("BEGIN");',
        '    await client.query("COMMIT");',
        "  } catch (err) {",
        "    try {",
        '      await client.query("ROLLBACK");',
        "    } catch (rollbackErr) {",
        "      client.release(rollbackErr);",
        "      throw err;",
        "    }",
        "    client.release();",
        "    throw err;",
        "  }",
        "  client.release();",
        "}",
        "",
        "export async function safeBranchFinally() {",
        "  const client = await pool.connect();",
        "  let failed = false;",
        "  try {",
        '    await client.query("BEGIN");',
        '    await client.query("COMMIT");',
        "  } catch (err) {",
        "    try {",
        '      await client.query("ROLLBACK");',
        "    } catch {",
        "      failed = true;",
        "    }",
        "    throw err;",
        "  } finally {",
        "    if (failed) {",
        "      client.release(true);",
        "    } else {",
        "      client.release();",
        "    }",
        "  }",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(relPgRollbackAndHealthRule, cwd);
    expect(violations).toEqual([]);
  });

  it("flags Express/Fastify/Hono, NestJS, and Next.js App Router liveness handlers that query DB/Redis, while allowing readiness probes", async () => {
    const cwd = createTempRepo({
      "src/server.ts": [
        "declare const app: any;",
        "declare const router: any;",
        "declare const fastify: any;",
        "declare const pool: any;",
        "declare const redis: any;",
        "declare const db: any;",
        "",
        'app.get("/health", async (_req: any, res: any) => {',
        '  await pool.query("SELECT 1");',
        '  res.json({ status: "ok" });',
        "});",
        'router.get("/healthz", async (_req: any, res: any) => {',
        "  await redis.ping();",
        '  res.send("ok");',
        "});",
        'fastify.get("/livez", async () => {',
        "  const client = await pool.connect();",
        "  client.release();",
        '  return { status: "ok" };',
        "});",
        'app.get("/api/health", async (_req: any, res: any) => {',
        "  await db.select();",
        '  res.json({ ok: true });',
        "});",
        "",
        "// Readiness endpoints MUST be allowed to check DB and Redis:",
        'app.get("/ready", async (_req: any, res: any) => {',
        '  await pool.query("SELECT 1");',
        "  await redis.ping();",
        '  res.json({ status: "ready" });',
        "});",
        'router.get("/readiness", async (_req: any, res: any) => {',
        '  await db.execute("SELECT 1");',
        '  res.send("ready");',
        "});",
        'fastify.get("/readyz", async () => {',
        "  await redis.ping();",
        '  return { ready: true };',
        "});",
        "",
        "// Clean liveness endpoint without DB/Redis:",
        'app.get("/api/livez", (_req: any, res: any) => {',
        '  res.json({ status: "alive", uptime: process.uptime() });',
        "});",
      ].join("\n"),
      "src/health.controller.ts": [
        "declare function Controller(path?: string): ClassDecorator;",
        "declare function Get(path?: string): MethodDecorator;",
        "",
        '@Controller("health")',
        "export class HealthController {",
        "  constructor(private readonly prisma: any) {}",
        "  @Get()",
        "  async liveness() {",
        "    await this.prisma.$queryRaw`SELECT 1`;",
        '    return { status: "ok" };',
        "  }",
        '  @Get("ready")',
        "  async readiness() {",
        "    await this.prisma.$queryRaw`SELECT 1`;",
        '    return { status: "ready" };',
        "  }",
        "}",
        "",
        "@Controller()",
        "export class ProbesController {",
        "  constructor(private readonly redis: any) {}",
        '  @Get("healthz")',
        "  async checkHealthz() {",
        "    await this.redis.ping();",
        '    return "ok";',
        "  }",
        "}",
      ].join("\n"),
      "app/api/health/route.ts": [
        "declare const db: any;",
        "export async function GET() {",
        '  await db.execute("SELECT 1");',
        '  return Response.json({ status: "ok" });',
        "}",
      ].join("\n"),
      "app/livez/route.ts": [
        "declare const redis: any;",
        "export const GET = async () => {",
        "  await redis.ping();",
        '  return new Response("ok");',
        "};",
      ].join("\n"),
      "app/ready/route.ts": [
        "declare const pool: any;",
        "export async function GET() {",
        '  await pool.query("SELECT 1");',
        '  return Response.json({ status: "ready" });',
        "}",
      ].join("\n"),
    });

    const violations = await runRule(relPgRollbackAndHealthRule, cwd);
    expect(violations.every((v) => v.code === "REL-006")).toBe(true);
    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      "app/api/health/route.ts:3",
      "app/livez/route.ts:3",
      "src/health.controller.ts:9",
      "src/health.controller.ts:24",
      "src/server.ts:9",
      "src/server.ts:13",
      "src/server.ts:17",
      "src/server.ts:22",
    ]);
  });
});

describe("PERF-004 (perf-call-stack-spread)", () => {
  it("flags dynamic spreads in Math.min, Math.max, String.fromCharCode, and String.fromCodePoint", async () => {
    const cwd = createTempRepo({
      "src/spread.ts": [
        "export function risky(nums: number[], bytes: Uint8Array, codes: number[]) {",
        "  const a = Math.min(...nums);",
        "  const b = Math.max(0, ...nums);",
        "  const c = String.fromCharCode(...bytes);",
        "  const d = String.fromCodePoint(...codes);",
        "  const e = Math.max(...[1, ...nums]);",
        "  return { a, b, c, d, e };",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfCallStackSpreadRule, cwd);
    expect(violations.every((v) => v.code === "PERF-004")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#perf-004")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([2, 3, 4, 5, 6]);
  });

  it("allows inline array literal spreads, arr.push(...expr), other functions, and test files", async () => {
    const cwd = createTempRepo({
      "src/safe.ts": [
        "export function safe(nums: number[], out: number[]) {",
        "  const a = Math.max(...[1, 2, 3]);",
        "  const b = Math.min(...[4, 5]);",
        "  const c = String.fromCharCode(...[65, 66, 67]);",
        "  const d = String.fromCodePoint(...[0x1f600]);",
        "  out.push(...nums);",
        "  const e = Math.max(1, 2, 3);",
        "  return { a, b, c, d, e };",
        "}",
      ].join("\n"),
      "src/spread.test.ts": [
        "export const x = Math.max(...[1, 2].map((n) => n));",
      ].join("\n"),
    });

    const violations = await runRule(perfCallStackSpreadRule, cwd);
    expect(violations).toEqual([]);
  });
});

describe("PERF-005 (perf-unbounded-cache)", () => {
  it("flags unbounded module-scope Maps/Sets mutated in runtime functions and unbounded *Cache/*Memo/*Seen class fields", async () => {
    const cwd = createTempRepo({
      "src/caches.ts": [
        "const userCache = new Map<string, string>();",
        "const seenTokens = new Set<string>();",
        "",
        "export function remember(id: string, name: string) {",
        "  userCache.set(id, name);",
        "  seenTokens.add(id);",
        "}",
        "",
        "export class ComputeService {",
        "  readonly #resultCache = new Map<string, number>();",
        "  readonly queryMemo = new Map<string, string>();",
        "  private readonly eventsSeen = new Set<string>();",
        "",
        "  run(key: string, val: number) {",
        "    this.#resultCache.set(key, val);",
        "    this.queryMemo.set(key, String(val));",
        "    this.eventsSeen.add(key);",
        "  }",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfUnboundedCacheRule, cwd);
    expect(violations.every((v) => v.code === "PERF-005")).toBe(true);
    expect(violations.every((v) => v.severity === "warn")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#perf-005")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([1, 2, 10, 11, 12]);
  });

  it("allows bounded caches, startup/registration helpers, WeakMap/WeakSet, non-cache class fields, and constructor/register* mutations", async () => {
    const cwd = createTempRepo({
      "src/good-caches.ts": [
        "const boundedBySize = new Map<string, string>();",
        "const boundedByDelete = new Set<string>();",
        "const boundedByClear = new Map<string, number>();",
        "const registryMap = new Map<string, unknown>();",
        "const initSet = new Set<string>();",
        "const topLevelOnly = new Map<string, number>();",
        "const weakCache = new WeakMap<object, string>();",
        "",
        'topLevelOnly.set("a", 1);',
        "",
        "export function registerPlugin(name: string, plugin: unknown) {",
        "  registryMap.set(name, plugin);",
        "}",
        "",
        "export function initDefaults(keys: string[]) {",
        "  keys.forEach((k) => initSet.add(k));",
        "}",
        "",
        "export function setupSchema() {",
        '  registryMap.set("schema", true);',
        "}",
        "",
        "export function defineRoute(id: string) {",
        "  initSet.add(id);",
        "}",
        "",
        "export function record(k: string, v: string, obj: object) {",
        "  if (boundedBySize.size > 100) return;",
        "  boundedBySize.set(k, v);",
        "  boundedByDelete.add(k);",
        "  boundedByDelete.delete(k);",
        "  boundedByClear.set(k, 1);",
        "  boundedByClear.clear();",
        "  weakCache.set(obj, v);",
        "}",
        "",
        "export class SafeService {",
        "  readonly #files = new Map<string, string>();",
        "  readonly seenIds = new Set<string>();",
        "  readonly #boundedCache = new Map<string, number>();",
        "  readonly #ctorOnlyCache = new Map<string, number>();",
        "  readonly #regOnlyCache = new Map<string, number>();",
        "",
        "  constructor() {",
        '    this.#ctorOnlyCache.set("boot", 1);',
        "  }",
        "",
        "  registerHandler(name: string) {",
        "    this.#regOnlyCache.set(name, 1);",
        "  }",
        "",
        "  process(k: string, v: string) {",
        "    this.#files.set(k, v);",
        "    this.seenIds.add(k);",
        "    if (this.#boundedCache.size > 50) this.#boundedCache.clear();",
        "    this.#boundedCache.set(k, 1);",
        "  }",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfUnboundedCacheRule, cwd);
    expect(violations).toEqual([]);
  });
});

describe("PERF-006 (perf-blocking-sync-io)", () => {
  it("flags imported Node sync I/O and crypto in async functions, @Controller/@Injectable methods, and loops", async () => {
    const cwd = createTempRepo({
      "src/service.ts": [
        'import fs, { readFileSync } from "node:fs";',
        'import { execSync } from "node:child_process";',
        'import { pbkdf2Sync } from "crypto";',
        'import * as zlib from "node:zlib";',
        "",
        "declare function Controller(path?: string): ClassDecorator;",
        "declare function Injectable(): ClassDecorator;",
        "",
        "export async function handleRequest(file: string, buf: Buffer) {",
        '  const content = readFileSync(file, "utf8");',
        "  const out = execSync(\"echo ok\");",
        '  const key = pbkdf2Sync("pw", "salt", 1000, 32, "sha256");',
        "  const raw = zlib.gunzipSync(buf, { maxOutputLength: 1024 });",
        "  return { content, out, key, raw };",
        "}",
        "",
        "export function loadAll(files: string[]) {",
        "  for (const f of files) {",
        "    fs.statSync(f);",
        "  }",
        "}",
        "",
        '@Controller("files")',
        "export class FilesController {",
        "  getFile(p: string) {",
        '    return readFileSync(p, "utf8");',
        "  }",
        "}",
        "",
        "@Injectable()",
        "export class CryptoService {",
        "  hash(pw: string) {",
        '    return pbkdf2Sync(pw, "s", 1000, 32, "sha256");',
        "  }",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfBlockingSyncIoRule, cwd);
    expect(violations.every((v) => v.code === "PERF-006")).toBe(true);
    expect(violations.every((v) => v.severity === "error")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#perf-006")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([10, 11, 12, 13, 19, 26, 33]);
  });

  it("exempts shebangs, scripts/, bin/, *.config.*, cli.*, top-level startup, constructors, NestJS lifecycle hooks, *Sync functions, and domain *Sync methods", async () => {
    const cwd = createTempRepo({
      "src/shebang-tool.ts": [
        "#!/usr/bin/env node",
        'import { readFileSync } from "node:fs";',
        "export async function main() {",
        '  return readFileSync("a.txt", "utf8");',
        "}",
      ].join("\n"),
      "scripts/seed.ts": [
        'import { execSync } from "node:child_process";',
        "export async function seed() {",
        '  execSync("psql -f seed.sql");',
        "}",
      ].join("\n"),
      "vite.config.ts": [
        'import { readFileSync } from "node:fs";',
        "export async function load() {",
        '  return readFileSync("cert.pem", "utf8");',
        "}",
      ].join("\n"),
      "src/cli.ts": [
        'import { readFileSync } from "node:fs";',
        "export async function runCli() {",
        '  return readFileSync("package.json", "utf8");',
        "}",
      ].join("\n"),
      "bin/entry.js": [
        'import { existsSync } from "node:fs";',
        "export async function boot() {",
        '  return existsSync("ok");',
        "}",
      ].join("\n"),
      "src/exempt-contexts.ts": [
        'import { readFileSync, existsSync } from "node:fs";',
        "",
        "declare function Injectable(): ClassDecorator;",
        "",
        "// Top-level startup code:",
        'const bootConfig = readFileSync("config.json", "utf8");',
        'for (const p of ["a", "b"]) {',
        "  existsSync(p);",
        "}",
        "",
        "// Explicitly named *Sync helper (even with loop):",
        "export function loadAllSync(paths: string[]) {",
        '  return paths.map((p) => readFileSync(p, "utf8"));',
        "}",
        "export function scanDirSync(paths: string[]) {",
        "  for (const p of paths) {",
        "    existsSync(p);",
        "  }",
        "}",
        "",
        "// Plain sync non-loop helper outside @Controller/@Injectable:",
        "export function readOnce(p: string) {",
        '  return readFileSync(p, "utf8");',
        "}",
        "",
        "// Domain *Sync methods on unrelated objects:",
        "export async function callDomainSync(store: { readFileSync: (k: string) => string }) {",
        '  return store.readFileSync("key");',
        "}",
        "",
        "// Constructor and NestJS startup hooks:",
        "@Injectable()",
        "export class StartupService {",
        "  readonly cert: string;",
        "  constructor() {",
        '    this.cert = readFileSync("cert.pem", "utf8");',
        "  }",
        "  async onModuleInit() {",
        '    return readFileSync("init.json", "utf8");',
        "  }",
        "  onApplicationBootstrap() {",
        '    return existsSync("ready");',
        "  }",
        "}",
        "export { bootConfig };",
      ].join("\n"),
    });

    const violations = await runRule(perfBlockingSyncIoRule, cwd);
    expect(violations).toEqual([]);
  });
});

describe("PERF-007 (perf-unaborted-use-effect)", () => {
  it("flags async useEffect fetches updating React state or dispatch without returning a cleanup function", async () => {
    const cwd = createTempRepo({
      "src/Users.tsx": [
        'import React, { useEffect, useState } from "react";',
        'import axios from "axios";',
        "",
        "export function Users({ orgId, dispatch }: { orgId: string; dispatch: (a: unknown) => void }) {",
        "  const [users, setUsers] = useState<unknown[]>([]);",
        "  const [profile, setProfile] = useState<unknown>(null);",
        "  const [loading, setLoading] = useState(false);",
        "",
        "  useEffect(() => {",
        "    fetch(`/api/orgs/${orgId}/users`)",
        "      .then((res) => res.json())",
        "      .then((data) => setUsers(data));",
        "  }, [orgId]);",
        "",
        "  React.useEffect(() => {",
        "    if (!orgId) return;",
        "    fetch(`/api/orgs/${orgId}/profile`)",
        "      .then((res) => res.json())",
        "      .then(setProfile);",
        "  }, [orgId]);",
        "",
        "  useEffect(() => {",
        "    async function load() {",
        "      setLoading(true);",
        "      try {",
        "        const res = await axios.get(`/api/orgs/${orgId}`);",
        '        dispatch({ type: "LOADED", payload: res.data });',
        "      } finally {",
        "        setLoading(false);",
        "      }",
        "    }",
        "    void load();",
        "  }, [orgId, dispatch]);",
        "",
        "  useEffect(() => {",
        "    (async () => {",
        "      setUsers(await (await fetch('/api/all')).json());",
        "    })();",
        "  }, []);",
        "",
        "  return <div>{String(loading)}{String(users.length)}{String(profile)}</div>;",
        "}",
      ].join("\n"),
      "src/useFetchHook.ts": [
        'import { useEffect, useState } from "react";',
        "",
        "export function useItems() {",
        "  const [items, setItems] = useState<string[]>([]);",
        "  useEffect(() => {",
        '    fetch("/api/items").then((r) => r.json()).then(setItems);',
        "  }, []);",
        "  return items;",
        "}",
      ].join("\n"),
    });

    const violations = await runRule(perfUnabortedUseEffectRule, cwd);
    expect(violations.every((v) => v.code === "PERF-007")).toBe(true);
    expect(violations.every((v) => v.severity === "warn")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#perf-007")).toBe(true);
    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      "src/useFetchHook.ts:5",
      "src/Users.tsx:9",
      "src/Users.tsx:15",
      "src/Users.tsx:22",
      "src/Users.tsx:35",
    ]);
  });

  it("allows useEffect with cleanup/abort, non-async effects, fire-and-forget effects, pre-await-only setters, timer calls, and non-React files", async () => {
    const cwd = createTempRepo({
      "src/SafeUsers.tsx": [
        'import { useEffect, useState } from "react";',
        "",
        "export function SafeUsers({ id }: { id: string }) {",
        "  const [data, setData] = useState<unknown>(null);",
        "  const [count, setCount] = useState(0);",
        "  const [loading, setLoading] = useState(false);",
        "",
        "  // Clean: AbortController cleanup returned",
        "  useEffect(() => {",
        "    const controller = new AbortController();",
        "    fetch(`/api/${id}`, { signal: controller.signal })",
        "      .then((r) => r.json())",
        "      .then(setData);",
        "    return () => controller.abort();",
        "  }, [id]);",
        "",
        "  // Clean: cancelled flag cleanup returned",
        "  useEffect(() => {",
        "    let cancelled = false;",
        "    async function run() {",
        "      const res = await fetch(`/api/${id}`);",
        "      const json = await res.json();",
        "      if (!cancelled) setData(json);",
        "    }",
        "    void run();",
        "    return () => {",
        "      cancelled = true;",
        "    };",
        "  }, [id]);",
        "",
        "  // Clean: synchronous effect with no async operation",
        "  useEffect(() => {",
        "    setCount(1);",
        "  }, []);",
        "",
        "  // Clean: fire-and-forget ping with no state update",
        "  useEffect(() => {",
        '    void fetch("/api/ping");',
        "  }, []);",
        "",
        "  // Clean: setter only BEFORE await, none after async boundary",
        "  useEffect(() => {",
        "    async function ping() {",
        "      setLoading(true);",
        '      await fetch("/api/ping");',
        "    }",
        "    void ping();",
        "  }, []);",
        "",
        "  // Clean: setTimeout is not a React state setter",
        "  useEffect(() => {",
        "    async function schedule() {",
        '      await fetch("/api/ping");',
        '      setTimeout(() => console.log("done"), 10);',
        "    }",
        "    void schedule();",
        "  }, []);",
        "",
        "  return <div>{String(data)}{count}{String(loading)}</div>;",
        "}",
      ].join("\n"),
      "src/non-react.ts": [
        "declare function useEffect(fn: () => void, deps: unknown[]): void;",
        "declare function setData(v: unknown): void;",
        "useEffect(() => {",
        '  fetch("/api").then((r) => r.json()).then(setData);',
        "}, []);",
      ].join("\n"),
    });

    const violations = await runRule(perfUnabortedUseEffectRule, cwd);
    expect(violations).toEqual([]);
  });
});
