import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { RedChalkError } from "../src/core/errors.ts";
import { pgDestructiveGuardRule } from "../src/rules/static/pg-destructive-guard.ts";
import { pgFinancialAndSkipLockedRule } from "../src/rules/static/pg-financial-and-skip-locked.ts";
import { pwaSwSafetyRule } from "../src/rules/static/pwa-sw-safety.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-pg-pwa-"));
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

describe("PG-001 (pg-destructive-guard)", () => {
  it("flags DROP TABLE/COLUMN/SCHEMA/DATABASE, TRUNCATE, and unfiltered DELETE including inside DO $$", async () => {
    const cwd = createTempProject({
      "migrations/001_destructive.sql": [
        "DROP TABLE legacy_orders;",
        "ALTER TABLE users DROP COLUMN middle_name;",
        "TRUNCATE audit_logs;",
        "DROP SCHEMA old_analytics;",
        "DROP DATABASE old_app;",
        "DELETE FROM sessions;",
        "DO $$",
        "BEGIN",
        "  DROP TABLE IF EXISTS temp_backup;",
        "  DELETE FROM orphaned_rows;",
        "END $$;",
      ].join("\n"),
      // Rollback files must be excluded!
      "migrations/001_destructive.down.sql": [
        "DROP TABLE orders;",
        "TRUNCATE users;",
        "DELETE FROM sessions;",
      ].join("\n"),
      "migrations/rollback/002_revert.sql": "DROP TABLE invoices;\n",
    });

    const violations = await pgDestructiveGuardRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(8);
    expect(violations.every((v) => v.code === "PG-001")).toBe(true);
    expect(violations.every((v) => v.file === "migrations/001_destructive.sql")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#pg-001")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([1, 2, 3, 4, 5, 6, 9, 10]);
    expect(violations[0]?.fix).toContain("red-chalk-allow-destructive");
    expect(pgDestructiveGuardRule.examples.lang).toBe("sql");
  });

  it("exempts TEMP tables in same migration, valid allow comments, filtered DELETE, and non-column drops", async () => {
    const cwd = createTempProject({
      "migrations/002_safe.sql": [
        "CREATE TEMP TABLE staging_ids (id uuid);",
        "TRUNCATE staging_ids;",
        "DELETE FROM staging_ids;",
        "DROP TABLE staging_ids;",
        "",
        "-- red-chalk-allow-destructive: legacy table drained and archived",
        "DROP TABLE legacy_archive;",
        "",
        "DELETE FROM sessions WHERE expires_at < now();",
        "ALTER TABLE users DROP CONSTRAINT users_old_check;",
        "ALTER TABLE users ALTER COLUMN bio DROP NOT NULL;",
      ].join("\n"),
      "migrations/003_unjustified_comment.sql": [
        "-- red-chalk-allow-destructive:   ",
        "DROP TABLE unguarded;",
        "",
        "DROP TABLE other_schema.staging_ids;",
      ].join("\n"),
    });

    const violations = await pgDestructiveGuardRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(2);
    expect(violations.map((v) => [v.file, v.line])).toEqual([
      ["migrations/003_unjustified_comment.sql", 2],
      ["migrations/003_unjustified_comment.sql", 4],
    ]);
  });

  it("skips when database.dialect is mysql or sqlite", async () => {
    const cwd = createTempProject({
      "migrations/001.sql": "DROP TABLE legacy;\n",
    });

    for (const dialect of ["mysql", "sqlite"] as const) {
      const violations = await pgDestructiveGuardRule.run({
        cwd,
        config: {
          ...DEFAULT_CONFIG,
          database: { ...DEFAULT_CONFIG.database, dialect },
        },
        changedOnly: false,
        severity: "error",
      });
      expect(violations).toEqual([]);
    }
  });
});

describe("PG-005 (pg-financial-and-skip-locked)", () => {
  it("flags floating-point monetary columns and excludes non-monetary *_rate / total_* and rollback SQL", async () => {
    const cwd = createTempProject({
      "migrations/001_schema.sql": [
        "CREATE TABLE invoices (",
        "  id bigint PRIMARY KEY,",
        "  amount double precision NOT NULL,",
        "  unit_price float NOT NULL,",
        "  fee_usd real NOT NULL,",
        "  error_rate double precision,",
        "  sample_rate float4,",
        "  total_items float8,",
        "  settled_total numeric(12, 2) NOT NULL,",
        "  settled_balance numeric(12, 2) NOT NULL",
        ");",
        "ALTER TABLE invoices ADD COLUMN refund_amount float8;",
        "ALTER TABLE invoices ALTER COLUMN settled_balance TYPE float4;",
        "ALTER TABLE invoices ALTER COLUMN settled_total TYPE float4;",
      ].join("\n"),
      "migrations/001_schema.down.sql": [
        "CREATE TABLE bad_rollback (amount double precision);",
      ].join("\n"),
    });

    const violations = await pgFinancialAndSkipLockedRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(5);
    expect(violations.every((v) => v.code === "PG-005")).toBe(true);
    expect(violations.every((v) => v.file === "migrations/001_schema.sql")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#pg-005")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([3, 4, 5, 12, 13]);
    expect(violations[0]?.fix).toContain("NUMERIC");
    expect(pgFinancialAndSkipLockedRule.examples.lang).toBe("sql");
  });

  it("supports custom database.financialColumnPattern", async () => {
    const cwd = createTempProject({
      "migrations/001_custom.sql": [
        "CREATE TABLE ledger (id bigint, custom_money_val real);",
      ].join("\n"),
    });

    const violations = await pgFinancialAndSkipLockedRule.run({
      cwd,
      config: {
        ...DEFAULT_CONFIG,
        database: {
          ...DEFAULT_CONFIG.database,
          financialColumnPattern: "^custom_money_",
        },
      },
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "PG-005",
      file: "migrations/001_custom.sql",
      line: 1,
    });
  });

  it("rejects unsafe ReDoS or oversized financialColumnPattern with RedChalkError for programmatic callers", async () => {
    const cwd = createTempProject({
      "migrations/001_init.sql": "CREATE TABLE ledger (amount float);\n",
    });

    expect(() =>
      pgFinancialAndSkipLockedRule.run({
        cwd,
        config: {
          ...DEFAULT_CONFIG,
          database: {
            ...DEFAULT_CONFIG.database,
            financialColumnPattern: "(a+)+$",
          },
        },
        changedOnly: false,
        severity: "error",
      }),
    ).toThrow(RedChalkError);
  });

  it("flags FOR [NO KEY] UPDATE SKIP LOCKED combined with monotonic cursor predicates in SQL and non-test TS/JS", async () => {
    const cwd = createTempProject({
      "migrations/002_outbox.sql": [
        "SELECT id, payload FROM outbox WHERE id > $1 ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED;",
        "SELECT seq FROM events WHERE seq >= $1 FOR NO KEY UPDATE SKIP LOCKED;",
        "SELECT id FROM outbox WHERE status = 'pending' ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED;",
      ].join("\n"),
      "src/worker.ts": [
        "export async function poll(db: { query: (sql: string, params?: unknown[]) => Promise<unknown> }, lastId: number) {",
        '  await db.query("SELECT id FROM jobs WHERE id > $1 LIMIT 10 FOR UPDATE SKIP LOCKED", [lastId]);',
        "  await db.query(`SELECT cursor FROM stream WHERE cursor > ${lastId} FOR NO KEY UPDATE SKIP LOCKED`);",
        '  await db.query("SELECT id FROM jobs WHERE status = \'ready\' FOR UPDATE SKIP LOCKED");',
        '  await db.query("SELECT id FROM jobs WHERE id > 0 FOR UPDATE SKIP LOCKED");',
        "}",
      ].join("\n"),
      "src/worker.test.ts": [
        'const q = "SELECT id FROM jobs WHERE id > $1 FOR UPDATE SKIP LOCKED";',
        "void q;",
      ].join("\n"),
    });

    const violations = await pgFinancialAndSkipLockedRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.code === "PG-005")).toBe(true);
    expect(violations.map((v) => [v.file, v.line])).toEqual([
      ["migrations/002_outbox.sql", 1],
      ["migrations/002_outbox.sql", 2],
      ["src/worker.ts", 2],
      ["src/worker.ts", 3],
    ]);
    expect(violations[0]?.fix).toContain("SKIP LOCKED");
  });

  it("skips when database.dialect is mysql or sqlite", async () => {
    const cwd = createTempProject({
      "migrations/001.sql": "CREATE TABLE t (amount float);\n",
      "src/q.ts": 'export const q = "SELECT id FROM t WHERE id > $1 FOR UPDATE SKIP LOCKED";\n',
    });

    const violations = await pgFinancialAndSkipLockedRule.run({
      cwd,
      config: {
        ...DEFAULT_CONFIG,
        database: { ...DEFAULT_CONFIG.database, dialect: "sqlite" },
      },
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });
});

describe("PWA-002 (pwa-sw-safety)", () => {
  it("flags blind skipWaiting() in install, unguarded cache.put/cache.add in fetch, and missing caches.delete in activate", async () => {
    const cwd = createTempProject({
      "public/sw.js": [
        'self.addEventListener("install", () => {',
        "  self.skipWaiting();",
        "});",
        'self.addEventListener("fetch", (event) => {',
        "  event.respondWith((async () => {",
        '    const cache = await caches.open("v1");',
        "    const res = await fetch(event.request);",
        "    await cache.put(event.request, res.clone());",
        "    await cache.add(event.request);",
        "    return res;",
        "  })());",
        "});",
      ].join("\n"),
    });

    const violations = await pwaSwSafetyRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.code === "PWA-002")).toBe(true);
    expect(violations.every((v) => v.file === "public/sw.js")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#pwa-002")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([2, 6, 8, 9]);
    expect(violations[0]?.message).toContain("skipWaiting()");
    expect(violations[0]?.fix).toContain("skipWaiting()");
    expect(violations[0]?.fix).toContain("message");
    expect(violations[1]?.message).toContain("caches.delete");
    expect(violations[1]?.fix).toContain("caches.delete");
    expect(violations[2]?.message).toContain("/api/");
    expect(violations[2]?.message).toContain("Cache-Control");
    expect(violations[2]?.message).toContain("Authorization");
    expect(violations[2]?.message).toContain("Set-Cookie");
    expect(violations[2]?.fix).toContain("apiPathPrefix");
    expect(violations[2]?.fix).toContain("Cache-Control");
    expect(violations[2]?.fix).toContain("Authorization");
    expect(violations[2]?.fix).toContain("Set-Cookie");
    expect(violations[3]?.fix).toContain("apiPathPrefix");
    expect(violations[3]?.fix).toContain("Cache-Control");
  });

  it("passes on safe Service Worker with message-gated skipWaiting, fetch guards (incl. helper fn), and activate caches.delete", async () => {
    const cwd = createTempProject({
      "public/sw.js": [
        'const CACHE_NAME = "app-v2";',
        'self.addEventListener("message", (event) => {',
        '  if (event.data?.type === "SKIP_WAITING") {',
        "    self.skipWaiting();",
        "  }",
        "});",
        'self.addEventListener("activate", (event) => {',
        "  event.waitUntil(",
        "    caches.keys().then((keys) =>",
        "      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),",
        "    ),",
        "  );",
        "});",
        "function isCacheable(request, response) {",
        "  const url = new URL(request.url);",
        '  if (url.pathname.startsWith("/api/")) return false;',
        '  if (request.headers.get("Authorization")) return false;',
        '  if (response.headers.has("Set-Cookie")) return false;',
        '  const cc = (response.headers.get("Cache-Control") || "").toLowerCase();',
        '  if (cc.includes("no-store") || cc.includes("private")) return false;',
        "  return response.ok;",
        "}",
        'self.addEventListener("fetch", (event) => {',
        "  event.respondWith((async () => {",
        "    const res = await fetch(event.request);",
        "    if (isCacheable(event.request, res)) {",
        "      const cache = await caches.open(CACHE_NAME);",
        "      await cache.put(event.request, res.clone());",
        "    }",
        "    return res;",
        "  })());",
        "});",
      ].join("\n"),
    });

    const violations = await pwaSwSafetyRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });

  it("ignores non-SW sw.ts helper files during auto-detection and honors custom pwa.swPath & apiPathPrefix", async () => {
    const cwd = createTempProject({
      "src/utils/sw.ts": "export const add = (a: number, b: number) => a + b;\n",
      "custom/worker.js": [
        'self.addEventListener("activate", (event) => {',
        "  event.waitUntil(caches.delete('old'));",
        "});",
        'self.addEventListener("fetch", (event) => {',
        '  if (new URL(event.request.url).pathname.startsWith("/api/")) return;',
        '  if (event.request.headers.get("Authorization")) return;',
        "  event.respondWith((async () => {",
        "    const res = await fetch(event.request);",
        '    const cc = res.headers.get("Cache-Control") || "";',
        '    if (cc.includes("no-store") || cc.includes("private") || res.headers.has("Set-Cookie")) return res;',
        '    const cache = await caches.open("v1");',
        "    await cache.put(event.request, res.clone());",
        "    return res;",
        "  })());",
        "});",
      ].join("\n"),
    });

    // Without custom swPath, helper sw.ts is ignored -> 0 violations
    const autoViolations = await pwaSwSafetyRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });
    expect(autoViolations).toEqual([]);

    // With custom swPath and apiPathPrefix "/graphql/", the "/api/" guard is insufficient!
    const customViolations = await pwaSwSafetyRule.run({
      cwd,
      config: {
        ...DEFAULT_CONFIG,
        pwa: {
          enabled: true,
          swPath: "custom/worker.js",
          apiPathPrefix: "/graphql/",
        },
      },
      changedOnly: false,
      severity: "error",
    });
    expect(customViolations).toHaveLength(1);
    expect(customViolations[0]).toMatchObject({
      code: "PWA-002",
      file: "custom/worker.js",
      line: 12,
    });
    expect(customViolations[0]?.message).toContain("/graphql/");
  });

  it("returns no violations when pwa.enabled is false", async () => {
    const cwd = createTempProject({
      "public/sw.js": 'self.addEventListener("install", () => { self.skipWaiting(); });\n',
    });

    const violations = await pwaSwSafetyRule.run({
      cwd,
      config: { ...DEFAULT_CONFIG, pwa: { enabled: false } },
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });

  it("ignores escaping pwa.swPath traversal and symlinks outside cwd", async () => {
    const outsideDir = createTempProject({
      "outside-sw.js": 'self.addEventListener("install", () => { self.skipWaiting(); });\n',
    });
    const cwd = createTempProject({
      "public/index.html": "<!doctype html><html></html>\n",
    });
    const outsideSw = path.join(outsideDir, "outside-sw.js");
    const relOutsideSw = path.relative(cwd, outsideSw);
    const symlinkSw = path.join(cwd, "public/escape-sw.js");
    symlinkSync(outsideSw, symlinkSw);

    for (const swPath of [relOutsideSw, "public/escape-sw.js"]) {
      const violations = await pwaSwSafetyRule.run({
        cwd,
        config: {
          ...DEFAULT_CONFIG,
          pwa: { enabled: true, swPath },
        },
        changedOnly: false,
        severity: "error",
      });

      expect(violations).toEqual([]);
    }
  });
});
