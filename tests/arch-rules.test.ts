import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, RuleContext } from "../src/core/types.ts";
import { nestBootstrapInvariantsRule } from "../src/rules/arch/nest-bootstrap-invariants.ts";
import { pgFkAndRedundantIndexesRule } from "../src/rules/arch/pg-fk-and-redundant-indexes.ts";
import { pgRlsCoverageRule } from "../src/rules/arch/pg-rls-coverage.ts";
import { pgSecurityDefinerRule } from "../src/rules/arch/pg-security-definer.ts";
import {
  pwaManifestAndIconsRule,
  readPngDimensions,
} from "../src/rules/arch/pwa-manifest-and-icons.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-arch-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content);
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

/** Builds a minimal valid 24-byte PNG signature + IHDR chunk with exact width/height. */
function makePngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  // PNG 8-byte signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR chunk length (13 bytes)
  buf.writeUInt32BE(13, 8);
  // Chunk type "IHDR"
  buf.write("IHDR", 12, "ascii");
  // Width & height (big-endian uint32)
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("PG-002 (pg-security-definer)", () => {
  it("flags SECURITY DEFINER functions missing safe search_path or PUBLIC revoke", async () => {
    const cwd = createTempProject({
      "migrations/001_init.sql": [
        "CREATE FUNCTION public.unsafe_fn(p_id uuid) RETURNS void",
        "LANGUAGE plpgsql",
        "SECURITY DEFINER",
        "AS $$ BEGIN PERFORM 1; END; $$;",
        "",
        "CREATE FUNCTION public.public_path_fn() RETURNS void",
        "LANGUAGE sql",
        "SECURITY DEFINER",
        "SET search_path = public, pg_temp",
        "AS $$ SELECT 1; $$;",
        "REVOKE ALL ON FUNCTION public.public_path_fn() FROM PUBLIC;",
        "",
        "CREATE FUNCTION public.missing_pg_temp_fn() RETURNS void",
        "LANGUAGE sql",
        "SECURITY DEFINER",
        "SET search_path = app",
        "AS $$ SELECT 1; $$;",
        "REVOKE ALL ON FUNCTION public.missing_pg_temp_fn() FROM PUBLIC;",
        "",
        "CREATE FUNCTION public.pg_temp_first_fn() RETURNS void",
        "LANGUAGE sql",
        "SECURITY DEFINER",
        "SET search_path = pg_temp, pg_catalog",
        "AS $$ SELECT 1; $$;",
        "REVOKE EXECUTE ON FUNCTION public.pg_temp_first_fn() FROM PUBLIC;",
      ].join("\n"),
    });

    const violations = await pgSecurityDefinerRule.run(makeContext(cwd));
    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.code === "PG-002")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#pg-002")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([1, 1, 13, 20]);
    expect(violations.map((v) => v.message)).toEqual([
      expect.stringContaining("missing `SET search_path`"),
      expect.stringContaining("does not revoke EXECUTE privileges from PUBLIC"),
      expect.stringContaining("omits trailing `pg_temp`"),
      expect.stringContaining("must place `pg_temp` last"),
    ]);
    expect(violations.map((v) => v.fix)).toEqual([
      expect.stringContaining("SET search_path = pg_catalog, pg_temp"),
      expect.stringContaining("REVOKE ALL ON FUNCTION"),
      expect.stringContaining("SET search_path = pg_catalog, pg_temp"),
      expect.stringContaining("SET search_path = pg_catalog, pg_temp"),
    ]);
  });

  it("passes across cross-migration hardening, ALL FUNCTIONS IN SCHEMA revoke, and ignores .down.sql", async () => {
    const cwd = createTempProject({
      "migrations/001_create.sql": [
        "CREATE FUNCTION audit_write(p_id uuid) RETURNS void",
        "LANGUAGE plpgsql",
        "SECURITY DEFINER",
        "AS $$ BEGIN PERFORM 1; END; $$;",
        "",
        "CREATE FUNCTION app.internal_sync() RETURNS void",
        "LANGUAGE sql",
        "SECURITY DEFINER",
        "SET search_path = ''",
        "AS $$ SELECT 1; $$;",
      ].join("\n"),
      "migrations/002_harden.sql": [
        "ALTER FUNCTION public.audit_write(uuid) SET search_path = pg_catalog, pg_temp;",
        "REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;",
        "REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;",
      ].join("\n"),
      // Rollback files must be excluded from forward replay
      "migrations/002_harden.down.sql": [
        "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO PUBLIC;",
        "ALTER FUNCTION public.audit_write(uuid) RESET search_path;",
      ].join("\n"),
    });

    const violations = await pgSecurityDefinerRule.run(
      makeContext(cwd, { changedOnly: true, changedFiles: [] }),
    );
    expect(violations).toEqual([]);
  });

  it("replays monorepo migration roots independently and skips non-postgres dialects", async () => {
    const cwd = createTempProject({
      "apps/billing/migrations/001_init.sql": [
        "CREATE FUNCTION public.sync_state() RETURNS void",
        "LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp",
        "AS $$ SELECT 1; $$;",
        "REVOKE ALL ON FUNCTION public.sync_state() FROM PUBLIC;",
      ].join("\n"),
      "apps/auth/migrations/001_init.sql": [
        "CREATE FUNCTION public.sync_state() RETURNS void",
        "LANGUAGE sql SECURITY DEFINER",
        "AS $$ SELECT 1; $$;",
      ].join("\n"),
    });

    const pgViolations = await pgSecurityDefinerRule.run(makeContext(cwd));
    expect(pgViolations).toHaveLength(2);
    expect(pgViolations.every((v) => v.file === "apps/auth/migrations/001_init.sql")).toBe(
      true,
    );

    const sqliteViolations = await pgSecurityDefinerRule.run(
      makeContext(cwd, {
        config: { database: { dialect: "sqlite" } },
      }),
    );
    expect(sqliteViolations).toEqual([]);
  });

  it("honors ALTER DEFAULT PRIVILEGES, SECURITY INVOKER downgrades, and DROP FUNCTION", async () => {
    const cwd = createTempProject({
      "migrations/001_defaults.sql": [
        "ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;",
        "CREATE FUNCTION public.safe_default_fn() RETURNS void",
        "LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp",
        "AS $$ SELECT 1; $$;",
        "CREATE FUNCTION public.temp_unsafe_fn() RETURNS void",
        "LANGUAGE sql SECURITY DEFINER",
        "AS $$ SELECT 1; $$;",
      ].join("\n"),
      "migrations/002_cleanup.sql": [
        "DROP FUNCTION public.temp_unsafe_fn();",
      ].join("\n"),
    });

    const violations = await pgSecurityDefinerRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });
});

describe("PG-003 (pg-fk-and-redundant-indexes)", () => {
  it("flags unindexed FKs, partial-only FK indexes, and redundant left-prefix btree indexes", async () => {
    const cwd = createTempProject({
      "migrations/001_schema.sql": [
        "CREATE TABLE users (id uuid PRIMARY KEY);",
        "CREATE TABLE orders (",
        "  id uuid PRIMARY KEY,",
        "  user_id uuid NOT NULL REFERENCES users(id),",
        "  reviewer_id uuid REFERENCES users(id),",
        "  tenant_id uuid NOT NULL,",
        "  created_at timestamptz NOT NULL,",
        "  deleted_at timestamptz",
        ");",
        // Partial index does NOT cover FK
        "CREATE INDEX idx_orders_reviewer_partial ON orders (reviewer_id) WHERE deleted_at IS NULL;",
        // Redundant strict left-prefix of idx_orders_tenant_created
        "CREATE INDEX idx_orders_tenant ON orders (tenant_id);",
        "CREATE INDEX idx_orders_tenant_created ON orders (tenant_id, created_at);",
        // Non-unique index redundant with PRIMARY KEY (id)
        "CREATE INDEX idx_orders_id_dup ON orders (id);",
      ].join("\n"),
    });

    const violations = await pgFkAndRedundantIndexesRule.run(
      makeContext(cwd, { severity: "warn" }),
    );
    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.code === "PG-003")).toBe(true);
    expect(violations.every((v) => v.severity === "warn")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([4, 5, 11, 13]);
    expect(violations.map((v) => v.message)).toEqual([
      expect.stringContaining("(user_id)"),
      expect.stringContaining("(reviewer_id)"),
      expect.stringContaining("idx_orders_tenant"),
      expect.stringContaining("idx_orders_id_dup"),
    ]);
    expect(violations.map((v) => v.fix)).toEqual([
      expect.stringContaining("Add a non-partial index"),
      expect.stringContaining("Add a non-partial index"),
      expect.stringContaining("DROP INDEX CONCURRENTLY IF EXISTS public.idx_orders_tenant"),
      expect.stringContaining("DROP INDEX CONCURRENTLY IF EXISTS public.idx_orders_id_dup"),
    ]);
  });

  it("passes when FKs are covered across migrations and preserves unique/partial/non-btree indexes", async () => {
    const cwd = createTempProject({
      "migrations/001_tables.sql": [
        "CREATE TABLE tenants (id uuid PRIMARY KEY);",
        "CREATE TABLE users (id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id));",
        "CREATE TABLE memberships (",
        "  tenant_id uuid NOT NULL,",
        "  user_id uuid NOT NULL,",
        "  role text NOT NULL,",
        "  deleted_at timestamptz,",
        "  PRIMARY KEY (tenant_id, user_id),",
        "  FOREIGN KEY (tenant_id) REFERENCES tenants(id),",
        "  FOREIGN KEY (user_id) REFERENCES users(id)",
        ");",
      ].join("\n"),
      "migrations/002_indexes.sql": [
        // Covers users(tenant_id) FK via composite leading prefix
        "CREATE INDEX idx_users_tenant_id ON users (tenant_id, id);",
        // Covers memberships(user_id) FK
        "CREATE INDEX idx_memberships_user ON memberships (user_id);",
        // Unique narrow index is NOT redundant with wider composite index
        "CREATE UNIQUE INDEX uq_users_id ON users (id);",
        // Partial narrow index is NOT redundant with full wider index
        "CREATE INDEX idx_memberships_tenant_active ON memberships (tenant_id) WHERE deleted_at IS NULL;",
        // Full narrow index is NOT covered by partial wider index
        "CREATE INDEX idx_memberships_role ON memberships (role);",
        "CREATE INDEX idx_memberships_role_active ON memberships (role, user_id) WHERE deleted_at IS NULL;",
      ].join("\n"),
      // Dropped in .down.sql must not break forward state
      "migrations/002_indexes.down.sql": [
        "DROP INDEX idx_users_tenant_id;",
        "DROP INDEX idx_memberships_user;",
      ].join("\n"),
    });

    const violations = await pgFkAndRedundantIndexesRule.run(
      makeContext(cwd, { severity: "warn" }),
    );
    expect(violations).toEqual([]);
  });
});

describe("PG-004 (pg-rls-coverage)", () => {
  it("flags multi-tenant tables missing ENABLE ROW LEVEL SECURITY or CREATE POLICY", async () => {
    const cwd = createTempProject({
      "migrations/001_tables.sql": [
        "CREATE TABLE invoices (",
        "  id uuid PRIMARY KEY,",
        "  tenant_id uuid NOT NULL",
        ");",
        "CREATE TABLE projects (",
        "  id uuid PRIMARY KEY,",
        "  workspace_id uuid NOT NULL",
        ");",
        "ALTER TABLE projects ENABLE ROW LEVEL SECURITY;",
        // FORCE alone without ENABLE does not activate RLS
        "CREATE TABLE audit_logs (",
        "  id uuid PRIMARY KEY,",
        "  org_id uuid NOT NULL",
        ");",
        "ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;",
        "CREATE POLICY audit_logs_iso ON audit_logs USING (true);",
      ].join("\n"),
    });

    const violations = await pgRlsCoverageRule.run(makeContext(cwd));
    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.code === "PG-004")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([1, 1, 5, 10]);
    expect(violations.map((v) => v.message)).toEqual([
      expect.stringContaining("`public.invoices`"),
      expect.stringContaining("`public.invoices`"),
      expect.stringContaining("`public.projects`"),
      expect.stringContaining("`public.audit_logs`"),
    ]);
    expect(violations.map((v) => v.fix)).toEqual([
      expect.stringContaining("ENABLE ROW LEVEL SECURITY"),
      expect.stringContaining("CREATE POLICY"),
      expect.stringContaining("CREATE POLICY"),
      expect.stringContaining("ENABLE ROW LEVEL SECURITY"),
    ]);
  });

  it("passes with ENABLE RLS + policy (including NO FORCE non-owner app-role setups), DO blocks, and rlsExemptTables", async () => {
    const cwd = createTempProject({
      "migrations/001_init.sql": [
        'CREATE TABLE "public"."orders" (',
        "  id uuid PRIMARY KEY,",
        "  tenant_id uuid NOT NULL",
        ");",
        "CREATE TABLE global_lookup (",
        "  id uuid PRIMARY KEY,",
        "  name text NOT NULL",
        ");",
        "CREATE TABLE shared_tenant_directory (",
        "  id uuid PRIMARY KEY,",
        "  organization_id uuid NOT NULL",
        ");",
      ].join("\n"),
      "migrations/002_rls.sql": [
        "DO $$",
        "BEGIN",
        "  ALTER TABLE orders ENABLE ROW LEVEL SECURITY;",
        "  ALTER TABLE orders NO FORCE ROW LEVEL SECURITY;",
        "  CREATE POLICY orders_tenant_isolation ON orders",
        "    USING (tenant_id = current_setting('app.tenant_id', true)::uuid);",
        "END;",
        "$$;",
      ].join("\n"),
      "migrations/002_rls.down.sql": [
        "DROP POLICY orders_tenant_isolation ON orders;",
        "ALTER TABLE orders DISABLE ROW LEVEL SECURITY;",
      ].join("\n"),
    });

    const violations = await pgRlsCoverageRule.run(
      makeContext(cwd, {
        config: {
          database: {
            rlsExemptTables: ["shared_tenant_directory"],
          },
        },
      }),
    );
    expect(violations).toEqual([]);
  });

  it("supports custom database.tenantColumns and catches dropped policies in later migrations", async () => {
    const cwd = createTempProject({
      "migrations/001_init.sql": [
        "CREATE TABLE accounts (id uuid PRIMARY KEY, company_id uuid NOT NULL);",
        "ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;",
        "CREATE POLICY acc_iso ON accounts USING (true);",
      ].join("\n"),
      "migrations/002_drop_policy.sql": [
        "DROP POLICY acc_iso ON accounts;",
      ].join("\n"),
    });

    const violations = await pgRlsCoverageRule.run(
      makeContext(cwd, {
        config: {
          database: {
            tenantColumns: ["company_id"],
          },
        },
      }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain("no active RLS policy");
  });
});

describe("NEST-001 (nest-bootstrap-invariants)", () => {
  it("skips non-NestJS repositories automatically", async () => {
    const cwd = createTempProject({
      "package.json": JSON.stringify({
        name: "plain-cli",
        dependencies: { citty: "^0.2.2" },
      }),
      "src/main.ts": "console.log('hello');\n",
    });

    const violations = await nestBootstrapInvariantsRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("flags missing shutdown hooks, non-strict ValidationPipe, missing global filter, and missing global auth guard", async () => {
    const cwd = createTempProject({
      "apps/api/package.json": JSON.stringify({
        name: "@repo/api",
        dependencies: { "@nestjs/core": "^11.0.0" },
      }),
      "apps/api/src/main.ts": [
        "import { ValidationPipe } from '@nestjs/common';",
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.useGlobalPipes(new ValidationPipe({ whitelist: true }));",
        "  await app.listen(3000);",
        "}",
        "bootstrap();",
      ].join("\n"),
    });

    const violations = await nestBootstrapInvariantsRule.run(makeContext(cwd));
    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.code === "NEST-001")).toBe(true);
    expect(violations.every((v) => v.file === "apps/api/src/main.ts")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([6, 7, 6, 6]);
    expect(violations.map((v) => v.message)).toEqual([
      expect.stringContaining("enableShutdownHooks"),
      expect.stringContaining("forbidNonWhitelisted"),
      expect.stringContaining("global exception filter"),
      expect.stringContaining("global auth guard"),
    ]);
    expect(violations.map((v) => v.fix)).toEqual([
      expect.stringContaining("app.enableShutdownHooks()"),
      expect.stringContaining("forbidNonWhitelisted: true"),
      expect.stringContaining("APP_FILTER"),
      expect.stringContaining("APP_GUARD"),
    ]);
  });

  it("passes across monorepo NestJS app with extracted setupApp(app) helper and APP_FILTER/APP_GUARD providers", async () => {
    const cwd = createTempProject({
      "package.json": JSON.stringify({ name: "monorepo-root", private: true }),
      "packages/nest-shared/package.json": JSON.stringify({
        name: "@repo/nest-shared",
        peerDependencies: { "@nestjs/core": "^11.0.0" },
      }),
      "packages/nest-shared/src/index.ts": "export const SHARED = true;\n",
      "apps/api/package.json": JSON.stringify({
        name: "@repo/api",
        dependencies: { "@nestjs/core": "^11.0.0" },
      }),
      "apps/api/src/main.ts": [
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "import { setupApp } from './setup-app';",
        "",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  setupApp(app);",
        "  await app.listen(3000);",
        "}",
        "bootstrap();",
      ].join("\n"),
      "apps/api/src/setup-app.ts": [
        "import { ValidationPipe, type INestApplication } from '@nestjs/common';",
        "",
        "export function setupApp(app: INestApplication): void {",
        "  app.enableShutdownHooks();",
        "  app.useGlobalPipes(",
        "    new ValidationPipe({",
        "      whitelist: true,",
        "      forbidNonWhitelisted: true,",
        "      transform: true,",
        "    }),",
        "  );",
        "}",
      ].join("\n"),
      "apps/api/src/app.module.ts": [
        "import { Module } from '@nestjs/common';",
        "import { APP_FILTER, APP_GUARD } from '@nestjs/core';",
        "import { AllExceptionsFilter } from './all-exceptions.filter';",
        "import { JwtAuthGuard } from './jwt-auth.guard';",
        "",
        "@Module({",
        "  providers: [",
        "    { provide: APP_FILTER, useClass: AllExceptionsFilter },",
        "    { provide: APP_GUARD, useClass: JwtAuthGuard },",
        "  ],",
        "})",
        "export class AppModule {}",
      ].join("\n"),
    });

    const violations = await nestBootstrapInvariantsRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("supports custom APP_PIPE validation class and nestjs.requireGlobalAuthGuard: false", async () => {
    const cwd = createTempProject({
      "package.json": JSON.stringify({
        name: "api",
        dependencies: { "@nestjs/core": "^11.0.0" },
      }),
      "src/main.ts": [
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.enableShutdownHooks();",
        "  await app.listen(3000);",
        "}",
        "bootstrap();",
      ].join("\n"),
      "src/app.module.ts": [
        "import { Module } from '@nestjs/common';",
        "import { APP_FILTER, APP_PIPE } from '@nestjs/core';",
        "@Module({",
        "  providers: [",
        "    { provide: APP_PIPE, useClass: ZodValidationPipe },",
        "    { provide: APP_FILTER, useClass: HttpErrorFilter },",
        "  ],",
        "})",
        "export class AppModule {}",
      ].join("\n"),
    });

    const violations = await nestBootstrapInvariantsRule.run(
      makeContext(cwd, {
        config: {
          nestjs: { requireGlobalAuthGuard: false },
        },
      }),
    );
    expect(violations).toEqual([]);
  });

  it("flags non-strict ValidationPipe even when paired with a custom pipe or APP_PIPE factory", async () => {
    const cwd = createTempProject({
      "package.json": JSON.stringify({
        name: "api",
        dependencies: { "@nestjs/core": "^11.0.0" },
      }),
      "src/main.ts": [
        "import { ValidationPipe } from '@nestjs/common';",
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.enableShutdownHooks();",
        "  app.useGlobalPipes(new TrimPipe(), new ValidationPipe());",
        "  app.useGlobalFilters(new GlobalFilter());",
        "  app.useGlobalGuards(new AuthGuard());",
        "}",
        "bootstrap();",
      ].join("\n"),
    });

    const violations = await nestBootstrapInvariantsRule.run(makeContext(cwd));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(7);
    expect(violations[0]?.message).toContain("new ValidationPipe()");
    expect(violations[0]?.fix).toContain("forbidNonWhitelisted: true");
  });

  it("ignores escaping nestjs.mainFile and nestjs.srcDir traversal and symlinks outside cwd", async () => {
    const outsideDir = createTempProject({
      "outside-src/main.ts": [
        "import { ValidationPipe } from '@nestjs/common';",
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.useGlobalPipes(new ValidationPipe());",
        "  await app.listen(3000);",
        "}",
        "bootstrap();",
      ].join("\n"),
    });
    const cwd = createTempProject({
      "package.json": JSON.stringify({
        name: "api",
        dependencies: { "@nestjs/core": "^11.0.0" },
      }),
      "src/main.ts": [
        "import { ValidationPipe } from '@nestjs/common';",
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.enableShutdownHooks();",
        "  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));",
        "  app.useGlobalFilters(new GlobalFilter());",
        "  app.useGlobalGuards(new AuthGuard());",
        "  await app.listen(3000);",
        "}",
        "bootstrap();",
      ].join("\n"),
    });
    const outsideMain = path.join(outsideDir, "outside-src/main.ts");
    const outsideSrc = path.join(outsideDir, "outside-src");
    const relOutsideMain = path.relative(cwd, outsideMain);
    const relOutsideSrc = path.relative(cwd, outsideSrc);
    symlinkSync(outsideMain, path.join(cwd, "escape-main.ts"));
    symlinkSync(outsideSrc, path.join(cwd, "escape-src"));

    const cases = [
      { mainFile: relOutsideMain },
      { mainFile: "escape-main.ts" },
      { srcDir: relOutsideSrc },
      { srcDir: "escape-src" },
    ];
    for (const nestjs of cases) {
      const violations = await nestBootstrapInvariantsRule.run(
        makeContext(cwd, {
          config: {
            nestjs,
          },
        }),
      );
      expect(violations).toEqual([]);
    }
  });
});

describe("PWA-001 (pwa-manifest-and-icons)", () => {
  it("ignores browser extension manifests and .vite build manifests during auto-detection", async () => {
    const cwd = createTempProject({
      "extension/manifest.json": JSON.stringify({
        manifest_version: 3,
        name: "My Extension",
        version: "1.0.0",
      }),
      ".vite/manifest.json": JSON.stringify({
        "index.html": { file: "assets/index.js" },
      }),
    });

    const violations = await pwaManifestAndIconsRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("validates 24-byte PNG IHDR dimensions, bans 'any maskable', and checks HTML metadata parity", async () => {
    const cwd = createTempProject({
      "public/manifest.webmanifest": JSON.stringify(
        {
          name: "Demo PWA",
          short_name: "Demo",
          start_url: "/",
          display: "standalone",
          theme_color: "#0f172a",
          icons: [
            {
              src: "/icons/icon-192.png",
              sizes: "192x192",
              type: "image/png",
              purpose: "any",
            },
            {
              src: "/icons/icon-512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "any",
            },
            {
              src: "/icons/icon-512-maskable.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "maskable",
            },
          ],
        },
        null,
        2,
      ),
      "public/icons/icon-192.png": makePngHeader(192, 192),
      "public/icons/icon-512.png": makePngHeader(512, 512),
      "public/icons/icon-512-maskable.png": makePngHeader(512, 512),
      "index.html": [
        "<!doctype html>",
        "<html>",
        "<head>",
        '  <link rel="manifest" href="/manifest.webmanifest">',
        '  <meta name="theme-color" content="#0f172a">',
        '  <link rel="apple-touch-icon" href="/icons/icon-192.png">',
        "</head>",
        "<body></body>",
        "</html>",
      ].join("\n"),
    });

    const dims = readPngDimensions(path.join(cwd, "public/icons/icon-192.png"));
    expect(dims).toEqual({ ok: true, width: 192, height: 192 });

    const violations = await pwaManifestAndIconsRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("flags invalid display, 'any maskable', PNG IHDR mismatch, missing icon file, and commented-out HTML tags", async () => {
    const cwd = createTempProject({
      "public/manifest.webmanifest": JSON.stringify(
        {
          display: "browser",
          theme_color: "#111111",
          icons: [
            {
              src: "/icons/icon-192.png",
              sizes: "192x192",
              type: "image/png",
              purpose: "any maskable",
            },
            {
              src: "/icons/missing-512.png",
              sizes: "512x512",
              type: "image/png",
            },
          ],
        },
        null,
        2,
      ),
      // Wrong PNG dimensions: 128x128 instead of declared 192x192
      "public/icons/icon-192.png": makePngHeader(128, 128),
      "index.html": [
        "<!doctype html>",
        "<html>",
        "<head>",
        '  <!-- <link rel="manifest" href="/manifest.webmanifest"> -->',
        '  <meta name="theme-color" content="#ffffff">',
        "</head>",
        "<body></body>",
        "</html>",
      ].join("\n"),
    });

    const violations = await pwaManifestAndIconsRule.run(makeContext(cwd));
    expect(violations.every((v) => v.code === "PWA-001")).toBe(true);
    expect(violations.every((v) => (v.line ?? 0) >= 1)).toBe(true);
    const byMsg = (sub: string) => violations.find((v) => v.message.includes(sub));
    expect(byMsg("missing `name` and `short_name`")).toMatchObject({
      line: 1,
      fix: expect.stringContaining("non-empty `name` and `short_name`"),
    });
    expect(byMsg("missing a non-empty `start_url`")).toMatchObject({
      line: 1,
      fix: expect.stringContaining('"start_url"'),
    });
    expect(byMsg('unsupported `display: "browser"`')).toMatchObject({
      line: 2,
      fix: expect.stringContaining('"standalone"'),
    });
    expect(byMsg("combines `any` and `maskable`")).toMatchObject({
      line: 9,
      fix: expect.stringContaining('"purpose": "maskable"'),
    });
    expect(byMsg("IHDR dimensions are `128x128`")).toMatchObject({
      line: 6,
      fix: expect.stringContaining('"128x128"'),
    });
    expect(byMsg("does not exist on disk")).toMatchObject({
      line: 12,
      fix: expect.stringContaining("missing icon file"),
    });
    expect(byMsg('missing `<link rel="manifest"')).toMatchObject({
      line: 1,
      fix: expect.stringContaining('<link rel="manifest"'),
    });
    expect(byMsg("does not match manifest `theme_color`")).toMatchObject({
      line: 5,
      fix: expect.stringContaining("#111111"),
    });
    expect(byMsg('missing `<link rel="apple-touch-icon"')).toMatchObject({
      line: 1,
      fix: expect.stringContaining('<link rel="apple-touch-icon"'),
    });
  });

  it("skips HTML metadata parity cleanly for SSR apps with zero .html files unless pwa.htmlFiles is configured", async () => {
    const cwd = createTempProject({
      "public/manifest.webmanifest": JSON.stringify(
        {
          name: "SSR App",
          short_name: "SSR",
          start_url: "/",
          display: "standalone",
          icons: [
            { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
            { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
          ],
        },
        null,
        2,
      ),
      "public/icon-192.png": makePngHeader(192, 192),
      "public/icon-512.png": makePngHeader(512, 512),
      "app/layout.tsx": "export default function Layout() { return null; }\n",
    });

    const autoViolations = await pwaManifestAndIconsRule.run(makeContext(cwd));
    expect(autoViolations).toEqual([]);

    const configuredHtmlViolations = await pwaManifestAndIconsRule.run(
      makeContext(cwd, {
        config: {
          pwa: {
            htmlFiles: ["templates/shell.html"],
          },
        },
      }),
    );
    expect(configuredHtmlViolations).toHaveLength(1);
    expect(configuredHtmlViolations[0]?.message).toContain(
      "Configured PWA HTML file `templates/shell.html` does not exist",
    );
  });

  it("handles malformed manifest JSON and corrupt PNG files cleanly without throwing", async () => {
    const badJsonCwd = createTempProject({
      "public/manifest.webmanifest": "{ not valid json",
    });
    const jsonViolations = await pwaManifestAndIconsRule.run(makeContext(badJsonCwd));
    expect(jsonViolations).toHaveLength(1);
    expect(jsonViolations[0]?.message).toContain("is not valid JSON");

    const corruptPngCwd = createTempProject({
      "public/manifest.webmanifest": JSON.stringify({
        name: "Corrupt",
        start_url: "/",
        display: "standalone",
        icons: [
          { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
        ],
      }),
      "public/icon-192.png": Buffer.from("not-a-png-at-all-bytes-here-123456"),
      "public/icon-512.png": makePngHeader(512, 512),
    });
    const pngViolations = await pwaManifestAndIconsRule.run(makeContext(corruptPngCwd));
    expect(pngViolations).toHaveLength(1);
    expect(pngViolations[0]?.message).toContain("invalid PNG header");
  });

  it("blocks path traversal and escaping symlinks for icons, manifestPath, htmlFiles, and publicDir", async () => {
    const outsideDir = createTempProject({
      "secret-192.png": makePngHeader(192, 192),
      "secret-manifest.webmanifest": JSON.stringify({
        name: "Outside",
        start_url: "/",
        display: "standalone",
        icons: [],
      }),
      "secret.html": "<html><head></head></html>",
    });

    const cwd = createTempProject({
      "public/manifest.webmanifest": JSON.stringify(
        {
          name: "Safe PWA",
          short_name: "Safe",
          start_url: "/",
          display: "standalone",
          icons: [
            {
              src: `../../${path.basename(outsideDir)}/secret-192.png`,
              sizes: "192x192",
              type: "image/png",
            },
            {
              src: "/icons/symlink-512.png",
              sizes: "512x512",
              type: "image/png",
            },
            {
              src: "/secret-192.png",
              sizes: "192x192",
              type: "image/png",
            },
          ],
        },
        null,
        2,
      ),
    });

    mkdirSync(path.join(cwd, "public/icons"), { recursive: true });
    symlinkSync(
      path.join(outsideDir, "secret-192.png"),
      path.join(cwd, "public/icons/symlink-512.png"),
    );

    const relOutside = path.posix.join("..", path.basename(outsideDir));
    const violations = await pwaManifestAndIconsRule.run(
      makeContext(cwd, {
        config: {
          pwa: {
            publicDir: relOutside,
          },
        },
      }),
    );

    expect(violations.every((v) => v.code === "PWA-001")).toBe(true);
    const messages = violations.map((v) => v.message);
    const missingIconMessages = messages.filter((m) =>
      m.includes("does not exist on disk"),
    );
    expect(missingIconMessages).toHaveLength(3);
    expect(
      missingIconMessages.some((m) => m.includes("`/secret-192.png`")),
    ).toBe(true);
    expect(
      missingIconMessages.some((m) => m.includes("symlink-512.png")),
    ).toBe(true);

    const escapedManifestViolations = await pwaManifestAndIconsRule.run(
      makeContext(cwd, {
        config: {
          pwa: {
            manifestPath: `${relOutside}/secret-manifest.webmanifest`,
          },
        },
      }),
    );
    expect(
      escapedManifestViolations.some(
        (v) =>
          v.message.includes("secret-manifest.webmanifest") &&
          v.message.includes("does not exist"),
      ),
    ).toBe(true);

    const escapedHtmlViolations = await pwaManifestAndIconsRule.run(
      makeContext(cwd, {
        config: {
          pwa: {
            manifestPath: "public/manifest.webmanifest",
            htmlFiles: [`${relOutside}/secret.html`],
          },
        },
      }),
    );
    expect(
      escapedHtmlViolations.some(
        (v) =>
          v.message.includes("secret.html") &&
          v.message.includes("does not exist"),
      ),
    ).toBe(true);
  });
});
