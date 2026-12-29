import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, Rule, RuleContext } from "../src/core/types.ts";
import { secCryptoAndRedosRule } from "../src/rules/static/sec-crypto-and-redos.ts";
import { secDomXssSinksRule } from "../src/rules/static/sec-dom-xss-sinks.ts";
import { secEnvSecretFallbackRule } from "../src/rules/static/sec-env-secret-fallback.ts";
import { secSecretScannerGuardRule } from "../src/rules/static/sec-secret-scanner-guard.ts";
import { secStrictZodRequestsRule } from "../src/rules/static/sec-strict-zod-requests.ts";

function withTempWorkspace(
  files: Record<string, string>,
  fn: (cwd: string) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-sec-b-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(dir, relPath);
      mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileSync(absPath, content, "utf8");
    }
    return Promise.resolve(fn(dir)).finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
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

describe("Wave 2 Security Rules B (metadata)", () => {
  const rules: readonly Rule[] = [
    secStrictZodRequestsRule,
    secEnvSecretFallbackRule,
    secSecretScannerGuardRule,
    secDomXssSinksRule,
    secCryptoAndRedosRule,
  ];

  it("exports complete RuleMeta for SEC-006, SEC-007, SEC-008, SEC-010, SEC-011", () => {
    expect(rules.map((r) => r.code)).toEqual([
      "SEC-006",
      "SEC-007",
      "SEC-008",
      "SEC-010",
      "SEC-011",
    ]);
    for (const rule of rules) {
      expect(rule.tier).toBe("static");
      expect(rule.defaultSeverity).toBe("error");
      expect(rule.title.length).toBeGreaterThan(5);
      expect(rule.description.length).toBeGreaterThan(10);
      expect(rule.remediation.length).toBeGreaterThan(10);
      expect(rule.configKeys.length).toBeGreaterThan(0);
      expect(rule.examples.bad.length).toBeGreaterThan(0);
      expect(rule.examples.good.length).toBeGreaterThan(0);
      expect(rule.examples.lang).toBeDefined();
      expect(rule.docsUrl).toBe(`docs/rules.md#${rule.code.toLowerCase()}`);
    }
  });
});

describe("SEC-006 (sec-strict-zod-requests)", () => {
  it("is opt-in and returns no violations by default", async () => {
    await withTempWorkspace(
      {
        "src/schemas.ts": [
          'import { z } from "zod";',
          "export const CreateUserRequestSchema = z.object({ email: z.string() });",
        ].join("\n"),
      },
      async (cwd) => {
        const defaultViolations = await secStrictZodRequestsRule.run(
          makeContext(cwd),
        );
        expect(defaultViolations).toEqual([]);

        const falseViolations = await secStrictZodRequestsRule.run(
          makeContext(cwd, {
            security: { requireStrictZodRequests: false },
          }),
        );
        expect(falseViolations).toEqual([]);
      },
    );
  });

  it("flags non-strict exported request schemas and .passthrough() when enabled", async () => {
    await withTempWorkspace(
      {
        "src/api/users.ts": [
          'import { z } from "zod";',
          "export const CreateUserRequestSchema = z.object({ email: z.string() });",
          "export const UpdateUserBodySchema = z.object({ name: z.string() }).partial().refine(Boolean);",
          "export const ListUsersQuerySchema = z.object({ page: z.number() }).describe('query');",
          "export const UserIdParamsSchema = z.strictObject({ id: z.string() }).passthrough();",
          "export const PassthroughBodySchema = z.object({ a: z.string() }).strict().passthrough();",
        ].join("\n"),
        "src/api/zod-v4.ts": [
          'import { object } from "zod/v4";',
          "export const LoginRequestSchema = object({ token: {} });",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secStrictZodRequestsRule.run(
          makeContext(cwd, {
            security: { requireStrictZodRequests: true },
          }),
        );

        expect(
          violations.map((v) => ({ file: v.file, line: v.line, code: v.code })),
        ).toEqual([
          { file: "src/api/users.ts", line: 2, code: "SEC-006" },
          { file: "src/api/users.ts", line: 3, code: "SEC-006" },
          { file: "src/api/users.ts", line: 4, code: "SEC-006" },
          { file: "src/api/users.ts", line: 5, code: "SEC-006" },
          { file: "src/api/users.ts", line: 6, code: "SEC-006" },
          { file: "src/api/zod-v4.ts", line: 2, code: "SEC-006" },
        ]);
        expect(violations[3]?.message).toContain(".passthrough()");
      },
    );
  });

  it("allows .strict(), z.strictObject(), excluded schema names, non-zod files, and tests", async () => {
    await withTempWorkspace(
      {
        "src/api/good.ts": [
          'import { z } from "zod/v3";',
          "export const CreateUserRequestSchema = z.strictObject({ email: z.string() }).refine(Boolean);",
          "export const UpdateUserBodySchema = z.object({ name: z.string() }).strict();",
          "export const SearchQuerySchema = z.object({ q: z.string() }).transform((v) => v).strict();",
          "export const StripeWebhookRequestSchema = z.object({ type: z.string() });",
          "export const AuthCallbackQuerySchema = z.object({ code: z.string() });",
          "export const OAuthTokenBodySchema = z.object({ grant_type: z.string() });",
          "export const UserResponseBodySchema = z.object({ id: z.string() });",
          "const InternalRequestSchema = z.object({ secret: z.string() });",
          "export const UserSchema = z.object({ id: z.string() });",
          "export { InternalRequestSchema as _unused };",
        ].join("\n"),
        "src/api/mini.ts": [
          'import { strictObject } from "zod/mini";',
          "export const CreateOrderBodySchema = strictObject({ id: {} });",
        ].join("\n"),
        "src/api/non-zod.ts": [
          "const z = { object: (x: unknown) => x };",
          "export const CreateItemRequestSchema = z.object({ name: 'a' });",
        ].join("\n"),
        "src/api/users.test.ts": [
          'import { z } from "zod";',
          "export const TestRequestSchema = z.object({ id: z.string() });",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secStrictZodRequestsRule.run(
          makeContext(cwd, {
            security: { requireStrictZodRequests: true },
          }),
        );
        expect(violations).toEqual([]);
      },
    );
  });
});

describe("SEC-007 (sec-env-secret-fallback)", () => {
  it("flags non-empty hardcoded fallbacks for secret env vars including DATABASE_URL and REDIS_URL", async () => {
    await withTempWorkspace(
      {
        "src/config.ts": [
          'export const db = process.env.DATABASE_URL ?? "postgres://localhost/dev";',
          'export const redis = process.env.REDIS_URL || "redis://localhost:6379";',
          'export const jwt = process.env.JWT_SECRET ?? "dev-secret";',
          'export const apiKey = process.env["API_KEY"] || "sk-test-123";',
          'export const token = process.env.GITHUB_TOKEN ?? `fallback-token`;',
          'export const pwd = process.env.DB_PASSWORD || "hunter2";',
          'export const passwd = process.env.SMTP_PASSWD ?? "pass123";',
          'export const priv = process.env.PRIVATE_KEY ?? "pem";',
          'export const signing = process.env.SIGNING_KEY || "sig";',
          'export const enc = process.env.ENCRYPTION_KEY ?? "enc";',
          'export const clientSec = process.env.CLIENT_SECRET || "cli";',
          'export const webhookSec = process.env.WEBHOOK_SECRET ?? "wh";',
          'if (process.env.NODE_ENV === "production") {',
          '  const badInProd = process.env.AUTH_SECRET ?? "still-bad";',
          "  void badInProd;",
          "}",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secEnvSecretFallbackRule.run(makeContext(cwd));
        expect(violations.map((v) => v.line)).toEqual([
          1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14,
        ]);
        expect(violations.every((v) => v.code === "SEC-007")).toBe(true);
      },
    );
  });

  it("ignores empty-string normalizations, excluded non-secret env names, and NODE_ENV dev guards", async () => {
    await withTempWorkspace(
      {
        "src/safe-config.ts": [
          'export const emptyNullish = process.env.API_SECRET ?? "";',
          'export const emptyOr = process.env.JWT_SECRET || "";',
          'export const whitespaceOnly = process.env.JWT_SECRET ?? "   ";',
          "export const emptyTemplate = process.env.JWT_SECRET ?? ``;",
          'export const nextPub = process.env.NEXT_PUBLIC_API_KEY ?? "pk_123";',
          'export const vitePub = process.env.VITE_API_KEY ?? "pk_123";',
          'export const pub = process.env.PUBLIC_TOKEN ?? "pub";',
          'export const cra = process.env.REACT_APP_API_KEY ?? "cra";',
          'export const stripePub = process.env.STRIPE_PUBLISHABLE_KEY ?? "pk_test";',
          'export const prefix = process.env.API_KEY_PREFIX ?? "sk_";',
          'export const keyId = process.env.AWS_ACCESS_KEY_ID ?? "AKIA_DEV";',
          'export const keyIdCompact = process.env.JWT_KEYID ?? "kid-1";',
          'export const version = process.env.SECRET_VERSION ?? "v1";',
          'export const header = process.env.API_KEY_HEADER ?? "x-api-key";',
          'export const cookie = process.env.SESSION_TOKEN_COOKIE_NAME ?? "sid";',
          'export const envMode = process.env.TOKEN_ENV ?? "sandbox";',
          'export const urlPath = process.env.AUTH_URL_PATH ?? "/auth";',
          'export const timeout = process.env.TOKEN_TIMEOUT ?? "5000";',
          'export const ttl = process.env.SESSION_TOKEN_TTL ?? "3600";',
          'export const expiry = process.env.TOKEN_EXPIRES_IN ?? "15m";',
          'export const maxTokens = process.env.MAX_TOKENS ?? "4096";',
          'export const minPwd = process.env.MIN_PASSWORD_LENGTH ?? "12";',
          'export const redisPort = process.env.REDIS_PORT ?? "6379";',
          'export const redisHost = process.env.REDIS_HOST ?? "localhost";',
          'export const ternaryGuarded = process.env.NODE_ENV === "production" ? requireSecret() : (process.env.JWT_SECRET ?? "dev-only");',
          "export function loadSecret(isDev: boolean) {",
          '  if (process.env.NODE_ENV !== "production") {',
          '    return process.env.JWT_SECRET ?? "dev-secret";',
          "  }",
          "  if (isDev) {",
          '    return process.env.DATABASE_URL ?? "postgres://localhost/test";',
          "  }",
          "  return process.env.JWT_SECRET ?? requireSecret();",
          "}",
          "export function loadWithEarlyThrow() {",
          '  if (process.env.NODE_ENV === "production") {',
          '    throw new Error("missing secret");',
          "  }",
          '  return process.env.AUTH_SECRET ?? "local-dev";',
          "}",
          'function requireSecret(): string { throw new Error("missing"); }',
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secEnvSecretFallbackRule.run(makeContext(cwd));
        expect(violations).toEqual([]);
      },
    );
  });
});

describe("SEC-008 (sec-secret-scanner-guard)", () => {
  it("flags inline gitleaks:allow and pragma: allowlist secret outside configured canary paths", async () => {
    await withTempWorkspace(
      {
        "src/leaked.ts": [
          'const a = "placeholder"; // gitleaks:allow',
          "/*",
          " * pragma: allowlist secret",
          " */",
          'const b = "placeholder";',
        ].join("\n"),
        "src/canaries/fake-secret.ts": [
          'const canary = "canary-value"; // gitleaks:allow',
        ].join("\n"),
        "src/canary.spec.ts": [
          'const testVal = "test-value"; // pragma: allowlist secret',
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secSecretScannerGuardRule.run(
          makeContext(cwd, {
            security: {
              secretCanaryPaths: ["src/canaries"],
            },
          }),
        );

        expect(
          violations.map((v) => ({ file: v.file, line: v.line, code: v.code })),
        ).toEqual([
          { file: "src/leaked.ts", line: 1, code: "SEC-008" },
          { file: "src/leaked.ts", line: 3, code: "SEC-008" },
        ]);
      },
    );
  });

  it("flags commit-SHA entries in .gitleaksignore while allowing comments and non-SHA entries", async () => {
    await withTempWorkspace(
      {
        ".gitleaksignore": [
          "# Comment line",
          "",
          "0123456789abcdef0123456789abcdef01234567",
          "0123456789abcdef0123456789abcdef01234567:src/app.ts:generic-api-key:12",
          "deadbeef:src/other.ts:generic-api-key:4",
          "src/fixtures/doc.ts:generic-api-key:10",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secSecretScannerGuardRule.run(makeContext(cwd));
        expect(
          violations.map((v) => ({ file: v.file, line: v.line, code: v.code })),
        ).toEqual([
          { file: ".gitleaksignore", line: 3, code: "SEC-008" },
          { file: ".gitleaksignore", line: 4, code: "SEC-008" },
          { file: ".gitleaksignore", line: 5, code: "SEC-008" },
        ]);
      },
    );
  });

  it("flags overly broad .gitleaks.toml allowlists and passes narrow blocks with both rules and regexes", async () => {
    await withTempWorkspace(
      {
        ".gitleaks.toml": [
          "[allowlist]",
          'description = "bad broad paths only"',
          'paths = ["src/legacy/.*"]',
          "",
          "[[allowlists]]",
          'description = "bad commits with only rules"',
          'commits = ["0123456789abcdef0123456789abcdef01234567"]',
          'rules = ["generic-api-key"]',
          "",
          "[[allowlists]]",
          'description = "bad empty narrowing arrays"',
          'paths = ["src/foo.ts"]',
          "rules = []",
          "regexes = []",
          "",
          "[[allowlists]]",
          'description = "good narrowed allowlist"',
          "paths = [",
          '  "src/examples/.*",',
          "]",
          "ruleIDs = [",
          '  "generic-api-key",',
          "]",
          "regexes = [",
          "  '''EXAMPLE_KEY_[0-9]+''',",
          "]",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secSecretScannerGuardRule.run(makeContext(cwd));
        expect(
          violations.map((v) => ({ file: v.file, line: v.line, code: v.code })),
        ).toEqual([
          { file: ".gitleaks.toml", line: 1, code: "SEC-008" },
          { file: ".gitleaks.toml", line: 5, code: "SEC-008" },
          { file: ".gitleaks.toml", line: 10, code: "SEC-008" },
        ]);
      },
    );
  });
});

describe("SEC-010 (sec-dom-xss-sinks)", () => {
  it("flags unsanitized dangerouslySetInnerHTML, innerHTML, outerHTML, and insertAdjacentHTML", async () => {
    await withTempWorkspace(
      {
        "src/View.tsx": [
          'import DOMPurify from "dompurify";',
          "export function Unsafe({ html, el }: { html: string; el: HTMLElement }) {",
          "  el.innerHTML = html;",
          "  el.innerHTML += html;",
          "  el.outerHTML = html;",
          "  el.outerHTML += html;",
          '  el.insertAdjacentHTML("beforeend", html);',
          "  let tainted = DOMPurify.sanitize(html);",
          "  tainted = html;",
          "  el.innerHTML = tainted;",
          "  return <div dangerouslySetInnerHTML={{ __html: html }} />;",
          "}",
          "const safeOuter = DOMPurify.sanitize('<b>ok</b>');",
          "export function Shadowed(safeOuter: string) {",
          "  return <section dangerouslySetInnerHTML={{ __html: safeOuter }} />;",
          "}",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secDomXssSinksRule.run(makeContext(cwd));
        expect(violations.map((v) => v.line)).toEqual([3, 4, 5, 6, 7, 10, 11, 15]);
        expect(violations.every((v) => v.code === "SEC-010")).toBe(true);
      },
    );
  });

  it("allows DOMPurify.sanitize(...), sanitized local variables, and innerHTML/outerHTML clearing", async () => {
    await withTempWorkspace(
      {
        "src/SafeView.tsx": [
          'import DOMPurify from "dompurify";',
          'import purify from "isomorphic-dompurify";',
          "export function Safe({ html, el }: { html: string; el: HTMLElement }) {",
          "  const clean = DOMPurify.sanitize(html);",
          "  const cleanIso = purify.sanitize(html);",
          "  const markup = { __html: DOMPurify.sanitize(html) };",
          '  el.innerHTML = "";',
          '  el.outerHTML = "";',
          "  el.innerHTML = DOMPurify.sanitize(html);",
          "  el.outerHTML = clean;",
          '  el.insertAdjacentHTML("afterbegin", DOMPurify.sanitize(html));',
          '  el.insertAdjacentHTML("beforeend", cleanIso);',
          "  el.textContent = html;",
          "  return (",
          "    <div>",
          "      <span dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />",
          "      <span dangerouslySetInnerHTML={{ __html: clean }} />",
          "      <span dangerouslySetInnerHTML={markup} />",
          "    </div>",
          "  );",
          "}",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secDomXssSinksRule.run(makeContext(cwd));
        expect(violations).toEqual([]);
      },
    );
  });
});

describe("SEC-011 (sec-crypto-and-redos)", () => {
  it("flags deprecated createCipher/createDecipher, non-AEAD ciphers, and dynamic RegExp patterns", async () => {
    await withTempWorkspace(
      {
        "src/crypto-bad.ts": [
          'import crypto, { createCipher, createDecipher, createCipheriv, createDecipheriv } from "node:crypto";',
          'const CBC_ALG = "aes-256-cbc";',
          'export function bad(key: Buffer, iv: Buffer, userInput: string, other: string) {',
          '  const c1 = createCipher("aes192", "pw");',
          '  const d1 = createDecipher("aes192", "pw");',
          '  const c2 = crypto.createCipher("aes-256-cbc", "pw");',
          '  const c3 = createCipheriv("aes-256-cbc", key, iv);',
          '  const d2 = createDecipheriv("aes-128-ecb", key, iv);',
          "  const c4 = crypto.createCipheriv(CBC_ALG, key, iv);",
          '  const c5 = createCipheriv("rc4", key, iv);',
          '  const c6 = createCipheriv("des-ede3-cbc", key, iv);',
          '  const c7 = createCipheriv("bf-cbc", key, iv);',
          '  const c8 = createCipheriv("cast5-cbc", key, iv);',
          '  const r1 = new RegExp(userInput, "i");',
          "  const r2 = RegExp(userInput);",
          "  const r3 = new RegExp(`^${userInput}/api$`);",
          '  const r4 = new RegExp("^" + userInput);',
          "  const r5 = new RegExp(`${RegExp.escape(userInput)}-${other}`);",
          "  return [c1, d1, c2, c3, d2, c4, c5, c6, c7, c8, r1, r2, r3, r4, r5];",
          "}",
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secCryptoAndRedosRule.run(makeContext(cwd));
        expect(violations.map((v) => v.line)).toEqual([
          4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18,
        ]);
        expect(violations.every((v) => v.code === "SEC-011")).toBe(true);
      },
    );
  });

  it("allows AEAD ciphers, non-crypto createCipheriv, static RegExp literals, and RegExp.escape(...)", async () => {
    await withTempWorkspace(
      {
        "src/crypto-good.ts": [
          'import crypto, { createCipheriv, createDecipheriv } from "node:crypto";',
          'const GCM_ALG = "aes-256-gcm";',
          'const STATIC_PAT = "^[a-z0-9_-]+$";',
          "function escapeHelper(raw: string): string {",
          "  return RegExp.escape(raw);",
          "}",
          "export function good(key: Buffer, iv: Buffer, userInput: string) {",
          '  const c1 = createCipheriv("aes-256-gcm", key, iv);',
          '  const d1 = createDecipheriv("aes-128-gcm", key, iv);',
          '  const c2 = crypto.createCipheriv("aes-256-ccm", key, iv);',
          '  const c3 = crypto.createCipheriv("aes-256-ocb", key, iv);',
          '  const c4 = createCipheriv("chacha20-poly1305", key, iv);',
          "  const c5 = createCipheriv(GCM_ALG, key, iv);",
          '  const r1 = new RegExp("^foo$", "i");',
          "  const r2 = new RegExp(`^bar$`);",
          "  const r3 = new RegExp(STATIC_PAT);",
          '  const r4 = new RegExp(/foo/, "g");',
          "  const r5 = new RegExp(RegExp.escape(userInput), 'i');",
          "  const r6 = new RegExp(`^${RegExp.escape(userInput)}/v1$`);",
          '  const r7 = new RegExp("^" + RegExp.escape(userInput) + "$");',
          "  const escaped = RegExp.escape(userInput);",
          "  const r8 = new RegExp(escaped);",
          "  const r9 = new RegExp(escapeHelper(userInput));",
          "  return [c1, d1, c2, c3, c4, c5, r1, r2, r3, r4, r5, r6, r7, r8, r9];",
          "}",
        ].join("\n"),
        "src/non-crypto.ts": [
          'function createCipheriv(alg: string) { return alg; }',
          'export const x = createCipheriv("aes-256-cbc");',
        ].join("\n"),
      },
      async (cwd) => {
        const violations = await secCryptoAndRedosRule.run(makeContext(cwd));
        expect(violations).toEqual([]);
      },
    );
  });
});
