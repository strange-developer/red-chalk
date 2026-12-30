import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig } from "../src/core/types.ts";
import { opsComposeHygieneRule } from "../src/rules/arch/ops-compose-hygiene.ts";
import { opsDockerfileHygieneRule } from "../src/rules/arch/ops-dockerfile-hygiene.ts";
import { opsGithubActionsHygieneRule } from "../src/rules/arch/ops-github-actions-hygiene.ts";
import { testConfigHygieneRule } from "../src/rules/arch/test-config-hygiene.ts";
import { testNoMockedApiE2eRule } from "../src/rules/static/test-no-mocked-api-e2e.ts";

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-wave3-ops-test-"));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

function makeConfig(
  overrides: Partial<ResolvedRedChalkConfig> = {},
): ResolvedRedChalkConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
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

describe("Wave 3 rule metadata completeness", () => {
  it("exposes complete metadata for all 5 rules", () => {
    const rules = [
      { rule: opsDockerfileHygieneRule, code: "OPS-001", tier: "arch", severity: "error" },
      { rule: opsComposeHygieneRule, code: "OPS-002", tier: "arch", severity: "warn" },
      { rule: opsGithubActionsHygieneRule, code: "OPS-003", tier: "arch", severity: "warn" },
      { rule: testConfigHygieneRule, code: "TEST-003", tier: "arch", severity: "warn" },
      { rule: testNoMockedApiE2eRule, code: "TEST-004", tier: "static", severity: "warn" },
    ] as const;

    for (const entry of rules) {
      expect(entry.rule.code).toBe(entry.code);
      expect(entry.rule.tier).toBe(entry.tier);
      expect(entry.rule.defaultSeverity).toBe(entry.severity);
      expect(entry.rule.title.length).toBeGreaterThan(5);
      expect(entry.rule.description.length).toBeGreaterThan(20);
      expect(entry.rule.remediation.length).toBeGreaterThan(20);
      expect(entry.rule.configKeys.length).toBeGreaterThan(0);
      expect(entry.rule.examples.bad.length).toBeGreaterThan(5);
      expect(entry.rule.examples.good.length).toBeGreaterThan(5);
      expect(entry.rule.examples.lang).toBeTruthy();
      expect(entry.rule.docsUrl).toBe(`docs/rules.md#${entry.code.toLowerCase()}`);
    }
  });
});

describe("OPS-001 (ops-dockerfile-hygiene)", () => {
  it("flags missing USER, root USER, signal-swallowing CMD, readiness HEALTHCHECK, fetch without timeout, and missing .dockerignore", async () => {
    const cwd = createTempProject({
      Dockerfile: [
        "FROM node:22-alpine AS builder",
        "WORKDIR /build",
        "RUN npm ci && npm run build",
        "",
        "FROM node:22-alpine AS runner",
        "WORKDIR /app",
        "COPY --from=builder /build/dist ./dist",
        'HEALTHCHECK --interval=30s \\',
        "  # probe readiness",
        '  CMD node -e "fetch(\'http://localhost:3000/api/ready\')"',
        'CMD ["npm", "start"]',
      ].join("\n"),
    });

    const violations = await opsDockerfileHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations.every((v) => v.code === "OPS-001")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#ops-001")).toBe(true);

    const dockerViolations = violations.filter((v) => v.file === "Dockerfile");
    const ignoreViolations = violations.filter((v) => v.file === ".dockerignore");

    expect(dockerViolations).toHaveLength(4);
    expect(dockerViolations.map((v) => v.line)).toEqual([5, 8, 8, 11]);
    expect(dockerViolations[0]?.message).toContain("no `USER`");
    expect(dockerViolations[1]?.message).toContain("readiness");
    expect(dockerViolations[2]?.message).toContain("AbortSignal.timeout");
    expect(dockerViolations[3]?.message).toContain("signal-swallowing");

    expect(ignoreViolations).toHaveLength(1);
    expect(ignoreViolations[0]?.message).toContain("Missing `.dockerignore`");
  });

  it("flags final USER root / 0:0, shell-form CMD, and incomplete .dockerignore", async () => {
    const cwd = createTempProject({
      "Dockerfile.prod": [
        "FROM node:22-alpine",
        "USER node",
        "USER 0:0",
        "CMD node dist/server.js",
      ].join("\n"),
      "api.Dockerfile": [
        "FROM node:22-alpine",
        "USER root",
        'CMD ["pnpm", "start"]',
      ].join("\n"),
      ".dockerignore": [
        "node_modules",
        ".git",
        ".env.*",
        "*.pem",
      ].join("\n"),
    });

    const violations = await opsDockerfileHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    const prodV = violations.filter((v) => v.file === "Dockerfile.prod");
    expect(prodV).toHaveLength(2);
    expect(prodV.map((v) => v.line)).toEqual([3, 4]);
    expect(prodV[0]?.message).toContain("USER 0:0");
    expect(prodV[1]?.message).toContain("shell-form `CMD`");

    const apiV = violations.filter((v) => v.file === "api.Dockerfile");
    expect(apiV).toHaveLength(2);
    expect(apiV.map((v) => v.line)).toEqual([2, 3]);
    expect(apiV[0]?.message).toContain("USER root");
    expect(apiV[1]?.message).toContain("pnpm");

    const ignoreV = violations.filter((v) => v.file === ".dockerignore");
    expect(ignoreV).toHaveLength(1);
    expect(ignoreV[0]?.message).toContain(".env*");
    expect(ignoreV[0]?.message).toContain("*.key");
    expect(ignoreV[0]?.message).toContain("*.dump");
    expect(ignoreV[0]?.message).not.toContain("*.pem");
  });

  it("ignores builder-stage issues and passes clean final stages, distroless :nonroot, tini ENTRYPOINT, and equivalent .dockerignore globs", async () => {
    const cwd = createTempProject({
      Dockerfile: [
        "FROM node:22-alpine AS builder",
        "USER root",
        'HEALTHCHECK CMD node -e "fetch(\'http://localhost:3000/ready\')"',
        "CMD npm start",
        "",
        "FROM node:22-alpine AS runner",
        "USER root",
        "RUN apk add --no-cache tini",
        "USER node",
        'HEALTHCHECK CMD node -e "fetch(\'http://localhost:3000/healthz\', { signal: AbortSignal.timeout(3000) }).then(r => process.exit(r.ok ? 0 : 1))"',
        'CMD ["node", "dist/server.js"]',
      ].join("\n"),
      "apps/worker/Dockerfile": [
        "FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:abcdef123456",
        'CMD ["dist/worker.js"]',
      ].join("\n"),
      "apps/tini/Dockerfile": [
        "FROM node:22-alpine",
        "USER 1001:1001",
        'ENTRYPOINT ["/sbin/tini", "--"]',
        'CMD ["npm", "start"]',
      ].join("\n"),
      ".dockerignore": [
        "# Ignore secrets & dumps",
        "**/.env*",
        "!.env.example",
        "**/*.pem",
        "**/*.key",
        "**/*.dump",
      ].join("\n"),
    });

    const violations = await opsDockerfileHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });

  it("accepts .env + .env.* combo and AbortController in HEALTHCHECK", async () => {
    const cwd = createTempProject({
      Dockerfile: [
        "FROM node:22-alpine",
        "USER node",
        'HEALTHCHECK CMD node -e "const ac = new AbortController(); setTimeout(() => ac.abort(), 2000); fetch(\'http://localhost:3000/livez\', { signal: ac.signal })"',
        'ENTRYPOINT ["node", "dist/index.js"]',
        'CMD ["--port", "3000"]',
      ].join("\n"),
      ".dockerignore": [
        ".env",
        ".env.*",
        "*.pem",
        "*.key",
        "*.dump",
      ].join("\n"),
    });

    const violations = await opsDockerfileHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "error",
    });

    expect(violations).toEqual([]);
  });
});

describe("OPS-002 (ops-compose-hygiene)", () => {
  it("flags :latest images, untagged images, non-loopback DB/cache ports (short & long syntax), and CI major.minor drift", async () => {
    const cwd = createTempProject({
      "docker-compose.yml": [
        "services:",
        "  api:",
        "    image: myorg/api:latest",
        "    ports:",
        '      - "3000:3000"',
        "  worker:",
        "    image: registry.internal:5000/worker",
        "  db:",
        "    image: postgres:16.2-alpine",
        "    ports:",
        '      - "5432:5432"',
        "  cache:",
        "    image: redis:7.2-alpine",
        "    ports:",
        '      - "0.0.0.0:6379:6379"',
        "  valkey:",
        "    image: valkey/valkey:8.0-alpine",
        "    ports:",
        "      - target: 6379",
        "        published: 6380",
      ].join("\n"),
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    services:",
        "      postgres:",
        "        image: postgres:16.4-alpine",
        "      redis:",
        "        image: redis:7.4-alpine",
        "      valkey:",
        "        image: valkey/valkey:8.1-alpine",
      ].join("\n"),
    });

    const violations = await opsComposeHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations.every((v) => v.code === "OPS-002")).toBe(true);
    expect(violations.every((v) => v.file === "docker-compose.yml")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#ops-002")).toBe(true);

    // 2 image pin issues (lines 3, 7) + 3 port exposure issues (lines 11, 15, 19) + 3 CI drift issues (lines 9, 13, 17)
    expect(violations).toHaveLength(8);
    expect(violations.map((v) => v.line)).toEqual([3, 7, 9, 11, 13, 15, 17, 19]);
    expect(violations[0]?.message).toContain(":latest");
    expect(violations[1]?.message).toContain("untagged");
    expect(violations[2]?.message).toContain("postgres 16.2");
    expect(violations[2]?.message).toContain("postgres 16.4");
    expect(violations[3]?.message).toContain("5432:5432");
    expect(violations[4]?.message).toContain("redis 7.2");
    expect(violations[4]?.message).toContain("redis 7.4");
    expect(violations[5]?.message).toContain("0.0.0.0:6379:6379");
    expect(violations[6]?.message).toContain("valkey 8.0");
    expect(violations[6]?.message).toContain("valkey 8.1");
    expect(violations[7]?.message).toContain("host_ip");
  });

  it("passes pinned/digest/variable images, loopback ports, non-DB ports, pgvector major match, and omits cap_drop/no-new-privileges", async () => {
    const cwd = createTempProject({
      "compose.yaml": [
        "services:",
        "  web:",
        "    image: nginx:1.27-alpine",
        "    ports:",
        '      - "8080:80"',
        "  app:",
        "    image: ${APP_IMAGE}",
        "  digest-svc:",
        "    image: ghcr.io/org/svc@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "  db:",
        "    image: pgvector/pgvector:pg16",
        "    ports:",
        '      - "127.0.0.1:5432:5432"',
        '      - "${DB_BIND_IP:-127.0.0.1}:5433:5432"',
        "  redis:",
        "    image: redis:7.2-alpine",
        "    ports:",
        "      - target: 6379",
        "        published: 6379",
        '        host_ip: "127.0.0.1"',
        "  mysql:",
        "    image: mysql:8.4",
        "    ports:",
        '      - "[::1]:3306:3306"',
      ].join("\n"),
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    services:",
        "      postgres:",
        "        image: postgres:16-alpine",
        "      redis:",
        "        image: redis:7.2-alpine",
      ].join("\n"),
    });

    const violations = await opsComposeHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations).toEqual([]);
  });

  it("detects postgres major drift for pgvector vs postgres workflow service", async () => {
    const cwd = createTempProject({
      "docker-compose.dev.yaml": [
        "services:",
        "  db:",
        "    image: pgvector/pgvector:pg16",
        "    ports:",
        '      - "localhost:5432:5432"',
      ].join("\n"),
      ".github/workflows/test.yaml": [
        "jobs:",
        "  e2e:",
        "    runs-on: ubuntu-latest",
        "    services:",
        "      pg:",
        "        image: postgres:15.8-alpine",
      ].join("\n"),
    });

    const violations = await opsComposeHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations).toHaveLength(1);
    expect(violations[0]?.line).toBe(3);
    expect(violations[0]?.message).toContain("postgres 16");
    expect(violations[0]?.message).toContain("postgres 15.8");
  });
});

describe("OPS-003 (ops-github-actions-hygiene)", () => {
  it("flags missing timeout-minutes, unfrozen installs, # zizmor: ignore, node-version drift, and release cancel-in-progress", async () => {
    const cwd = createTempProject({
      ".nvmrc": "22.12.0\n",
      ".github/workflows/release.yml": [
        "name: Release",
        "concurrency:",
        "  group: release",
        "  cancel-in-progress: true",
        "jobs:",
        "  publish:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4 # zizmor: ignore[unpinned-uses]",
        "      - uses: actions/setup-node@v4",
        "        with:",
        "          node-version: 20",
        "      - run: |",
        "          echo starting",
        "          pnpm install",
        "          yarn install",
        "          npm install --omit dev # install deps",
      ].join("\n"),
    });

    const violations = await opsGithubActionsHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations.every((v) => v.code === "OPS-003")).toBe(true);
    expect(violations.every((v) => v.file === ".github/workflows/release.yml")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#ops-003")).toBe(true);

    // Line 4: cancel-in-progress: true
    // Line 6: missing timeout-minutes
    // Line 9: # zizmor: ignore
    // Line 12: node-version: 20 vs .nvmrc 22
    // Lines 15, 16, 17: pnpm install, yarn install, npm install
    expect(violations).toHaveLength(7);
    expect(violations.map((v) => v.line)).toEqual([4, 6, 9, 12, 15, 16, 17]);
    expect(violations[0]?.message).toContain("cancel-in-progress: true");
    expect(violations[1]?.message).toContain("timeout-minutes");
    expect(violations[2]?.message).toContain("zizmor: ignore");
    expect(violations[3]?.message).toContain("Node 20");
    expect(violations[3]?.message).toContain(".nvmrc");
    expect(violations[4]?.message).toContain("pnpm install");
    expect(violations[5]?.message).toContain("yarn install");
    expect(violations[6]?.message).toContain("npm install");
  });

  it("flags release/deploy workflow missing concurrency cancel-in-progress: false, while ignoring ordinary ci.yml", async () => {
    const cwd = createTempProject({
      "package.json": JSON.stringify({ engines: { node: ">=22.0.0" } }),
      ".github/workflows/deploy-prod.yaml": [
        "name: Production",
        "jobs:",
        "  deploy:",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 20",
        "    steps:",
        "      - run: pnpm install --frozen-lockfile",
      ].join("\n"),
      ".github/workflows/ci.yml": [
        "name: CI",
        "concurrency:",
        "  group: ci-${{ github.ref }}",
        "  cancel-in-progress: true",
        "jobs:",
        "  call-lint:",
        "    uses: ./.github/workflows/reusable-lint.yml",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 15",
        "    steps:",
        "      - uses: actions/setup-node@v4",
        "        with:",
        "          node-version-file: .nvmrc",
        "      - uses: actions/setup-node@v4",
        "        with:",
        "          node-version: ${{ matrix.node }}",
        "      - uses: actions/setup-node@v4",
        "        with:",
        '          node-version: "22.x"',
        "      - run: pnpm install --frozen-lockfile",
        "      - run: yarn install --immutable",
        "      - run: npm ci",
        "      - run: npm install -g turbo",
        "      - run: npm install typescript",
        "      - run: pnpm add -D vitest",
      ].join("\n"),
      ".github/workflows/pr-policy.yml": [
        "name: PR Policy",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 5",
        "    steps:",
        "      - run: echo ok",
      ].join("\n"),
    });

    const violations = await opsGithubActionsHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "OPS-003",
      file: ".github/workflows/deploy-prod.yaml",
      line: 1,
    });
    expect(violations[0]?.message).toContain("cancel-in-progress: false");
  });

  it("passes a clean release workflow with cancel-in-progress: false and matching .node-version", async () => {
    const cwd = createTempProject({
      ".node-version": "22\n",
      ".github/workflows/publish.yml": [
        "name: Publish Package",
        "concurrency:",
        "  group: publish",
        "  cancel-in-progress: false",
        "jobs:",
        "  publish:",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 10",
        "    steps:",
        "      - uses: actions/setup-node@v4",
        "        with:",
        "          node-version: 22",
        "      - run: pnpm install --frozen-lockfile && pnpm build",
      ].join("\n"),
    });

    const violations = await opsGithubActionsHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations).toEqual([]);
  });
});

describe("TEST-003 (test-config-hygiene)", () => {
  it("flags Vitest allowOnly: true and missing restoreMocks/mockReset or unstubEnvs", async () => {
    const cwd = createTempProject({
      "vitest.config.ts": [
        'import { defineConfig } from "vitest/config";',
        "export default defineConfig({",
        "  test: {",
        "    allowOnly: true,",
        '    environment: "node",',
        "  },",
        "});",
      ].join("\n"),
      "apps/web/vitest.unit.config.ts": [
        'import { defineConfig } from "vitest/config";',
        "export default defineConfig({",
        "  test: {",
        "    restoreMocks: true,",
        "  },",
        "});",
      ].join("\n"),
      "apps/api/vitest.config.mjs": [
        'import { defineConfig } from "vitest/config";',
        "export default defineConfig({",
        "  plugins: [],",
        "});",
      ].join("\n"),
    });

    const violations = await testConfigHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations.every((v) => v.code === "TEST-003")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#test-003")).toBe(true);

    const rootV = violations.filter((v) => v.file === "vitest.config.ts");
    expect(rootV).toHaveLength(2);
    expect(rootV.map((v) => v.line)).toEqual([3, 4]);
    expect(rootV[0]?.message).toContain("restoreMocks");
    expect(rootV[0]?.message).toContain("unstubEnvs");
    expect(rootV[1]?.message).toContain("allowOnly: true");

    const webV = violations.filter((v) => v.file === "apps/web/vitest.unit.config.ts");
    expect(webV).toHaveLength(1);
    expect(webV[0]?.line).toBe(3);
    expect(webV[0]?.message).toContain("unstubEnvs: true");

    const apiV = violations.filter((v) => v.file === "apps/api/vitest.config.mjs");
    expect(apiV).toHaveLength(1);
    expect(apiV[0]?.line).toBe(2);
    expect(apiV[0]?.message).toContain("missing a `test` block");
  });

  it("bails cleanly on Vitest mergeConfig and SpreadElement, and passes clean Vitest configs", async () => {
    const cwd = createTempProject({
      "apps/merged/vitest.config.ts": [
        'import { mergeConfig, defineConfig } from "vitest/config";',
        'import base from "../../vitest.base.ts";',
        "export default mergeConfig(base, defineConfig({ test: { environment: 'jsdom' } }));",
      ].join("\n"),
      "apps/spread-top/vitest.config.ts": [
        'import { defineConfig } from "vitest/config";',
        'import { base } from "./base";',
        "export default defineConfig({ ...base, test: { environment: 'node' } });",
      ].join("\n"),
      "apps/spread-test/vitest.config.ts": [
        'import { defineConfig } from "vitest/config";',
        'import { baseTest } from "./base";',
        "export default defineConfig({ test: { ...baseTest, environment: 'node' } });",
      ].join("\n"),
      "apps/clean-restore/vitest.config.ts": [
        'import { defineConfig } from "vitest/config";',
        "export default defineConfig({",
        "  test: {",
        "    restoreMocks: true,",
        "    unstubEnvs: true,",
        "  },",
        "});",
      ].join("\n"),
      "apps/clean-reset/vitest.config.ts": [
        'import { defineConfig } from "vitest/config";',
        "export default defineConfig({",
        "  test: {",
        "    mockReset: true,",
        "    unstubEnvs: true,",
        "  },",
        "});",
      ].join("\n"),
    });

    const violations = await testConfigHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations).toEqual([]);
  });

  it("flags Playwright missing/false forbidOnly and unconditional trace/video/screenshot 'on', while respecting spread bail-out on missing props", async () => {
    const cwd = createTempProject({
      "playwright.config.ts": [
        'import { defineConfig } from "@playwright/test";',
        "export default defineConfig({",
        "  use: {",
        '    trace: "on",',
        '    video: "on",',
        '    screenshot: "on",',
        "  },",
        "});",
      ].join("\n"),
      "apps/web/playwright.e2e.config.ts": [
        'import { defineConfig } from "@playwright/test";',
        "export default defineConfig({",
        "  forbidOnly: false,",
        "  use: {",
        "    ...sharedUse,",
        '    trace: "on",',
        "  },",
        "});",
      ].join("\n"),
      "apps/spread-clean/playwright.config.ts": [
        'import { defineConfig } from "@playwright/test";',
        "export default defineConfig({",
        "  ...basePlaywrightConfig,",
        "  use: {",
        '    trace: "on-first-retry",',
        '    video: "retain-on-failure",',
        '    screenshot: "only-on-failure",',
        "  },",
        "});",
      ].join("\n"),
      "apps/clean/playwright.config.ts": [
        'import { defineConfig } from "@playwright/test";',
        "export default defineConfig({",
        "  forbidOnly: !!process.env.CI,",
        "  use: {",
        '    trace: "on-first-retry",',
        '    video: "retain-on-failure",',
        '    screenshot: "only-on-failure",',
        "  },",
        "});",
      ].join("\n"),
    });

    const violations = await testConfigHygieneRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    const rootV = violations.filter((v) => v.file === "playwright.config.ts");
    expect(rootV).toHaveLength(4);
    expect(rootV.map((v) => v.line)).toEqual([2, 4, 5, 6]);
    expect(rootV[0]?.message).toContain("forbidOnly");
    expect(rootV[1]?.message).toContain('trace: "on"');
    expect(rootV[2]?.message).toContain('video: "on"');
    expect(rootV[3]?.message).toContain('screenshot: "on"');

    const webV = violations.filter(
      (v) => v.file === "apps/web/playwright.e2e.config.ts",
    );
    expect(webV).toHaveLength(2);
    expect(webV.map((v) => v.line)).toEqual([3, 6]);
    expect(webV[0]?.message).toContain("forbidOnly: false");
    expect(webV[1]?.message).toContain('trace: "on"');

    expect(
      violations.filter((v) => v.file.includes("clean")),
    ).toEqual([]);
  });
});

describe("TEST-004 (test-no-mocked-api-e2e)", () => {
  it("flags 2xx mutation stubs and multi-route full-spec 2xx first-party API stubbing", async () => {
    const cwd = createTempProject({
      "e2e/checkout.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("creates order", async ({ page }) => {',
        '  await page.route("**/api/orders", async (route) => {',
        '    if (route.request().method() === "POST") {',
        '      await route.fulfill({ json: { id: "ord-1" } });',
        "    }",
        "  });",
        "});",
      ].join("\n"),
      "tests/e2e/dashboard.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("renders dashboard with full mocked backend", async ({ page, context }) => {',
        '  await page.route("/api/profile", (route) => route.fulfill({ status: 200, json: { name: "A" } }));',
        '  await context.route(/\\/api\\/metrics/, (route) => route.fulfill({ json: { total: 42 } }));',
        "});",
      ].join("\n"),
      "src/orders.e2e.test.ts": [
        'test("handles mutation array check", async ({ page }) => {',
        '  await page.route("http://localhost:3000/api/items", async (route) => {',
        '    if (["PUT", "PATCH", "DELETE"].includes(route.request().method())) {',
        "      await route.fulfill({ status: 204 });",
        "    }",
        "  });",
        "});",
      ].join("\n"),
    });

    const violations = await testNoMockedApiE2eRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations.every((v) => v.code === "TEST-004")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#test-004")).toBe(true);
    expect(violations).toHaveLength(3);

    const checkoutV = violations.find((v) => v.file === "e2e/checkout.spec.ts");
    expect(checkoutV?.line).toBe(3);
    expect(checkoutV?.message).toContain("mutation route");

    const dashboardV = violations.find(
      (v) => v.file === "tests/e2e/dashboard.spec.ts",
    );
    expect(dashboardV?.line).toBe(3);
    expect(dashboardV?.message).toContain("stubs 2 first-party API routes");

    const ordersV = violations.find((v) => v.file === "src/orders.e2e.test.ts");
    expect(ordersV?.line).toBe(2);
    expect(ordersV?.message).toContain("mutation route");
  });

  it("exempts 4xx/5xx fault injection, route.fetch()/route.continue() passthrough, and third-party external API mocks", async () => {
    const cwd = createTempProject({
      "e2e/fault-injection.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("shows error banner on 500 and 429", async ({ page }) => {',
        '  await page.route("**/api/orders", (route) =>',
        '    route.fulfill({ status: 500, json: { error: "boom" } }),',
        "  );",
        '  await page.route("**/api/search", (route) =>',
        '    route.fulfill({ status: 429, body: "rate limited" }),',
        "  );",
        "});",
      ].join("\n"),
      "e2e/passthrough.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("inspects real response with route.fetch and route.continue", async ({ page, context }) => {',
        '  await page.route("**/api/orders", async (route) => {',
        "    const response = await route.fetch();",
        "    await route.fulfill({ response });",
        "  });",
        '  await context.route("**/api/profile", async (route) => {',
        "    await route.continue();",
        "  });",
        "});",
      ].join("\n"),
      "e2e/third-party.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("mocks Stripe and Slack external APIs", async ({ page }) => {',
        '  await page.route("https://api.stripe.com/v1/charges", (route) =>',
        "    route.fulfill({ status: 201, json: { id: 'ch_1' } }),",
        "  );",
        '  await page.route("https://api.stripe.com/api/v1/customers", (route) =>',
        "    route.fulfill({ status: 200, json: { id: 'cus_1' } }),",
        "  );",
        "});",
      ].join("\n"),
      "e2e/single-read.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("single read stub does not trigger multi-route or mutation check", async ({ page }) => {',
        '  await page.route("/api/feature-flags", (route) =>',
        "    route.fulfill({ status: 200, json: { beta: true } }),",
        "  );",
        "});",
      ].join("\n"),
    });

    const violations = await testNoMockedApiE2eRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: false,
      severity: "warn",
    });

    expect(violations).toEqual([]);
  });

  it("respects custom ux.apiPathPrefix and catches non-e2e-named Playwright spec files", async () => {
    const cwd = createTempProject({
      "tests/billing.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("mocks custom api prefix", async ({ page }) => {',
        '  await page.route("**/backend/v1/invoices", (route) => route.fulfill({ json: [] }));',
        '  await page.route("**/backend/v1/customers", (route) => route.fulfill({ json: [] }));',
        '  await page.route("**/api/unrelated", (route) => route.fulfill({ status: 201, json: {} }));',
        "});",
      ].join("\n"),
    });

    const violations = await testNoMockedApiE2eRule.run({
      cwd,
      config: makeConfig({
        ux: { ...DEFAULT_CONFIG.ux, apiPathPrefix: "/backend/v1/" },
      }),
      changedOnly: false,
      severity: "warn",
    });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "TEST-004",
      file: "tests/billing.spec.ts",
      line: 3,
    });
    expect(violations[0]?.message).toContain("stubs 2 first-party API routes");
  });
});

describe("Wave 3 resilience and changedOnly scoping", () => {
  it("handles malformed YAML/TS gracefully without throwing and respects changedOnly", async () => {
    const cwd = createTempProject({
      "docker-compose.yml": "services: [\n  broken: : :\n",
      ".github/workflows/broken.yml": "jobs: [\n  invalid: :\n",
      "vitest.config.ts": "export default defineConfig({ test: (;\n",
      "playwright.config.ts": "export default defineConfig({ use: (;\n",
      "e2e/broken.spec.ts": "await page.route('/api/x', (;\n",
      "e2e/untouched.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("a", async ({ page }) => {',
        '  await page.route("/api/orders", (r) => r.fulfill({ status: 201 }));',
        "});",
      ].join("\n"),
      "e2e/changed.spec.ts": [
        'import { test } from "@playwright/test";',
        'test("b", async ({ page }) => {',
        '  await page.route("/api/orders", (r) => r.fulfill({ status: 201 }));',
        "});",
      ].join("\n"),
    });

    expect(
      await opsComposeHygieneRule.run({
        cwd,
        config: DEFAULT_CONFIG,
        changedOnly: false,
        severity: "warn",
      }),
    ).toEqual([]);

    expect(
      await opsGithubActionsHygieneRule.run({
        cwd,
        config: DEFAULT_CONFIG,
        changedOnly: false,
        severity: "warn",
      }),
    ).toEqual([]);

    expect(
      await testConfigHygieneRule.run({
        cwd,
        config: DEFAULT_CONFIG,
        changedOnly: false,
        severity: "warn",
      }),
    ).toEqual([]);

    const e2eViolations = await testNoMockedApiE2eRule.run({
      cwd,
      config: DEFAULT_CONFIG,
      changedOnly: true,
      changedFiles: ["e2e/broken.spec.ts", "e2e/changed.spec.ts"],
      severity: "warn",
    });

    expect(e2eViolations).toHaveLength(1);
    expect(e2eViolations[0]).toMatchObject({
      code: "TEST-004",
      file: "e2e/changed.spec.ts",
      line: 3,
    });
  });
});

