import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, RuleContext } from "../src/core/types.ts";
import { nestControllerOrmIsolationRule } from "../src/rules/arch/nest-controller-orm-isolation.ts";
import { nestExplicitInjectRule } from "../src/rules/arch/nest-explicit-inject.ts";
import { nestForwardRefAndGlobalRule } from "../src/rules/arch/nest-forward-ref-and-global.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-nest-w2-"));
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

describe("NestJS Wave 2 rule metadata", () => {
  it("exports complete metadata for NEST-002, NEST-003, and NEST-004", () => {
    expect(nestExplicitInjectRule).toMatchObject({
      code: "NEST-002",
      tier: "arch",
      defaultSeverity: "error",
      docsUrl: "docs/rules.md#nest-002",
      configKeys: [
        "tiers.arch",
        "nestjs.enabled",
        "nestjs.srcDir",
        "nestjs.modulesDir",
        "rules.NEST-002",
        "ignore",
      ],
    });
    expect(nestExplicitInjectRule.title.length).toBeGreaterThan(0);
    expect(nestExplicitInjectRule.description.length).toBeGreaterThan(0);
    expect(nestExplicitInjectRule.remediation.length).toBeGreaterThan(0);
    expect(nestExplicitInjectRule.examples.bad.length).toBeGreaterThan(0);
    expect(nestExplicitInjectRule.examples.good.length).toBeGreaterThan(0);

    expect(nestForwardRefAndGlobalRule).toMatchObject({
      code: "NEST-003",
      tier: "arch",
      defaultSeverity: "warn",
      docsUrl: "docs/rules.md#nest-003",
      configKeys: [
        "tiers.arch",
        "nestjs.enabled",
        "nestjs.globalAllowedPaths",
        "rules.NEST-003",
        "ignore",
      ],
    });
    expect(nestForwardRefAndGlobalRule.title.length).toBeGreaterThan(0);
    expect(nestForwardRefAndGlobalRule.examples.bad.length).toBeGreaterThan(0);
    expect(nestForwardRefAndGlobalRule.examples.good.length).toBeGreaterThan(0);

    expect(nestControllerOrmIsolationRule).toMatchObject({
      code: "NEST-004",
      tier: "arch",
      defaultSeverity: "warn",
      docsUrl: "docs/rules.md#nest-004",
      configKeys: [
        "tiers.arch",
        "nestjs.enabled",
        "nestjs.maxControllerLines",
        "rules.NEST-004",
        "ignore",
      ],
    });
    expect(nestControllerOrmIsolationRule.title.length).toBeGreaterThan(0);
    expect(nestControllerOrmIsolationRule.examples.bad.length).toBeGreaterThan(0);
    expect(nestControllerOrmIsolationRule.examples.good.length).toBeGreaterThan(0);
  });
});

describe("NEST-002 (explicit @Inject when emitDecoratorMetadata is off)", () => {
  const nestPkgJson = JSON.stringify({
    name: "nest-api",
    dependencies: { "@nestjs/core": "^11.0.0", "@nestjs/common": "^11.0.0" },
  });

  it("skips when tsconfig.json extends chain resolves emitDecoratorMetadata: true (including JSONC comments, paths globs, and trailing commas)", async () => {
    const cwd = createTempProject({
      "package.json": nestPkgJson,
      "tsconfig.base.json": [
        "{",
        "  // Base NestJS compiler options",
        "  /* Block comment before compilerOptions */",
        '  "compilerOptions": {',
        '    "experimentalDecorators": true,',
        '    "emitDecoratorMetadata": true,',
        '    "paths": {',
        '      "@/*": ["./src/*"],',
        "    },",
        "  },",
        "}",
      ].join("\n"),
      "tsconfig.json": [
        "{",
        '  "extends": "./tsconfig.base.json",',
        '  "compilerOptions": {',
        '    "strict": true,',
        "  },",
        "}",
      ].join("\n"),
      "src/users.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class UsersRepo {}",
        "@Injectable()",
        "export class UsersService {",
        "  constructor(private readonly repo: UsersRepo) {}",
        "}",
      ].join("\n"),
    });

    const violations = await nestExplicitInjectRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("activates when child tsconfig overrides parent emitDecoratorMetadata: true to false, or when emitDecoratorMetadata is omitted", async () => {
    const overrideCwd = createTempProject({
      "package.json": nestPkgJson,
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: { emitDecoratorMetadata: true },
      }),
      "tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: { emitDecoratorMetadata: false },
      }),
      "src/users.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class UsersRepo {}",
        "@Injectable()",
        "export class UsersService {",
        "  constructor(",
        "    private readonly repo: UsersRepo,",
        "  ) {}",
        "}",
      ].join("\n"),
    });

    const overrideViolations = await nestExplicitInjectRule.run(
      makeContext(overrideCwd),
    );
    expect(overrideViolations).toHaveLength(1);
    expect(overrideViolations[0]).toMatchObject({
      code: "NEST-002",
      severity: "error",
      file: "src/users.service.ts",
      line: 6,
    });
    expect(overrideViolations[0]?.message).toContain("UsersService");
    expect(overrideViolations[0]?.message).toContain("repo");

    const omittedCwd = createTempProject({
      "package.json": nestPkgJson,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022" },
      }),
      "src/orders.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class Db {}",
        "@Injectable()",
        "export class OrdersService {",
        "  constructor(db: Db) {}",
        "}",
      ].join("\n"),
    });

    const omittedViolations = await nestExplicitInjectRule.run(
      makeContext(omittedCwd),
    );
    expect(omittedViolations).toHaveLength(1);
    expect(omittedViolations[0]).toMatchObject({
      code: "NEST-002",
      file: "src/orders.service.ts",
      line: 5,
    });
    expect(omittedViolations[0]?.message).toContain("OrdersService");
    expect(omittedViolations[0]?.message).toContain("db");
  });

  it("checks @Controller, @Injectable, @Module, and @Catch constructors across TSParameterProperty, plain Identifier, AssignmentPattern, and @Optional", async () => {
    const cwd = createTempProject({
      "package.json": nestPkgJson,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { emitDecoratorMetadata: false },
      }),
      "src/mixed.ts": [
        "import { Catch, Controller, Inject, Injectable, Module, Optional } from '@nestjs/common';",
        "class A {}",
        "class B {}",
        "class C {}",
        "",
        "@Controller('items')",
        "export class ItemsController {",
        "  constructor(",
        "    @Inject(A) private readonly okProp: A,",
        "    @Inject(B) okPlain: B,",
        "    private readonly missingProp: A,",
        "    missingPlain: B,",
        "    @Optional() @Inject(C) readonly okOpt?: C,",
        "    @Optional() @Inject(C) okDefault: C = new C(),",
        "    @Optional() missingWithOnlyOptional?: C,",
        "    missingDefault: C = new C(),",
        "  ) {}",
        "}",
        "",
        "@Injectable()",
        "export class CleanZeroArgService {",
        "  constructor() {}",
        "}",
        "",
        "@Module({})",
        "export class FeatureModule {",
        "  constructor(config: A) {}",
        "}",
        "",
        "@Catch()",
        "export class AllExceptionsFilter {",
        "  constructor(private readonly logger: B) {}",
        "}",
        "",
        "@Injectable()",
        "export class OverloadService {",
        "  constructor(a: A);",
        "  constructor(@Inject(A) a?: A) {}",
        "}",
      ].join("\n"),
    });

    const violations = await nestExplicitInjectRule.run(makeContext(cwd));
    expect(violations).toHaveLength(6);

    expect(
      violations.map((v) => ({
        file: v.file,
        line: v.line,
        hasMessage: v.message,
      })),
    ).toEqual([
      {
        file: "src/mixed.ts",
        line: 11,
        hasMessage: expect.stringContaining("missingProp"),
      },
      {
        file: "src/mixed.ts",
        line: 12,
        hasMessage: expect.stringContaining("missingPlain"),
      },
      {
        file: "src/mixed.ts",
        line: 15,
        hasMessage: expect.stringContaining("missingWithOnlyOptional"),
      },
      {
        file: "src/mixed.ts",
        line: 16,
        hasMessage: expect.stringContaining("missingDefault"),
      },
      {
        file: "src/mixed.ts",
        line: 27,
        hasMessage: expect.stringContaining("FeatureModule"),
      },
      {
        file: "src/mixed.ts",
        line: 32,
        hasMessage: expect.stringContaining("AllExceptionsFilter"),
      },
    ]);
  });

  it("supports aliased and namespace @nestjs/common imports as well as decorated ClassExpression", async () => {
    const cwd = createTempProject({
      "package.json": nestPkgJson,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { emitDecoratorMetadata: false },
      }),
      "src/aliased.ts": [
        "import { Injectable as NestInjectable, Inject as NestInject } from '@nestjs/common';",
        "import * as common from '@nestjs/common';",
        "class Dep {}",
        "",
        "@NestInjectable()",
        "export class AliasedGood {",
        "  constructor(@NestInject(Dep) private readonly dep: Dep) {}",
        "}",
        "",
        "@common.Injectable()",
        "export class NamespaceBad {",
        "  constructor(private readonly dep: Dep) {}",
        "}",
        "",
        "export const ExprBad = @NestInjectable() class ExprService {",
        "  constructor(dep: Dep) {}",
        "};",
      ].join("\n"),
    });

    const violations = await nestExplicitInjectRule.run(makeContext(cwd));
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => ({ file: v.file, line: v.line }))).toEqual([
      { file: "src/aliased.ts", line: 12 },
      { file: "src/aliased.ts", line: 16 },
    ]);
  });

  it("handles cyclic tsconfig extends safely, refuses path traversal outside cwd, and isolates monorepo apps independently", async () => {
    const outerDir = createTempProject({
      "outside-tsconfig.json": JSON.stringify({
        compilerOptions: { emitDecoratorMetadata: true },
      }),
    });

    const cwd = createTempProject({
      "package.json": JSON.stringify({ name: "monorepo", private: true }),
      "tsconfig.a.json": JSON.stringify({ extends: "./tsconfig.b.json" }),
      "tsconfig.b.json": JSON.stringify({ extends: "./tsconfig.a.json" }),
      "apps/api/package.json": nestPkgJson,
      "apps/api/tsconfig.json": JSON.stringify({
        compilerOptions: { emitDecoratorMetadata: true },
      }),
      "apps/api/src/api.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class Repo {}",
        "@Injectable()",
        "export class ApiService {",
        "  constructor(private readonly repo: Repo) {}",
        "}",
      ].join("\n"),
      "apps/worker/package.json": nestPkgJson,
      "apps/worker/tsconfig.json": JSON.stringify({
        extends: "../../tsconfig.a.json",
      }),
      "apps/worker/src/worker.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class Queue {}",
        "@Injectable()",
        "export class WorkerService {",
        "  constructor(private readonly queue: Queue) {}",
        "}",
      ].join("\n"),
      "apps/escape/package.json": nestPkgJson,
      "apps/escape/tsconfig.json": JSON.stringify({
        extends: path.relative(
          path.join(os.tmpdir(), "placeholder"),
          path.join(outerDir, "outside-tsconfig.json"),
        ),
      }),
      "apps/escape/src/escape.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class Svc {}",
        "@Injectable()",
        "export class EscapeService {",
        "  constructor(svc: Svc) {}",
        "}",
      ].join("\n"),
    });

    // Write exact relative traversal from apps/escape/tsconfig.json to outerDir/outside-tsconfig.json
    const escapeTsconfigPath = path.join(cwd, "apps/escape/tsconfig.json");
    writeFileSync(
      escapeTsconfigPath,
      JSON.stringify({
        extends: path.relative(
          path.dirname(escapeTsconfigPath),
          path.join(outerDir, "outside-tsconfig.json"),
        ),
      }),
      "utf8",
    );

    const violations = await nestExplicitInjectRule.run(makeContext(cwd));
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => v.file)).toEqual([
      "apps/escape/src/escape.service.ts",
      "apps/worker/src/worker.service.ts",
    ]);
  });

  it("respects nestjs.enabled false/true, ignores non-NestJS decorators, and skips test files", async () => {
    const disabledCwd = createTempProject({
      "package.json": nestPkgJson,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { emitDecoratorMetadata: false },
      }),
      "src/app.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class Dep {}",
        "@Injectable()",
        "export class AppService { constructor(dep: Dep) {} }",
      ].join("\n"),
    });

    expect(
      await nestExplicitInjectRule.run(
        makeContext(disabledCwd, { config: { nestjs: { enabled: false } } }),
      ),
    ).toEqual([]);

    const nonNestCwd = createTempProject({
      "package.json": JSON.stringify({ name: "plain-app" }),
      "src/di.ts": [
        "import { Injectable } from 'inversify';",
        "class Dep {}",
        "@Injectable()",
        "export class PlainService { constructor(dep: Dep) {} }",
      ].join("\n"),
      "src/app.service.spec.ts": [
        "import { Injectable } from '@nestjs/common';",
        "class Dep {}",
        "@Injectable()",
        "export class TestService { constructor(dep: Dep) {} }",
      ].join("\n"),
    });

    // Not auto-enabled without @nestjs/core
    expect(await nestExplicitInjectRule.run(makeContext(nonNestCwd))).toEqual(
      [],
    );

    // Even when force-enabled, non-@nestjs/common Injectable and *.spec.ts stay clean
    expect(
      await nestExplicitInjectRule.run(
        makeContext(nonNestCwd, { config: { nestjs: { enabled: true } } }),
      ),
    ).toEqual([]);
  });
});

describe("NEST-003 (NestJS forwardRef() and @Global() sprawl)", () => {
  it("never flags React.forwardRef or forwardRef imported from react, even alongside @nestjs/common imports", async () => {
    const cwd = createTempProject({
      "src/ui/button.tsx": [
        "import React, { forwardRef } from 'react';",
        "export const BtnA = React.forwardRef<HTMLButtonElement>((props, ref) => <button ref={ref} {...props} />);",
        "export const BtnB = forwardRef<HTMLButtonElement>((props, ref) => <button ref={ref} {...props} />);",
      ].join("\n"),
      "src/hybrid/widget.tsx": [
        "import React, { forwardRef } from 'react';",
        "import { Injectable } from '@nestjs/common';",
        "@Injectable()",
        "export class WidgetService {}",
        "export const WidgetA = React.forwardRef<HTMLDivElement>((p, r) => <div ref={r} {...p} />);",
        "export const WidgetB = forwardRef<HTMLDivElement>((p, r) => <div ref={r} {...p} />);",
      ].join("\n"),
    });

    const violations = await nestForwardRefAndGlobalRule.run(
      makeContext(cwd, { severity: "warn" }),
    );
    expect(violations).toEqual([]);
  });

  it("flags forwardRef() imported from @nestjs/common (named, aliased, and namespace)", async () => {
    const cwd = createTempProject({
      "src/orders/orders.module.ts": [
        "import { Module, forwardRef } from '@nestjs/common';",
        "class BillingModule {}",
        "@Module({ imports: [forwardRef(() => BillingModule)] })",
        "export class OrdersModule {}",
      ].join("\n"),
      "src/billing/billing.service.ts": [
        "import { Inject, Injectable, forwardRef as nestForwardRef } from '@nestjs/common';",
        "import * as common from '@nestjs/common';",
        "class OrdersService {}",
        "@Injectable()",
        "export class BillingService {",
        "  constructor(",
        "    @Inject(nestForwardRef(() => OrdersService)) private readonly a: OrdersService,",
        "    @Inject(common.forwardRef(() => OrdersService)) private readonly b: OrdersService,",
        "  ) {}",
        "}",
      ].join("\n"),
    });

    const violations = await nestForwardRefAndGlobalRule.run(
      makeContext(cwd, { severity: "warn" }),
    );
    expect(violations).toHaveLength(3);
    expect(violations.map((v) => ({ code: v.code, file: v.file, line: v.line }))).toEqual([
      { code: "NEST-003", file: "src/billing/billing.service.ts", line: 7 },
      { code: "NEST-003", file: "src/billing/billing.service.ts", line: 8 },
      { code: "NEST-003", file: "src/orders/orders.module.ts", line: 3 },
    ]);
  });

  it("allows @Global() inside default infrastructure paths and flags @Global() in domain/feature paths", async () => {
    const makeGlobalModule = (name: string) =>
      [
        "import { Global, Module } from '@nestjs/common';",
        "@Global()",
        "@Module({})",
        `export class ${name} {}`,
      ].join("\n");

    const cwd = createTempProject({
      "src/core/core.module.ts": makeGlobalModule("CoreModule"),
      "apps/api/src/db/db.module.ts": makeGlobalModule("DbModule"),
      "src/redis/redis.module.ts": makeGlobalModule("RedisModule"),
      "src/telemetry/telemetry.module.ts": makeGlobalModule("TelemetryModule"),
      "src/infra/infra.module.ts": makeGlobalModule("InfraModule"),
      "src/common/common.module.ts": makeGlobalModule("CommonModule"),
      "src/config/config.module.ts": makeGlobalModule("ConfigModule"),
      "src/database/database.module.ts": makeGlobalModule("DatabaseModule"),
      "src/billing/billing.module.ts": makeGlobalModule("BillingModule"),
      "src/core-billing/core-billing.module.ts": [
        "import * as common from '@nestjs/common';",
        "@common.Global()",
        "@common.Module({})",
        "export class CoreBillingModule {}",
      ].join("\n"),
    });

    const violations = await nestForwardRefAndGlobalRule.run(
      makeContext(cwd, { severity: "warn" }),
    );
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => ({ file: v.file, line: v.line }))).toEqual([
      { file: "src/billing/billing.module.ts", line: 2 },
      { file: "src/core-billing/core-billing.module.ts", line: 2 },
    ]);
    expect(violations[0]?.message).toContain("BillingModule");
    expect(violations[1]?.message).toContain("CoreBillingModule");
  });

  it("respects custom nestjs.globalAllowedPaths and skips when nestjs.enabled is false", async () => {
    const makeGlobalModule = (name: string) =>
      [
        "import { Global, Module } from '@nestjs/common';",
        "@Global()",
        "@Module({})",
        `export class ${name} {}`,
      ].join("\n");

    const cwd = createTempProject({
      "src/platform/platform.module.ts": makeGlobalModule("PlatformModule"),
      "apps/api/src/shared/auth/auth.module.ts": makeGlobalModule("SharedAuthModule"),
      "src/core/core.module.ts": makeGlobalModule("CoreModule"),
    });

    const violations = await nestForwardRefAndGlobalRule.run(
      makeContext(cwd, {
        severity: "warn",
        config: {
          nestjs: {
            globalAllowedPaths: ["platform", "src/shared/auth"],
          },
        },
      }),
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "NEST-003",
      file: "src/core/core.module.ts",
      line: 2,
    });

    expect(
      await nestForwardRefAndGlobalRule.run(
        makeContext(cwd, {
          severity: "warn",
          config: { nestjs: { enabled: false } },
        }),
      ),
    ).toEqual([]);
  });
});

describe("NEST-004 (NestJS controller ORM isolation & optional size cap)", () => {
  it("flags @Controller files importing runtime ORM/DB drivers (drizzle-orm, pg, pg-pool, postgres, @prisma/client, kysely, typeorm)", async () => {
    const cwd = createTempProject({
      "src/users.controller.ts": [
        "import { Controller, Get } from '@nestjs/common';",
        "import { eq } from 'drizzle-orm';",
        "import { pgTable } from 'drizzle-orm/pg-core';",
        "@Controller('users')",
        "export class UsersController {",
        "  @Get() list() { return [eq, pgTable]; }",
        "}",
      ].join("\n"),
      "src/orders.controller.ts": [
        "import { Controller } from '@nestjs/common';",
        "import { Pool } from 'pg';",
        "import PgPool from 'pg-pool';",
        "import postgres from 'postgres';",
        "@Controller('orders')",
        "export class OrdersController {",
        "  deps = [Pool, PgPool, postgres];",
        "}",
      ].join("\n"),
      "src/billing.controller.ts": [
        "import * as common from '@nestjs/common';",
        "import { PrismaClient } from '@prisma/client';",
        "import { Kysely } from 'kysely';",
        "import { DataSource } from 'typeorm';",
        "@common.Controller('billing')",
        "export class BillingController {",
        "  deps = [PrismaClient, Kysely, DataSource];",
        "}",
      ].join("\n"),
    });

    const violations = await nestControllerOrmIsolationRule.run(
      makeContext(cwd, { severity: "warn" }),
    );
    expect(violations).toHaveLength(8);
    expect(
      violations.map((v) => ({
        file: v.file,
        line: v.line,
        code: v.code,
      })),
    ).toEqual([
      { file: "src/billing.controller.ts", line: 2, code: "NEST-004" },
      { file: "src/billing.controller.ts", line: 3, code: "NEST-004" },
      { file: "src/billing.controller.ts", line: 4, code: "NEST-004" },
      { file: "src/orders.controller.ts", line: 2, code: "NEST-004" },
      { file: "src/orders.controller.ts", line: 3, code: "NEST-004" },
      { file: "src/orders.controller.ts", line: 4, code: "NEST-004" },
      { file: "src/users.controller.ts", line: 2, code: "NEST-004" },
      { file: "src/users.controller.ts", line: 3, code: "NEST-004" },
    ]);
  });

  it("allows type-only ORM imports in controllers, runtime ORM imports in @Injectable services, and non-NestJS @Controller decorators", async () => {
    const cwd = createTempProject({
      "src/users.controller.ts": [
        "import { Controller, Get } from '@nestjs/common';",
        "import type { SQL } from 'drizzle-orm';",
        "import { type Pool } from 'pg';",
        "@Controller('users')",
        "export class UsersController {",
        "  @Get() list(sql?: SQL, pool?: Pool) { return [sql, pool]; }",
        "}",
      ].join("\n"),
      "src/users.service.ts": [
        "import { Injectable } from '@nestjs/common';",
        "import { eq } from 'drizzle-orm';",
        "import { Pool } from 'pg';",
        "@Injectable()",
        "export class UsersService {",
        "  deps = [eq, Pool];",
        "}",
      ].join("\n"),
      "src/other.controller.ts": [
        "import { Controller } from 'routing-controllers';",
        "import { eq } from 'drizzle-orm';",
        "@Controller('/other')",
        "export class OtherController {",
        "  dep = eq;",
        "}",
      ].join("\n"),
    });

    const violations = await nestControllerOrmIsolationRule.run(
      makeContext(cwd, { severity: "warn" }),
    );
    expect(violations).toEqual([]);
  });

  it("enforces optional nestjs.maxControllerLines only when configured and only on controller files", async () => {
    const paddingLines = Array.from({ length: 20 }, (_, i) => `  // line ${i + 1}`);
    const bigControllerSource = [
      "import { Controller, Get } from '@nestjs/common';",
      "@Controller('reports')",
      "export class ReportsController {",
      ...paddingLines,
      "  @Get() get() { return 'ok'; }",
      "}",
    ].join("\n"); // 25 lines total

    const bigServiceSource = [
      "import { Injectable } from '@nestjs/common';",
      "@Injectable()",
      "export class ReportsService {",
      ...paddingLines,
      "  get() { return 'ok'; }",
      "}",
    ].join("\n"); // 25 lines total

    const exactCapController = [
      "import { Controller, Get } from '@nestjs/common';",
      "@Controller('health')",
      "export class HealthController {",
      "  @Get() ok() { return true; }",
      "}",
      "",
    ].join("\n"); // 5 lines with trailing newline

    const cwd = createTempProject({
      "src/reports.controller.ts": bigControllerSource,
      "src/reports.service.ts": bigServiceSource,
      "src/health.controller.ts": exactCapController,
    });

    // Unset maxControllerLines -> clean
    expect(
      await nestControllerOrmIsolationRule.run(
        makeContext(cwd, { severity: "warn" }),
      ),
    ).toEqual([]);

    // Configured maxControllerLines: 5 -> flags 25-line controller, leaves 5-line controller and 25-line service clean
    const violations = await nestControllerOrmIsolationRule.run(
      makeContext(cwd, {
        severity: "warn",
        config: {
          nestjs: { maxControllerLines: 5 },
        },
      }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "NEST-004",
      severity: "warn",
      file: "src/reports.controller.ts",
      line: 3,
    });
    expect(violations[0]?.message).toContain("ReportsController");
    expect(violations[0]?.message).toContain("25 lines");

    // Disabled NestJS -> clean
    expect(
      await nestControllerOrmIsolationRule.run(
        makeContext(cwd, {
          severity: "warn",
          config: {
            nestjs: { enabled: false, maxControllerLines: 5 },
          },
        }),
      ),
    ).toEqual([]);
  });
});
