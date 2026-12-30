import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { replayPostgresMigrations } from "../src/core/sql.ts";
import type { ResolvedRedChalkConfig, RuleContext } from "../src/core/types.ts";
import { pgRlsCoverageRule } from "../src/rules/arch/pg-rls-coverage.ts";
import { pgRlsPredicateSafetyRule } from "../src/rules/arch/pg-rls-predicate-safety.ts";
import {
  pgFinancialAndSkipLockedRule,
  scanPgFinancialAndSkipLockedSql,
} from "../src/rules/static/pg-financial-and-skip-locked.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-pg-wave1-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

function makeContext(
  cwd: string,
  overrides: {
    config?: Partial<ResolvedRedChalkConfig>;
    changedOnly?: boolean;
    changedFiles?: readonly string[];
    severity?: "error" | "warn";
  } = {},
): RuleContext {
  return {
    cwd,
    config: {
      ...DEFAULT_CONFIG,
      ...overrides.config,
    },
    changedOnly: overrides.changedOnly ?? false,
    ...(overrides.changedFiles !== undefined
      ? { changedFiles: overrides.changedFiles }
      : {}),
    severity: overrides.severity ?? "error",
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

describe("replayPostgresMigrations — policies, ALTER POLICY, and dynamic DO $$ loops", () => {
  it("captures CREATE POLICY USING/WITH CHECK predicates, updates them on ALTER POLICY, renames, and removes on DROP POLICY", () => {
    const state = replayPostgresMigrations([
      {
        file: "migrations/001_init.sql",
        content: [
          "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "ALTER TABLE orders ENABLE ROW LEVEL SECURITY;",
          "CREATE POLICY orders_iso ON orders",
          "  AS PERMISSIVE FOR ALL TO app_user",
          "  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)",
          "  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);",
        ].join("\n"),
      },
      {
        file: "migrations/002_alter.sql",
        content: [
          "ALTER POLICY orders_iso ON orders RENAME TO orders_tenant_isolation;",
          "ALTER POLICY orders_tenant_isolation ON orders",
          "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
        ].join("\n"),
      },
    ]);

    const orders = state.tables.get("public.orders");
    expect(orders).toBeDefined();
    expect(orders?.policies.has("orders_iso")).toBe(false);

    const policy = orders?.policies.get("orders_tenant_isolation");
    expect(policy).toBeDefined();
    expect(policy?.file).toBe("migrations/002_alter.sql");
    expect(policy?.line).toBe(2);
    expect(policy?.usingRaw).toContain("SELECT nullif(current_setting('app.tenant_id', true), '')::uuid");
    expect(policy?.usingTokens?.some((t) => t.kind === "word" && t.value === "select")).toBe(true);
    expect(policy?.usingFile).toBe("migrations/002_alter.sql");
    // WITH CHECK from 001 is preserved when ALTER POLICY only updates USING
    expect(policy?.withCheckRaw).toContain("current_setting('app.tenant_id', true)::uuid");
    expect(policy?.withCheckFile).toBe("migrations/001_init.sql");

    // DROP POLICY removes renamed policy
    const afterDrop = replayPostgresMigrations([
      {
        file: "migrations/001_init.sql",
        content: [
          "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "CREATE POLICY orders_iso ON orders USING (true);",
          "DROP POLICY orders_iso ON orders;",
        ].join("\n"),
      },
    ]);
    expect(afterDrop.tables.get("public.orders")?.policies.size).toBe(0);
  });

  it("expands DO $$ FOREACH ... IN ARRAY ARRAY[...] EXECUTE format(...) for RLS and policies", () => {
    const state = replayPostgresMigrations([
      {
        file: "migrations/001_tables.sql",
        content: [
          "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "CREATE TABLE unrelated (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        ].join("\n"),
      },
      {
        file: "migrations/002_dynamic_rls.sql",
        content: [
          "DO $$",
          "DECLARE",
          "  t text;",
          "BEGIN",
          "  FOREACH t IN ARRAY ARRAY['orders', 'invoices'] LOOP",
          "    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);",
          "    EXECUTE format(",
          "      'CREATE POLICY %I_tenant_iso ON %I USING (tenant_id = (SELECT nullif(current_setting(''app.tenant_id'', true), '''')::uuid))',",
          "      t, t",
          "    );",
          "  END LOOP;",
          "END $$;",
        ].join("\n"),
      },
    ]);

    const orders = state.tables.get("public.orders");
    const invoices = state.tables.get("public.invoices");
    const unrelated = state.tables.get("public.unrelated");

    expect(orders?.rlsEnabled).toBe(true);
    expect(invoices?.rlsEnabled).toBe(true);
    expect(unrelated?.rlsEnabled).toBe(false);

    expect(orders?.policies.get("orders_tenant_iso")?.usingRaw).toBe(
      "tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid)",
    );
    expect(invoices?.policies.get("invoices_tenant_iso")?.usingRaw).toBe(
      "tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid)",
    );
    expect(orders?.policies.get("orders_tenant_iso")?.line).toBe(8);
    expect(unrelated?.policies.size).toBe(0);
  });

  it("expands FOR ... IN SELECT unnest(...), VALUES (...), and pg_tables catalog queries", () => {
    const state = replayPostgresMigrations([
      {
        file: "migrations/001_init.sql",
        content: [
          "CREATE TABLE alpha (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "CREATE TABLE beta (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "CREATE TABLE gamma (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "CREATE TABLE delta (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
          "DO $$",
          "DECLARE",
          "  r record;",
          "  t text;",
          "BEGIN",
          "  FOR t IN SELECT unnest(ARRAY['alpha', 'beta']) LOOP",
          "    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);",
          "    EXECUTE format('CREATE POLICY %I_p ON %I USING (true)', t, t);",
          "  END LOOP;",
          "  FOR r IN VALUES ('gamma') LOOP",
          "    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', r.column1);",
          "    EXECUTE format('CREATE POLICY %I_p ON %I USING (true)', r.column1, r.column1);",
          "  END LOOP;",
          "  FOR r IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('delta') LOOP",
          "    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', r.schemaname, r.tablename);",
          "    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', r.schemaname, r.tablename);",
          "    EXECUTE format('CREATE POLICY tenant_iso ON %I.%I USING (true)', r.schemaname, r.tablename);",
          "  END LOOP;",
          "END $$;",
        ].join("\n"),
      },
    ]);

    for (const name of ["public.alpha", "public.beta", "public.gamma", "public.delta"]) {
      const tbl = state.tables.get(name);
      expect(tbl?.rlsEnabled).toBe(true);
      expect(tbl?.policies.size).toBe(1);
    }
    expect(state.tables.get("public.delta")?.rlsForced).toBe(true);
    expect(state.tables.get("public.alpha")?.rlsForced).toBe(false);
  });
});

describe("PG-004 Wave 1 upgrades (rlsForcePolicy, dynamic DO $$ coverage, safe examples.good)", () => {
  it("enforces database.rlsForcePolicy: 'no-force' (allows default unforced, flags FORCE ROW LEVEL SECURITY)", async () => {
    const cwd = createTempProject({
      "migrations/001_schema.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "ALTER TABLE orders ENABLE ROW LEVEL SECURITY;",
        "CREATE POLICY orders_iso ON orders",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
        "",
        "CREATE TABLE forced_invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "ALTER TABLE forced_invoices ENABLE ROW LEVEL SECURITY;",
        "ALTER TABLE forced_invoices FORCE ROW LEVEL SECURITY;",
        "CREATE POLICY inv_iso ON forced_invoices",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
      ].join("\n"),
    });

    const violations = await pgRlsCoverageRule.run(
      makeContext(cwd, {
        config: { database: { rlsForcePolicy: "no-force" } },
      }),
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "PG-004",
      file: "migrations/001_schema.sql",
      line: 6,
    });
    expect(violations[0]?.message).toContain("`public.forced_invoices`");
    expect(violations[0]?.message).toContain("FORCE ROW LEVEL SECURITY");
    expect(violations[0]?.fix).toContain("NO FORCE ROW LEVEL SECURITY");
  });

  it("enforces database.rlsForcePolicy: 'force' (flags unforced tables, passes tables with FORCE)", async () => {
    const cwd = createTempProject({
      "migrations/001_schema.sql": [
        "CREATE TABLE unforced_orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "ALTER TABLE unforced_orders ENABLE ROW LEVEL SECURITY;",
        "CREATE POLICY orders_iso ON unforced_orders",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
        "",
        "CREATE TABLE forced_invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "ALTER TABLE forced_invoices ENABLE ROW LEVEL SECURITY;",
        "ALTER TABLE forced_invoices FORCE ROW LEVEL SECURITY;",
        "CREATE POLICY inv_iso ON forced_invoices",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
      ].join("\n"),
    });

    const violations = await pgRlsCoverageRule.run(
      makeContext(cwd, {
        config: { database: { rlsForcePolicy: "force" } },
      }),
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "PG-004",
      file: "migrations/001_schema.sql",
      line: 1,
    });
    expect(violations[0]?.message).toContain("`public.unforced_orders`");
    expect(violations[0]?.fix).toContain("FORCE ROW LEVEL SECURITY");
  });

  it("accepts DO $$ EXECUTE format(...) loops for RLS and policy coverage", async () => {
    const cwd = createTempProject({
      "migrations/001_tables.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
      ].join("\n"),
      "migrations/002_rls.sql": [
        "DO $$",
        "DECLARE t text;",
        "BEGIN",
        "  FOREACH t IN ARRAY ARRAY['orders', 'invoices'] LOOP",
        "    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);",
        "    EXECUTE format('CREATE POLICY %I_iso ON %I USING (tenant_id = (SELECT nullif(current_setting(''app.tenant_id'', true), '''')::uuid))', t, t);",
        "  END LOOP;",
        "END $$;",
      ].join("\n"),
    });

    expect(await pgRlsCoverageRule.run(makeContext(cwd))).toEqual([]);
    expect(await pgRlsPredicateSafetyRule.run(makeContext(cwd))).toEqual([]);
  });

  it("PG-004 examples.good passes BOTH PG-004 and PG-006", async () => {
    const cwd = createTempProject({
      "migrations/001_good.sql": pgRlsCoverageRule.examples.good,
    });

    expect(pgRlsCoverageRule.configKeys).toContain("database.rlsForcePolicy");
    expect(await pgRlsCoverageRule.run(makeContext(cwd))).toEqual([]);
    expect(await pgRlsPredicateSafetyRule.run(makeContext(cwd))).toEqual([]);
  });
});

describe("PG-005 Wave 1 upgrades (database.financialColumnIgnore)", () => {
  it("ignores bare, table-qualified, and schema-qualified columns while still flagging unignored financial floats", async () => {
    const cwd = createTempProject({
      "migrations/001_trades.sql": [
        "CREATE TABLE trades (",
        "  id bigint PRIMARY KEY,",
        "  entry_price double precision NOT NULL,",
        "  close_price real NOT NULL,",
        "  amount double precision NOT NULL",
        ");",
        "CREATE TABLE invoices (",
        "  id bigint PRIMARY KEY,",
        "  entry_price float8 NOT NULL,",
        "  close_price double precision NOT NULL,",
        "  unit_price float4 NOT NULL",
        ");",
        "CREATE TABLE billing.settlements (",
        "  id bigint PRIMARY KEY,",
        "  settlement_fee double precision NOT NULL,",
        "  payout_amount real NOT NULL",
        ");",
        "ALTER TABLE trades ADD COLUMN exit_price double precision;",
        "ALTER TABLE trades ALTER COLUMN entry_price TYPE real;",
      ].join("\n"),
    });

    const violations = await pgFinancialAndSkipLockedRule.run(
      makeContext(cwd, {
        config: {
          database: {
            financialColumnIgnore: [
              "close_price", // bare: ignored on both trades and invoices
              "TRADES.entry_price", // table-qualified (case-insensitive): ignored on trades, NOT on invoices
              "billing.settlements.settlement_fee", // schema+table-qualified
              '"trades"."exit_price"', // quoted table-qualified on ALTER TABLE ADD
            ],
          },
        },
      }),
    );

    expect(pgFinancialAndSkipLockedRule.configKeys).toContain(
      "database.financialColumnIgnore",
    );
    expect(violations).toHaveLength(4);
    expect(violations.map((v) => v.line)).toEqual([5, 9, 11, 16]);
    expect(violations.map((v) => v.message)).toEqual([
      expect.stringContaining("`amount`"),
      expect.stringContaining("`entry_price`"),
      expect.stringContaining("`unit_price`"),
      expect.stringContaining("`payout_amount`"),
    ]);

    // Direct helper signature remains backwards-compatible with optional 5th param
    const withoutIgnore = scanPgFinancialAndSkipLockedSql(
      "CREATE TABLE trades (entry_price double precision, amount float8);",
      "migrations/001.sql",
      "error",
    );
    expect(withoutIgnore).toHaveLength(2);

    const withIgnore = scanPgFinancialAndSkipLockedSql(
      "CREATE TABLE trades (entry_price double precision, amount float8);",
      "migrations/001.sql",
      "error",
      undefined,
      ["trades.entry_price"],
    );
    expect(withIgnore).toHaveLength(1);
    expect(withIgnore[0]?.message).toContain("`amount`");
  });
});

describe("PG-006 (pg-rls-predicate-safety)", () => {
  it("flags bare current_setting(), unguarded ::uuid / CAST(... AS uuid), ((SELECT ...))::uuid, and WITH CHECK predicates", async () => {
    const cwd = createTempProject({
      "migrations/001_bad_policies.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, org_slug text);",
        "CREATE POLICY p_bare_text ON orders",
        "  USING (org_slug = current_setting('app.org_slug', true));",
        "CREATE POLICY p_bare_uuid ON orders",
        "  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);",
        "CREATE POLICY p_select_uuid_no_nullif ON orders",
        "  USING (tenant_id = (SELECT current_setting('app.tenant_id', true))::uuid);",
        "CREATE POLICY p_double_paren_select_uuid ON orders",
        "  USING (tenant_id = ((SELECT current_setting('app.tenant_id', true)))::uuid);",
        "CREATE POLICY p_cast_as_uuid ON orders",
        "  USING (tenant_id = (SELECT CAST(current_setting('app.tenant_id', true) AS uuid)));",
        "CREATE POLICY p_with_check_bad ON orders",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid))",
        "  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);",
      ].join("\n"),
    });

    const violations = await pgRlsPredicateSafetyRule.run(makeContext(cwd));

    expect(pgRlsPredicateSafetyRule.code).toBe("PG-006");
    expect(pgRlsPredicateSafetyRule.tier).toBe("arch");
    expect(pgRlsPredicateSafetyRule.docsUrl).toBe("docs/rules.md#pg-006");
    expect(violations.every((v) => v.code === "PG-006")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#pg-006")).toBe(true);

    // Line 3: InitPlan only (1)
    // Line 5: InitPlan + unsafe ::uuid (2)
    // Line 7: unsafe ::uuid only (1)
    // Line 9: unsafe ::uuid only (1)
    // Line 11: unsafe CAST AS uuid only (1)
    // Line 14: WITH CHECK InitPlan + unsafe ::uuid (2)
    expect(violations).toHaveLength(8);
    expect(violations.map((v) => v.line)).toEqual([3, 5, 5, 7, 9, 11, 14, 14]);
    expect(violations[0]?.message).toContain("InitPlan");
    expect(violations[3]?.message).toContain("22P02");
    expect(violations[6]?.message).toContain("WITH CHECK");
  });

  it("accepts safe InitPlan + nullif patterns, regex/empty-string guarded CASE, non-uuid text comparisons, and EXISTS subqueries", async () => {
    const cwd = createTempProject({
      "migrations/001_safe_policies.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, org_slug text);",
        "CREATE TABLE memberships (user_id uuid, tenant_id uuid);",
        "CREATE POLICY p_nullif_inside ON orders",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid))",
        "  WITH CHECK (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
        "CREATE POLICY p_nullif_outside_cast ON orders",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), ''))::uuid);",
        "CREATE POLICY p_nullif_trim ON orders",
        "  USING (tenant_id = (SELECT NULLIF(trim(current_setting('app.tenant_id', true)), '')::uuid));",
        "CREATE POLICY p_regex_case ON orders",
        "  USING (tenant_id = (SELECT CASE WHEN current_setting('app.tenant_id', true) ~ '^[0-9a-f-]{36}$' THEN current_setting('app.tenant_id', true)::uuid END));",
        "CREATE POLICY p_nonempty_case ON orders",
        "  USING (tenant_id = (SELECT CASE WHEN current_setting('app.tenant_id', true) IS NOT NULL AND current_setting('app.tenant_id', true) <> '' THEN current_setting('app.tenant_id', true)::uuid END));",
        "CREATE POLICY p_text_compare ON orders",
        "  USING (org_slug = (SELECT current_setting('app.org_slug', true)));",
        "CREATE POLICY p_exists_subquery ON orders",
        "  USING (EXISTS (SELECT 1 FROM memberships m WHERE m.tenant_id = orders.tenant_id AND m.user_id = nullif(current_setting('app.user_id', true), '')::uuid));",
      ].join("\n"),
    });

    const violations = await pgRlsPredicateSafetyRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("tracks ALTER POLICY fixes and regressions across migrations and skips .down.sql", async () => {
    const cwd = createTempProject({
      "migrations/001_bad.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "CREATE POLICY orders_iso ON orders",
        "  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);",
      ].join("\n"),
      "migrations/002_fix.sql": [
        "ALTER POLICY orders_iso ON orders",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
      ].join("\n"),
      "migrations/002_fix.down.sql": [
        "ALTER POLICY orders_iso ON orders",
        "  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);",
      ].join("\n"),
    });

    expect(await pgRlsPredicateSafetyRule.run(makeContext(cwd))).toEqual([]);

    // Now test a regression introduced via ALTER POLICY
    const cwdRegressed = createTempProject({
      "migrations/001_good.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "CREATE POLICY orders_iso ON orders",
        "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
      ].join("\n"),
      "migrations/002_regress.sql": [
        "ALTER POLICY orders_iso ON orders",
        "  USING (tenant_id = (SELECT current_setting('app.tenant_id', true))::uuid);",
      ].join("\n"),
    });

    const regressedViolations = await pgRlsPredicateSafetyRule.run(
      makeContext(cwdRegressed),
    );
    expect(regressedViolations).toHaveLength(1);
    expect(regressedViolations[0]).toMatchObject({
      code: "PG-006",
      file: "migrations/002_regress.sql",
      line: 2,
    });
  });

  it("inspects dynamically created policies inside DO $$ EXECUTE format('CREATE POLICY ...') loops and skips non-postgres dialects", async () => {
    const cwd = createTempProject({
      "migrations/001_init.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "DO $$",
        "DECLARE t text;",
        "BEGIN",
        "  FOREACH t IN ARRAY ARRAY['orders', 'invoices'] LOOP",
        "    EXECUTE format('CREATE POLICY %I_iso ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)::uuid)', t, t);",
        "  END LOOP;",
        "END $$;",
      ].join("\n"),
    });

    const violations = await pgRlsPredicateSafetyRule.run(makeContext(cwd));
    // 2 tables x 2 issues each (InitPlan + unsafe ::uuid) = 4 violations on line 7
    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.line === 7)).toBe(true);
    expect(violations.some((v) => v.message.includes("`public.orders`"))).toBe(true);
    expect(violations.some((v) => v.message.includes("`public.invoices`"))).toBe(true);

    // Non-postgres dialect skips PG-006
    const mysqlViolations = await pgRlsPredicateSafetyRule.run(
      makeContext(cwd, { config: { database: { dialect: "mysql" } } }),
    );
    expect(mysqlViolations).toEqual([]);
  });

  it("does not treat an unrelated column regex or IS NOT NULL without <> '' as guarding ::uuid", async () => {
    const cwd = createTempProject({
      "migrations/001_subtle_unsafe.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, role text);",
        "CREATE POLICY p_unrelated_regex ON orders",
        "  USING (role ~ '^admin' AND tenant_id = (SELECT current_setting('app.tenant_id', true))::uuid);",
        "CREATE POLICY p_is_not_null_only ON orders",
        "  USING (tenant_id = (SELECT CASE WHEN current_setting('app.tenant_id', true) IS NOT NULL THEN current_setting('app.tenant_id', true)::uuid END));",
      ].join("\n"),
    });

    const violations = await pgRlsPredicateSafetyRule.run(makeContext(cwd));
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.line)).toEqual([3, 5]);
    expect(violations.every((v) => v.message.includes("22P02"))).toBe(true);
  });

  it("handles DECLARE array variables, catalog queries over live tables, static EXECUTE format(), and CASE ... END::uuid", async () => {
    const cwd = createTempProject({
      "migrations/001_init.sql": [
        "CREATE TABLE orders (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "CREATE TABLE invoices (id uuid PRIMARY KEY, tenant_id uuid NOT NULL);",
        "DO $$",
        "DECLARE",
        "  tables text[] := ARRAY['orders', 'invoices'];",
        "  t text;",
        "  r record;",
        "BEGIN",
        "  FOREACH t IN ARRAY tables LOOP",
        "    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);",
        "  END LOOP;",
        "  FOR r IN SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'public' LOOP",
        "    EXECUTE format(",
        "      'CREATE POLICY %I ON %I.%I USING (tenant_id = (SELECT CASE WHEN true THEN current_setting(''app.tenant_id'', true) END)::uuid)',",
        "      r.tablename || '_iso',",
        "      r.schemaname,",
        "      r.tablename",
        "    );",
        "  END LOOP;",
        "END $$;",
      ].join("\n"),
    });

    // PG-004 sees both tables covered by RLS + policies from dynamic loops
    expect(await pgRlsCoverageRule.run(makeContext(cwd))).toEqual([]);

    // PG-006 catches the unguarded CASE ... END::uuid on both tables
    const pg006Violations = await pgRlsPredicateSafetyRule.run(makeContext(cwd));
    expect(pg006Violations).toHaveLength(2);
    expect(pg006Violations.every((v) => v.message.includes("22P02"))).toBe(true);
    expect(pg006Violations.every((v) => v.line === 14)).toBe(true);
  });
});
