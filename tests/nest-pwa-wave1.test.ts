import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, RuleContext } from "../src/core/types.ts";
import { nestBootstrapInvariantsRule } from "../src/rules/arch/nest-bootstrap-invariants.ts";
import { pwaManifestAndIconsRule } from "../src/rules/arch/pwa-manifest-and-icons.ts";
import { pwaSwSafetyRule } from "../src/rules/static/pwa-sw-safety.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string | Buffer>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-nest-pwa-w1-"));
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
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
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

describe("NEST-001 Wave 1 (custom validation & per-controller auth guards)", () => {
  const baseNestFiles = {
    "package.json": JSON.stringify({
      name: "api",
      dependencies: { "@nestjs/core": "^11.0.0" },
    }),
    "src/main.ts": [
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      "",
      "async function bootstrap() {",
      "  const app = await NestFactory.create(AppModule);",
      "  app.enableShutdownHooks();",
      "  app.useGlobalFilters(new AllExceptionsFilter());",
      "  await app.listen(3000);",
      "}",
      "bootstrap();",
    ].join("\n"),
  };

  it("accepts configured customValidationDecorators when actually used and fails when configured but unused", async () => {
    const usedCwd = createTempProject({
      ...baseNestFiles,
      "src/app.module.ts": [
        "import { Module } from '@nestjs/common';",
        "import { APP_GUARD } from '@nestjs/core';",
        "@Module({ providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })",
        "export class AppModule {}",
      ].join("\n"),
      "src/orders.controller.ts": [
        "import { Controller, Post } from '@nestjs/common';",
        "@Controller('orders')",
        "export class OrdersController {",
        "  @Post()",
        "  @ContractRoute({ input: CreateOrderSchema })",
        "  create() {}",
        "}",
      ].join("\n"),
    });

    const passViolations = await nestBootstrapInvariantsRule.run(
      makeContext(usedCwd, {
        config: {
          nestjs: {
            customValidationDecorators: ["ContractRoute"],
          },
        },
      }),
    );
    expect(passViolations).toEqual([]);

    // Configured customValidationDecorators that is NOT used anywhere must still fail!
    const unusedCwd = createTempProject({
      ...baseNestFiles,
      "src/app.module.ts": [
        "import { Module } from '@nestjs/common';",
        "import { APP_GUARD } from '@nestjs/core';",
        "@Module({ providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })",
        "export class AppModule {}",
      ].join("\n"),
      "src/orders.controller.ts": [
        "import { Controller, Post } from '@nestjs/common';",
        "@Controller('orders')",
        "export class OrdersController {",
        "  @Post()",
        "  create() {}",
        "}",
      ].join("\n"),
    });

    const failViolations = await nestBootstrapInvariantsRule.run(
      makeContext(unusedCwd, {
        config: {
          nestjs: {
            customValidationDecorators: ["ContractRoute"],
          },
        },
      }),
    );
    expect(failViolations).toHaveLength(1);
    expect(failViolations[0]).toMatchObject({
      code: "NEST-001",
      file: "src/main.ts",
      line: 5,
    });
    expect(failViolations[0]?.message).toContain("missing a global validation pipe");
  });

  it("accepts configured customValidationProviders via APP_INTERCEPTOR, useGlobalInterceptors, or @Module providers, and fails when unused", async () => {
    const appInterceptorCwd = createTempProject({
      ...baseNestFiles,
      "src/app.module.ts": [
        "import { Module } from '@nestjs/common';",
        "import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';",
        "@Module({",
        "  providers: [",
        "    { provide: APP_GUARD, useClass: AuthGuard },",
        "    { provide: APP_INTERCEPTOR, useClass: ContractRouteInterceptor },",
        "  ],",
        "})",
        "export class AppModule {}",
      ].join("\n"),
    });

    expect(
      await nestBootstrapInvariantsRule.run(
        makeContext(appInterceptorCwd, {
          config: {
            nestjs: {
              customValidationProviders: ["ContractRouteInterceptor"],
            },
          },
        }),
      ),
    ).toEqual([]);

    const globalInterceptorCwd = createTempProject({
      ...baseNestFiles,
      "src/main.ts": [
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.enableShutdownHooks();",
        "  app.useGlobalFilters(new AllExceptionsFilter());",
        "  app.useGlobalGuards(new AuthGuard());",
        "  app.useGlobalInterceptors(new ContractRouteInterceptor());",
        "  await app.listen(3000);",
        "}",
        "bootstrap();",
      ].join("\n"),
    });

    expect(
      await nestBootstrapInvariantsRule.run(
        makeContext(globalInterceptorCwd, {
          config: {
            nestjs: {
              customValidationProviders: ["ContractRouteInterceptor"],
            },
          },
        }),
      ),
    ).toEqual([]);

    const moduleProviderCwd = createTempProject({
      ...baseNestFiles,
      "src/app.module.ts": [
        "import { Module } from '@nestjs/common';",
        "import { APP_GUARD } from '@nestjs/core';",
        "@Module({",
        "  providers: [",
        "    { provide: APP_GUARD, useClass: AuthGuard },",
        "    ContractRouteInterceptor,",
        "  ],",
        "})",
        "export class AppModule {}",
      ].join("\n"),
    });

    expect(
      await nestBootstrapInvariantsRule.run(
        makeContext(moduleProviderCwd, {
          config: {
            nestjs: {
              customValidationProviders: ["ContractRouteInterceptor"],
            },
          },
        }),
      ),
    ).toEqual([]);

    // Configured provider never registered must fail
    const unusedProviderCwd = createTempProject({
      ...baseNestFiles,
      "src/app.module.ts": [
        "import { Module } from '@nestjs/common';",
        "import { APP_GUARD } from '@nestjs/core';",
        "@Module({ providers: [{ provide: APP_GUARD, useClass: AuthGuard }] })",
        "export class AppModule {}",
      ].join("\n"),
    });

    const unusedViolations = await nestBootstrapInvariantsRule.run(
      makeContext(unusedProviderCwd, {
        config: {
          nestjs: {
            customValidationProviders: ["ContractRouteInterceptor"],
          },
        },
      }),
    );
    expect(unusedViolations).toHaveLength(1);
    expect(unusedViolations[0]?.message).toContain("missing a global validation pipe");
  });

  it("enforces per-controller customAuthGuards with publicDecorators and publicControllers when no global guard is registered", async () => {
    const validMain = [
      "import { ValidationPipe } from '@nestjs/common';",
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      "async function bootstrap() {",
      "  const app = await NestFactory.create(AppModule);",
      "  app.enableShutdownHooks();",
      "  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));",
      "  app.useGlobalFilters(new AllExceptionsFilter());",
      "  await app.listen(3000);",
      "}",
      "bootstrap();",
    ].join("\n");

    const coveredCwd = createTempProject({
      "package.json": baseNestFiles["package.json"],
      "src/main.ts": validMain,
      "src/users.controller.ts": [
        "import { Controller, Get, UseGuards } from '@nestjs/common';",
        "@Controller('users')",
        "@UseGuards(SessionGuard)",
        "export class UsersController {",
        "  @Get()",
        "  list() {}",
        "}",
      ].join("\n"),
      "src/internal.controller.ts": [
        "import { Controller, Post, UseGuards } from '@nestjs/common';",
        "@Controller('internal')",
        "@UseGuards(S2sGuard)",
        "export class InternalController {",
        "  @Post('sync')",
        "  sync() {}",
        "}",
      ].join("\n"),
      "src/health.controller.ts": [
        "import { Controller, Get } from '@nestjs/common';",
        "@Controller('health')",
        "@Public()",
        "export class HealthController {",
        "  @Get()",
        "  check() {}",
        "}",
      ].join("\n"),
      "src/webhooks.controller.ts": [
        "import { Controller, Post } from '@nestjs/common';",
        "@Controller('webhooks')",
        "export class WebhooksController {",
        "  @Post()",
        "  handle() {}",
        "}",
      ].join("\n"),
      "src/mixed.controller.ts": [
        "import { Controller, Get, Post, UseGuards } from '@nestjs/common';",
        "@Controller('mixed')",
        "export class MixedController {",
        "  @Get('public')",
        "  @Public()",
        "  getPublic() {}",
        "  @Post('private')",
        "  @UseGuards(SessionGuard)",
        "  postPrivate() {}",
        "}",
      ].join("\n"),
    });

    const passViolations = await nestBootstrapInvariantsRule.run(
      makeContext(coveredCwd, {
        config: {
          nestjs: {
            customAuthGuards: ["SessionGuard", "S2sGuard"],
            publicControllers: ["WebhooksController"],
          },
        },
      }),
    );
    expect(passViolations).toEqual([]);

    // Zero controllers with customAuthGuards also passes (nothing unprotected)
    const zeroCtrlCwd = createTempProject({
      "package.json": baseNestFiles["package.json"],
      "src/main.ts": validMain,
    });
    expect(
      await nestBootstrapInvariantsRule.run(
        makeContext(zeroCtrlCwd, {
          config: {
            nestjs: {
              customAuthGuards: ["SessionGuard", "S2sGuard"],
            },
          },
        }),
      ),
    ).toEqual([]);

    // Now test failure pointing to exact unguarded @Controller AND exact unguarded route handler!
    const failingCwd = createTempProject({
      "package.json": baseNestFiles["package.json"],
      "src/main.ts": validMain,
      "src/users.controller.ts": [
        "import { Controller, Get, UseGuards } from '@nestjs/common';",
        "@Controller('users')",
        "@UseGuards(SessionGuard)",
        "export class UsersController {",
        "  @Get()",
        "  list() {}",
        "}",
      ].join("\n"),
      "src/billing.controller.ts": [
        "import { Controller, Get, UseGuards } from '@nestjs/common';",
        "@Controller('billing')",
        "@UseGuards(UnrecognizedGuard)",
        "export class BillingController {",
        "  @Get()",
        "  list() {}",
        "}",
      ].join("\n"),
      "src/account.controller.ts": [
        "import { Controller, Get, Post, UseGuards } from '@nestjs/common';",
        "@Controller('account')",
        "export class AccountController {",
        "  @Get('status')",
        "  @Public()",
        "  status() {}",
        "  @Post('delete')",
        "  removeAccount() {}",
        "}",
      ].join("\n"),
    });

    const failViolations = await nestBootstrapInvariantsRule.run(
      makeContext(failingCwd, {
        config: {
          nestjs: {
            customAuthGuards: ["SessionGuard", "S2sGuard"],
          },
        },
      }),
    );

    expect(failViolations).toHaveLength(2);
    const billingViolation = failViolations.find(
      (v) => v.file === "src/billing.controller.ts",
    );
    const accountViolation = failViolations.find(
      (v) => v.file === "src/account.controller.ts",
    );
    expect(billingViolation).toMatchObject({
      code: "NEST-001",
      file: "src/billing.controller.ts",
      line: 4,
      message: expect.stringContaining("BillingController"),
    });
    expect(accountViolation).toMatchObject({
      code: "NEST-001",
      file: "src/account.controller.ts",
      line: 8,
      message: expect.stringContaining("AccountController.removeAccount"),
    });
  });

  it("supports publicControllers matched by relative file path suffix and custom publicDecorators", async () => {
    const cwd = createTempProject({
      "package.json": baseNestFiles["package.json"],
      "src/main.ts": [
        "import { ValidationPipe } from '@nestjs/common';",
        "import { NestFactory } from '@nestjs/core';",
        "import { AppModule } from './app.module';",
        "async function bootstrap() {",
        "  const app = await NestFactory.create(AppModule);",
        "  app.enableShutdownHooks();",
        "  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));",
        "  app.useGlobalFilters(new AllExceptionsFilter());",
        "}",
        "bootstrap();",
      ].join("\n"),
      "src/public/status.controller.ts": [
        "import { Controller, Get } from '@nestjs/common';",
        "@Controller('status')",
        "export class StatusController {",
        "  @Get()",
        "  ping() {}",
        "}",
      ].join("\n"),
      "src/docs.controller.ts": [
        "import { Controller, Get } from '@nestjs/common';",
        "@Controller('docs')",
        "@OpenEndpoint()",
        "export class DocsController {",
        "  @Get()",
        "  index() {}",
        "}",
      ].join("\n"),
    });

    const violations = await nestBootstrapInvariantsRule.run(
      makeContext(cwd, {
        config: {
          nestjs: {
            customAuthGuards: ["SessionGuard"],
            publicDecorators: ["OpenEndpoint"],
            publicControllers: ["public/status.controller.ts"],
          },
        },
      }),
    );
    expect(violations).toEqual([]);
  });
});

describe("PWA-001 Wave 1 (Next.js App Router app/manifest.{ts,js})", () => {
  it("passes on Next.js monorepo apps/web/src/app/manifest.ts with valid icons and PNG IHDR in apps/web/public/", async () => {
    const cwd = createTempProject({
      "apps/web/src/app/manifest.ts": [
        'import type { MetadataRoute } from "next";',
        "",
        "const ICON_BASE = '/icons';",
        "",
        "export default function manifest(): MetadataRoute.Manifest {",
        "  return {",
        '    name: "Red Chalk Web",',
        '    short_name: "RedChalk",',
        '    start_url: "/",',
        '    display: "standalone",',
        '    theme_color: "#0f172a",',
        "    icons: [",
        "      {",
        "        src: `${ICON_BASE}/icon-192.png`,",
        '        sizes: "192x192",',
        '        type: "image/png",',
        '        purpose: "any",',
        "      },",
        "      {",
        '        src: "/icons/icon-512.png",',
        '        sizes: "512x512",',
        '        type: "image/png",',
        '        purpose: "any",',
        "      },",
        "      {",
        '        src: "/icons/icon-512-maskable.png",',
        '        sizes: "512x512",',
        '        type: "image/png",',
        '        purpose: "maskable",',
        "      },",
        "    ],",
        "  };",
        "}",
      ].join("\n"),
      "apps/web/public/icons/icon-192.png": makePngHeader(192, 192),
      "apps/web/public/icons/icon-512.png": makePngHeader(512, 512),
      "apps/web/public/icons/icon-512-maskable.png": makePngHeader(512, 512),
    });

    const violations = await pwaManifestAndIconsRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("supports arrow function default export and indirect identifier export in app/manifest.js", async () => {
    const cwd = createTempProject({
      "app/manifest.js": [
        "const manifest = () => ({",
        '  name: "Arrow PWA",',
        '  short_name: "Arrow",',
        '  start_url: "/",',
        '  display: "minimal-ui",',
        "  icons: [",
        '    { src: "/icon-192.png", sizes: "192x192", type: "image/png" },',
        '    { src: "/icon-512.png", sizes: "512x512", type: "image/png" },',
        "  ],",
        "});",
        "export default manifest;",
      ].join("\n"),
      "public/icon-192.png": makePngHeader(192, 192),
      "public/icon-512.png": makePngHeader(512, 512),
    });

    const violations = await pwaManifestAndIconsRule.run(makeContext(cwd));
    expect(violations).toEqual([]);
  });

  it("flags missing 512x512 icon, 'any maskable', mismatched PNG IHDR dimensions, and bad display in apps/web/src/app/manifest.ts", async () => {
    const cwd = createTempProject({
      "apps/web/src/app/manifest.ts": [
        'import type { MetadataRoute } from "next";',
        "",
        "export default function manifest(): MetadataRoute.Manifest {",
        "  return {",
        '    name: "Broken Web",',
        '    start_url: "/",',
        '    display: "browser",',
        "    icons: [",
        "      {",
        '        src: "/icons/icon-192.png",',
        '        sizes: "192x192",',
        '        type: "image/png",',
        '        purpose: "any maskable",',
        "      },",
        "    ],",
        "  };",
        "}",
      ].join("\n"),
      // Mismatched PNG dimensions: 128x128 instead of declared 192x192
      "apps/web/public/icons/icon-192.png": makePngHeader(128, 128),
    });

    const violations = await pwaManifestAndIconsRule.run(makeContext(cwd));
    expect(violations.every((v) => v.code === "PWA-001")).toBe(true);
    expect(
      violations.every((v) => v.file === "apps/web/src/app/manifest.ts"),
    ).toBe(true);

    const byMsg = (sub: string) =>
      violations.find((v) => v.message.includes(sub));

    expect(byMsg('unsupported `display: "browser"`')).toMatchObject({
      line: 7,
    });
    expect(byMsg("combines `any` and `maskable`")).toMatchObject({
      line: 13,
    });
    expect(byMsg("IHDR dimensions are `128x128`")).toMatchObject({
      line: 10,
    });
    expect(byMsg("missing a required `512x512` icon")).toMatchObject({
      line: 8,
    });
  });
});

describe("PWA-002 Wave 1 (Serwist, SerwistProvider, updateViaCache, and swPath bugfix)", () => {
  it("flags new Serwist({ skipWaiting: true }) and passes on skipWaiting: false or omitted", async () => {
    const badCwd = createTempProject({
      "apps/web/src/app/sw.ts": [
        'import { Serwist } from "serwist";',
        "",
        "const serwist = new Serwist({",
        "  precacheEntries: self.__SW_MANIFEST,",
        "  skipWaiting: true,",
        "  clientsClaim: true,",
        "});",
        "serwist.addEventListeners();",
      ].join("\n"),
    });

    const badViolations = await pwaSwSafetyRule.run(makeContext(badCwd));
    expect(badViolations).toHaveLength(1);
    expect(badViolations[0]).toMatchObject({
      code: "PWA-002",
      file: "apps/web/src/app/sw.ts",
      line: 5,
      message: expect.stringContaining("skipWaiting: true"),
    });

    const goodCwd = createTempProject({
      "apps/web/src/app/sw.ts": [
        'import { Serwist } from "serwist";',
        "",
        "const serwist = new Serwist({",
        "  precacheEntries: self.__SW_MANIFEST,",
        "  skipWaiting: false,",
        "  clientsClaim: true,",
        "});",
        "const serwistOmitted = new Serwist({",
        "  precacheEntries: self.__SW_MANIFEST,",
        "});",
        "serwist.addEventListeners();",
        "void serwistOmitted;",
      ].join("\n"),
    });

    expect(await pwaSwSafetyRule.run(makeContext(goodCwd))).toEqual([]);

    // Import-gating: unrelated local class named Serwist must NOT trigger
    const unrelatedCwd = createTempProject({
      "src/app/sw.ts": [
        "class Serwist { constructor(_opts: { skipWaiting?: boolean }) {} }",
        "export const s = new Serwist({ skipWaiting: true });",
      ].join("\n"),
    });
    expect(await pwaSwSafetyRule.run(makeContext(unrelatedCwd))).toEqual([]);
  });

  it("flags <SerwistProvider> when reloadOnOnline is omitted, true, or shorthand true, and passes when reloadOnOnline={false}", async () => {
    const cwd = createTempProject({
      "apps/web/src/app/omitted.tsx": [
        'import { SerwistProvider } from "@serwist/next/react";',
        "export function Layout({ children }: { children: React.ReactNode }) {",
        '  return <SerwistProvider swUrl="/sw.js">{children}</SerwistProvider>;',
        "}",
      ].join("\n"),
      "apps/web/src/app/explicit-true.tsx": [
        'import { SerwistProvider } from "@serwist/next/react";',
        "export function Layout({ children }: { children: React.ReactNode }) {",
        '  return <SerwistProvider swUrl="/sw.js" reloadOnOnline={true}>{children}</SerwistProvider>;',
        "}",
      ].join("\n"),
      "apps/web/src/app/shorthand.tsx": [
        'import { SerwistProvider } from "@serwist/next/react";',
        "export function Layout({ children }: { children: React.ReactNode }) {",
        '  return <SerwistProvider swUrl="/sw.js" reloadOnOnline>{children}</SerwistProvider>;',
        "}",
      ].join("\n"),
      "apps/web/src/app/safe.tsx": [
        'import { SerwistProvider } from "@serwist/next/react";',
        "export function Layout({ children }: { children: React.ReactNode }) {",
        '  return <SerwistProvider swUrl="/sw.js" reloadOnOnline={false}>{children}</SerwistProvider>;',
        "}",
      ].join("\n"),
      // Import-gated: non-Serwist component named SerwistProvider is clean
      "apps/web/src/app/unrelated.tsx": [
        "function SerwistProvider({ children }: { children: React.ReactNode }) { return <>{children}</>; }",
        "export function Layout({ children }: { children: React.ReactNode }) {",
        "  return <SerwistProvider>{children}</SerwistProvider>;",
        "}",
      ].join("\n"),
    });

    const violations = await pwaSwSafetyRule.run(makeContext(cwd));
    expect(violations).toHaveLength(3);
    expect(violations.map((v) => [v.file, v.line])).toEqual([
      ["apps/web/src/app/explicit-true.tsx", 3],
      ["apps/web/src/app/omitted.tsx", 3],
      ["apps/web/src/app/shorthand.tsx", 3],
    ]);
    expect(violations.every((v) => v.message.includes("reloadOnOnline"))).toBe(
      true,
    );
  });

  it('flags navigator.serviceWorker.register(...) without { updateViaCache: "none" } and passes when properly configured', async () => {
    const cwd = createTempProject({
      "src/register-bad.ts": [
        "export async function registerBad() {",
        '  await navigator.serviceWorker.register("/sw.js");',
        '  await navigator.serviceWorker.register("/sw.js", { scope: "/" });',
        '  await navigator.serviceWorker.register("/sw.js", { updateViaCache: "imports" });',
        "}",
      ].join("\n"),
      "src/register-good.ts": [
        'const SW_OPTS = { scope: "/", updateViaCache: "none" } as const;',
        "export async function registerGood(externalOpts: RegistrationOptions) {",
        '  await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });',
        '  await navigator.serviceWorker.register("/sw.js", SW_OPTS);',
        '  await navigator.serviceWorker.register("/sw.js", externalOpts);',
        '  await navigator.serviceWorker.register("/sw.js", { ...externalOpts });',
        "}",
      ].join("\n"),
    });

    const violations = await pwaSwSafetyRule.run(makeContext(cwd));
    expect(violations).toHaveLength(3);
    expect(violations.every((v) => v.file === "src/register-bad.ts")).toBe(true);
    expect(violations.map((v) => v.line)).toEqual([2, 3, 4]);
    expect(violations.every((v) => v.message.includes("updateViaCache"))).toBe(
      true,
    );
  });

  it("still scans client registration and <SerwistProvider> files when pwa.swPath is configured", async () => {
    const cwd = createTempProject({
      "apps/web/src/app/sw.ts": [
        'import { Serwist } from "serwist";',
        "const serwist = new Serwist({",
        "  precacheEntries: self.__SW_MANIFEST,",
        "  skipWaiting: false,",
        "});",
        "serwist.addEventListeners();",
      ].join("\n"),
      "apps/web/src/app/layout.tsx": [
        'import { SerwistProvider } from "@serwist/next/react";',
        "export default function RootLayout({ children }: { children: React.ReactNode }) {",
        '  return <SerwistProvider swUrl="/sw.js">{children}</SerwistProvider>;',
        "}",
      ].join("\n"),
      "apps/web/src/lib/register-sw.ts": [
        "export function initSw() {",
        '  return navigator.serviceWorker.register("/sw.js");',
        "}",
      ].join("\n"),
    });

    const violations = await pwaSwSafetyRule.run(
      makeContext(cwd, {
        config: {
          pwa: {
            enabled: true,
            swPath: "apps/web/src/app/sw.ts",
          },
        },
      }),
    );

    expect(violations).toHaveLength(2);
    expect(violations.map((v) => [v.file, v.line])).toEqual([
      ["apps/web/src/app/layout.tsx", 3],
      ["apps/web/src/lib/register-sw.ts", 2],
    ]);
  });

  it("flags Workbox unconditional skipWaiting() and withSerwist({ skipWaiting: true })", async () => {
    const cwd = createTempProject({
      "src/wb-sw.ts": [
        'import { skipWaiting } from "workbox-core";',
        "skipWaiting();",
      ].join("\n"),
      "next.config.ts": [
        'import withSerwistInit from "@serwist/next";',
        "export const withSerwist = withSerwistInit({",
        '  swSrc: "src/app/sw.ts",',
        '  swDest: "public/sw.js",',
        "  skipWaiting: true,",
        "});",
      ].join("\n"),
    });

    const violations = await pwaSwSafetyRule.run(makeContext(cwd));
    expect(violations).toHaveLength(2);
    expect(violations.map((v) => [v.file, v.line])).toEqual([
      ["next.config.ts", 5],
      ["src/wb-sw.ts", 2],
    ]);
  });
});
