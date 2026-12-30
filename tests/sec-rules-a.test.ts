import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type { ResolvedRedChalkConfig, Rule, Violation } from "../src/core/types.ts";
import { secBrowserStorageHygieneRule } from "../src/rules/static/sec-browser-storage-hygiene.ts";
import { secFetchRedirectRule } from "../src/rules/static/sec-fetch-redirect.ts";
import { secOpenRedirectRule } from "../src/rules/static/sec-open-redirect.ts";
import { secServerCookieFlagsRule } from "../src/rules/static/sec-server-cookie-flags.ts";
import { secTimingSafeCompareRule } from "../src/rules/static/sec-timing-safe-compare.ts";

async function runRuleOnFiles(
  rule: Rule,
  files: Readonly<Record<string, string>>,
  configOverrides?: Partial<ResolvedRedChalkConfig>,
): Promise<readonly Violation[]> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-sec-a-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(tempDir, relPath);
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, `${content}\n`, "utf8");
    }
    const config: ResolvedRedChalkConfig = {
      ...DEFAULT_CONFIG,
      ...configOverrides,
    };
    return await rule.run({
      cwd: tempDir,
      config,
      changedOnly: false,
      severity: "error",
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("Wave 2 Security rules A metadata completeness", () => {
  const rules: readonly Rule[] = [
    secTimingSafeCompareRule,
    secFetchRedirectRule,
    secBrowserStorageHygieneRule,
    secOpenRedirectRule,
    secServerCookieFlagsRule,
  ];

  it("exposes complete metadata, examples, and docs URLs for SEC-001..SEC-005", () => {
    expect(rules.map((r) => r.code)).toEqual([
      "SEC-001",
      "SEC-002",
      "SEC-003",
      "SEC-004",
      "SEC-005",
    ]);

    for (const rule of rules) {
      expect(rule.tier).toBe("static");
      expect(rule.defaultSeverity).toBe("error");
      expect(rule.title.length).toBeGreaterThan(10);
      expect(rule.description.length).toBeGreaterThan(20);
      expect(rule.remediation.length).toBeGreaterThan(20);
      expect(rule.configKeys.length).toBeGreaterThanOrEqual(3);
      expect(rule.examples.lang).toBe("ts");
      expect(rule.examples.bad.length).toBeGreaterThan(10);
      expect(rule.examples.good.length).toBeGreaterThan(10);
      expect(rule.docsUrl).toBe(`docs/rules.md#${rule.code.toLowerCase()}`);
    }
  });
});

describe("SEC-001 (sec-timing-safe-compare)", () => {
  it("flags non-constant-time comparisons on secrets/MACs in crypto and webhook contexts", async () => {
    const violations = await runRuleOnFiles(secTimingSafeCompareRule, {
      "src/webhooks/stripe.ts": [
        'import { createHmac } from "node:crypto";',
        "export function verify(payload: string, providedSignature: string, webhookSecret: string, headers: Record<string, string>) {",
        '  const expectedSignature = createHmac("sha256", webhookSecret).update(payload).digest("hex");',
        "  if (providedSignature === expectedSignature) return true;",
        '  if (headers["x-hub-signature-256"] !== expectedSignature) return false;',
        '  if (createHmac("sha256", webhookSecret).update(payload).digest("hex") == providedSignature) return true;',
        "  return false;",
        "}",
        "export function checkHashes(apiKeyHash: string, secretHash: string, tokenHash: string, expectedHmac: string, expectedDigest: string, raw: string) {",
        "  const a = apiKeyHash === raw;",
        "  const b = secretHash !== raw;",
        "  const c = tokenHash != raw;",
        "  const d = expectedHmac === raw;",
        "  const e = expectedDigest === raw;",
        "  return a && b && c && d && e;",
        "}",
      ].join("\n"),
    });

    expect(violations.map((v) => v.line)).toEqual([4, 5, 6, 10, 11, 12, 13, 14]);
    expect(violations.every((v) => v.code === "SEC-001")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#sec-001")).toBe(true);
  });

  it("exempts null, undefined, empty string, boolean, typeof, length/byteLength, prefix slices, and non-crypto UI code", async () => {
    const violations = await runRuleOnFiles(secTimingSafeCompareRule, {
      "src/webhooks/safe-checks.ts": [
        'import { createHmac } from "node:crypto";',
        "export function checkInputs(signature: string | null | undefined, expected: Buffer, provided: Buffer, event: { type: string }) {",
        "  if (signature === null || signature === undefined) return false;",
        '  if (signature === "" || typeof signature !== "string") return false;',
        "  if (expected.length !== provided.length) return false;",
        "  if (expected.byteLength !== provided.byteLength) return false;",
        "  if (Buffer.byteLength(signature) === 0) return false;",
        '  if (signature.slice(0, 7) === "sha256=") return true;',
        '  if (event.type === "payment_intent.succeeded") return true;',
        '  const ok = createHmac("sha256", "k").update("p").digest("hex").length === 64;',
        "  return ok === true;",
        "}",
      ].join("\n"),
      "src/ui/badge.ts": [
        "export function getVariant(token: string, key: string, hash: string, argSignature: string, otherSig: string, dailyDigest: string) {",
        '  if (token === "primary") return 1;',
        '  if (key === "Enter") return 2;',
        '  if (hash === "#top") return 3;',
        "  if (argSignature !== otherSig) return 4;",
        '  if (dailyDigest === "enabled") return 5;',
        "  return 0;",
        "}",
      ].join("\n"),
      "src/webhooks/stripe.test.ts": [
        'import { createHmac } from "node:crypto";',
        "export const testCmp = (signature: string, expectedSignature: string) => signature === expectedSignature;",
      ].join("\n"),
    });

    expect(violations).toEqual([]);
  });

  it("flags direct timingSafeEqual without length guard or fixed-size digests, and exempts guarded/digest pairs", async () => {
    const violations = await runRuleOnFiles(secTimingSafeCompareRule, {
      "src/crypto/bad.ts": [
        'import crypto, { createHash, timingSafeEqual } from "node:crypto";',
        "export function rawCall(a: Buffer, b: Buffer): boolean {",
        "  return timingSafeEqual(a, b);",
        "}",
        "export function nsCall(a: Buffer, b: Buffer): boolean {",
        "  return crypto.timingSafeEqual(a, b);",
        "}",
        "export function halfDigest(input: string, provided: Buffer): boolean {",
        '  const expected = createHash("sha256").update(input).digest();',
        "  return timingSafeEqual(expected, provided);",
        "}",
      ].join("\n"),
      "src/crypto/good.ts": [
        'import { createHash, timingSafeEqual } from "node:crypto";',
        "export function guardedIf(a: Buffer, b: Buffer): boolean {",
        "  if (a.byteLength !== b.byteLength) return false;",
        "  return timingSafeEqual(a, b);",
        "}",
        "export function guardedAnd(a: Buffer, b: Buffer): boolean {",
        "  return a.length === b.length && timingSafeEqual(a, b);",
        "}",
        "export function bothDigests(x: string, y: string): boolean {",
        '  const d1 = createHash("sha256").update(x).digest();',
        '  const d2 = createHash("sha256").update(y).digest();',
        "  return timingSafeEqual(d1, d2);",
        "}",
        "export function inlineDigests(x: string, y: string): boolean {",
        "  return timingSafeEqual(",
        '    createHash("sha256").update(x).digest(),',
        '    createHash("sha256").update(y).digest(),',
        "  );",
        "}",
      ].join("\n"),
      "src/crypto/non-crypto.ts": [
        "function timingSafeEqual(a: string, b: string) { return a.length === b.length; }",
        "export const res = timingSafeEqual('a', 'b');",
      ].join("\n"),
    });

    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      "src/crypto/bad.ts:3",
      "src/crypto/bad.ts:6",
      "src/crypto/bad.ts:10",
    ]);
  });

  it("enforces security.timingSafeHelper by flagging direct timingSafeEqual outside the configured helper", async () => {
    const violations = await runRuleOnFiles(
      secTimingSafeCompareRule,
      {
        "src/crypto/helper.ts": [
          'import { timingSafeEqual } from "node:crypto";',
          "export function safeCompare(a: Buffer, b: Buffer): boolean {",
          "  if (a.byteLength !== b.byteLength) return false;",
          "  return timingSafeEqual(a, b);",
          "}",
          "export function bypass(a: Buffer, b: Buffer): boolean {",
          "  if (a.byteLength !== b.byteLength) return false;",
          "  return timingSafeEqual(a, b);",
          "}",
        ].join("\n"),
        "src/crypto/caller.ts": [
          'import { timingSafeEqual } from "node:crypto";',
          "export function verifyDirect(a: Buffer, b: Buffer): boolean {",
          "  return a.length === b.length && timingSafeEqual(a, b);",
          "}",
        ].join("\n"),
      },
      {
        security: {
          timingSafeHelper: "safeCompare",
        },
      },
    );

    expect(violations.map((v) => `${v.file}:${v.line}`)).toEqual([
      "src/crypto/caller.ts:3",
      "src/crypto/helper.ts:8",
    ]);
    expect(violations[0]?.message).toContain("safeCompare");
  });
});

describe("SEC-002 (sec-fetch-redirect)", () => {
  it("flags credential-bearing outbound fetch/fetchImpl calls missing redirect safety or using redirect: follow", async () => {
    const violations = await runRuleOnFiles(secFetchRedirectRule, {
      "src/http/bad.ts": [
        "export async function calls(url: string, token: string, base: RequestInit, fetchImpl: typeof fetch, client: { fetchImpl: typeof fetch }) {",
        '  await fetch("https://api.example.com/me", { headers: { Authorization: `Bearer ${token}` } });',
        '  await globalThis.fetch(url, { headers: { "x-api-key": token } });',
        '  await window.fetch(new URL("/v1/user", "https://api.example.com"), { headers: { Cookie: "sid=1" } });',
        '  await fetchImpl("https://partner.test/hook", { headers: { "X-Hub-Signature-256": token } });',
        '  await client.fetchImpl(url, { headers: { "stripe-signature": token } });',
        '  await fetch("https://api.example.com/explicit", { ...base, headers: { Authorization: token }, redirect: "follow" });',
        '  await fetch("//evil.example/api", { headers: { "x-auth-token": token } });',
        "  const h = new Headers();",
        '  h.set("Authorization", `Bearer ${token}`);',
        '  await fetch("https://api.example.com/headers-obj", { headers: h });',
        '  const opts = { headers: new Headers({ "Proxy-Authorization": token }) };',
        '  await fetch("https://api.example.com/local-opts", opts);',
        "}",
      ].join("\n"),
    });

    expect(violations.map((v) => v.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 11, 13]);
    expect(violations.every((v) => v.code === "SEC-002")).toBe(true);
  });

  it("exempts relative paths, redirect error/manual, non-credential headers, and opaque spreads without explicit follow", async () => {
    const violations = await runRuleOnFiles(secFetchRedirectRule, {
      "src/http/good.ts": [
        "export async function safeCalls(url: string, id: string, token: string, base: RequestInit) {",
        '  await fetch("/api/me", { headers: { Authorization: `Bearer ${token}` } });',
        '  await fetch(`/api/users/${id}`, { headers: { "x-api-key": token } });',
        '  await fetch("https://api.example.com/err", { headers: { Authorization: token }, redirect: "error" });',
        '  await fetch("https://api.example.com/man", { headers: { Authorization: token }, redirect: "manual" });',
        '  await fetch(url, { headers: { "Content-Type": "application/json", "X-Idempotency-Key": id } });',
        '  await fetch(url, { ...base, headers: { Authorization: token } });',
        '  await fetch("https://api.example.com/public");',
        "}",
      ].join("\n"),
    });

    expect(violations).toEqual([]);
  });
});

describe("SEC-003 (sec-browser-storage-hygiene)", () => {
  it("flags secrets in localStorage/sessionStorage, custom forbiddenStorageKeyPattern, and document.cookie writes", async () => {
    const violations = await runRuleOnFiles(
      secBrowserStorageHygieneRule,
      {
        "src/client/auth.ts": [
          "export function persist(accessToken: string, val: string) {",
          '  localStorage.setItem("access_token", val);',
          '  window.localStorage.setItem("jwt", val);',
          '  sessionStorage.setItem("refresh_token", val);',
          '  window.sessionStorage.setItem("api_key", val);',
          '  localStorage["session_id"] = val;',
          "  sessionStorage.userPassword = val;",
          '  localStorage.setItem("opaque_key", accessToken);',
          '  localStorage.setItem("blob", JSON.stringify({ idToken: val }));',
          '  localStorage.setItem("corp_vault_entry", val);',
          '  document.cookie = "session=abc; path=/";',
          '  window.document.cookie = "theme=dark";',
          "}",
        ].join("\n"),
      },
      {
        security: {
          forbiddenStorageKeyPattern: "^corp_vault_",
        },
      },
    );

    expect(violations.map((v) => v.line)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(violations.every((v) => v.code === "SEC-003")).toBe(true);
  });

  it("exempts harmless UI keys, storage reads/removals, and document.cookie reads", async () => {
    const violations = await runRuleOnFiles(secBrowserStorageHygieneRule, {
      "src/client/prefs.ts": [
        "export function prefs(authorName: string) {",
        '  localStorage.setItem("theme", "dark");',
        '  localStorage.setItem("sidebar-collapsed", "true");',
        '  sessionStorage.setItem("authorFilter", authorName);',
        '  localStorage.setItem("sortKey", "updatedAt");',
        '  const existing = localStorage.getItem("access_token");',
        '  localStorage.removeItem("access_token");',
        "  const cookies = document.cookie;",
        '  const hasFlag = document.cookie.includes("consent=1");',
        "  return { existing, cookies, hasFlag };",
        "}",
      ].join("\n"),
    });

    expect(violations).toEqual([]);
  });
});

describe("SEC-004 (sec-open-redirect)", () => {
  it("flags 0-hop and 1-hop untrusted redirect targets across client and server sinks", async () => {
    const violations = await runRuleOnFiles(secOpenRedirectRule, {
      "src/routes/redirects-bad.ts": [
        "export function clientBad(searchParams: URLSearchParams, router: { push(u: string): void; replace(u: string): void }) {",
        '  router.push(searchParams.get("next") ?? "/");',
        '  const next = searchParams.get("returnTo") ?? "/";',
        "  router.replace(next);",
        "  window.location.href = next;",
        "  window.location.assign(next);",
        "  location.replace(next);",
        "}",
        "export function serverBad(",
        "  req: { query: Record<string, string> },",
        "  res: { redirect(a: number | string, b?: string): void },",
        "  reply: { redirect(a: number | string, b?: string): void },",
        "  c: { redirect(u: string): void },",
        "  redirect: (u: string) => void,",
        "  permanentRedirect: (u: string) => void,",
        ") {",
        "  const { callbackUrl } = req.query;",
        "  res.redirect(callbackUrl);",
        "  res.redirect(302, req.query.next);",
        "  reply.redirect(302, callbackUrl);",
        '  c.redirect(new URLSearchParams("next=/a").get("next") ?? "/");',
        "  redirect(callbackUrl);",
        "  permanentRedirect(req.query.redirect);",
        "}",
      ].join("\n"),
    });

    expect(violations.map((v) => v.line)).toEqual([2, 4, 5, 6, 7, 18, 19, 20, 21, 22, 23]);
    expect(violations.every((v) => v.code === "SEC-004")).toBe(true);
  });

  it("flags naive startsWith('/') protocol-relative bypasses in redirect context", async () => {
    const violations = await runRuleOnFiles(secOpenRedirectRule, {
      "src/routes/naive-guard.ts": [
        "export function naiveHelper(returnTo: string): string {",
        '  return returnTo.startsWith("/") ? returnTo : "/";',
        "}",
        "export function naiveBranch(raw: string, res: { redirect(u: string): void }) {",
        '  if (raw.startsWith("/")) {',
        "    res.redirect(raw);",
        "  }",
        "}",
        "export function naiveGuardClause(redirectUrl: string): string {",
        '  if (!redirectUrl.startsWith("/")) return "/";',
        "  return redirectUrl;",
        "}",
      ].join("\n"),
    });

    expect(violations.map((v) => v.line)).toEqual([2, 5, 10]);
    expect(violations.every((v) => v.message.includes("protocol-relative"))).toBe(true);
  });

  it("exempts prefixed templates, sanitizer calls, origin checks, and proper protocol-relative guards", async () => {
    const violations = await runRuleOnFiles(secOpenRedirectRule, {
      "src/routes/redirects-good.ts": [
        "declare function sanitizeRedirect(raw: string | null): string;",
        "declare function getSafeRedirectPath(raw: string | null): string;",
        "export function safeExamples(searchParams: URLSearchParams, router: { push(u: string): void }) {",
        '  const next = searchParams.get("next") ?? "/";',
        "  router.push(`/dashboard/${encodeURIComponent(next)}`);",
        "  router.push(sanitizeRedirect(next));",
        '  const safe = getSafeRedirectPath(searchParams.get("next"));',
        "  router.push(safe);",
        "}",
        "export function safeStartsWith(searchParams: URLSearchParams, router: { push(u: string): void }) {",
        '  const next = searchParams.get("next") ?? "/";',
        '  if (next.startsWith("/") && !next.startsWith("//")) {',
        "    router.push(next);",
        "  }",
        "}",
        "export function safeCharCheck(target: string): string {",
        '  return target.startsWith("/") && target[1] !== "/" ? target : "/";',
        "}",
        "export function safeRegex(searchParams: URLSearchParams, router: { push(u: string): void }) {",
        '  const next = searchParams.get("next") ?? "/";',
        "  if (/^\\/(?!\\/)/.test(next)) {",
        "    router.push(next);",
        "  }",
        "}",
        "export function safeOrigin(searchParams: URLSearchParams, router: { push(u: string): void }) {",
        '  const next = searchParams.get("next") ?? "/";',
        '  const parsed = new URL(next, "https://app.example.com");',
        '  if (parsed.origin === "https://app.example.com") {',
        "    router.push(next);",
        "  }",
        "}",
        "export function nonRedirectHelpers(token: string, path: string): string {",
        '  const isRootToken = token.startsWith("/");',
        '  const normalized = path.startsWith("/") ? path : `/${path}`;',
        "  return isRootToken ? normalized : path;",
        "}",
      ].join("\n"),
    });

    expect(violations).toEqual([]);
  });
});

describe("SEC-005 (sec-server-cookie-flags)", () => {
  it("flags sameSite: none without secure, RFC 6265bis prefix violations, and insecure auth/session cookies across frameworks", async () => {
    const violations = await runRuleOnFiles(secServerCookieFlagsRule, {
      "src/server/cookies-bad.ts": [
        'import { serialize } from "cookie";',
        'import { setCookie } from "hono/cookie";',
        "declare function cookies(): { set(a: unknown, b?: unknown, c?: unknown): void };",
        "export function setBadCookies(",
        "  res: { cookie(n: string, v: string, o?: Record<string, unknown>): void },",
        "  reply: { setCookie(n: string, v: string, o?: Record<string, unknown>): void },",
        "  response: { cookies: { set(n: string, v: string, o?: Record<string, unknown>): void } },",
        "  c: unknown,",
        "  baseOpts: Record<string, unknown>,",
        ") {",
        '  res.cookie("prefs", "1", { sameSite: "none" });',
        '  res.cookie("prefs2", "1", { ...baseOpts, sameSite: "None", secure: false });',
        '  res.cookie("__Host-prefs", "1", { secure: false, path: "/app", domain: "example.com" });',
        '  res.cookie("__Secure-prefs", "1", { sameSite: "lax" });',
        '  res.cookie("session_id", "tok", { httpOnly: false, sameSite: "lax" });',
        '  reply.setCookie("refresh_token", "tok", { secure: true });',
        '  setCookie(c, "step_up_mfa", "1", { ...baseOpts, httpOnly: false });',
        '  cookies().set({ name: "access_token", value: "tok", secure: true });',
        '  response.cookies.set("connect.sid", "tok", { secure: true, sameSite: "lax" });',
        '  serialize("oauth_state", "123", { httpOnly: true });',
        "}",
      ].join("\n"),
    });

    expect(violations.map((v) => v.line)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(violations.every((v) => v.code === "SEC-005")).toBe(true);
    // Verify specific RFC 6265bis __Host- diagnostics include all three violations.
    const hostViolation = violations.find((v) => v.line === 13);
    expect(hostViolation?.message).toContain("secure: false");
    expect(hostViolation?.message).toContain("path");
    expect(hostViolation?.message).toContain("domain");
  });

  it("exempts secure cookies, boolean variable secure flags, CSRF double-submit cookies, non-auth cookies, and opaque spreads", async () => {
    const violations = await runRuleOnFiles(secServerCookieFlagsRule, {
      "src/server/cookies-good.ts": [
        'import { setCookie } from "hono/cookie";',
        "declare function cookies(): { set(a: unknown, b?: unknown, c?: unknown): void };",
        "export function setGoodCookies(",
        "  res: { cookie(n: string, v: string, o?: Record<string, unknown>): void },",
        "  c: unknown,",
        "  isProd: boolean,",
        "  sharedOpts: Record<string, unknown>,",
        ") {",
        '  res.cookie("prefs", "1", { sameSite: "none", secure: true });',
        '  res.cookie("prefs_env", "1", { sameSite: "none", secure: isProd });',
        '  res.cookie("__Host-session", "tok", { httpOnly: true, secure: isProd, sameSite: "strict", path: "/" });',
        '  res.cookie("__Secure-theme", "dark", { secure: true });',
        '  res.cookie("csrf_token", "tok", { httpOnly: false, secure: true, sameSite: "lax" });',
        '  res.cookie("XSRF-TOKEN", "tok", { httpOnly: false, secure: true, sameSite: "lax" });',
        '  res.cookie("theme", "dark", { path: "/" });',
        '  res.cookie("sidebar_open", "1", { path: "/" });',
        '  res.cookie("author_pref", "1", { path: "/" });',
        '  res.cookie("session_id", "tok", { ...sharedOpts });',
        '  setCookie(c, "session_id", "tok", { httpOnly: true, secure: true, sameSite: "lax" });',
        '  cookies().set({ name: "__Host-auth", value: "tok", httpOnly: true, secure: true, sameSite: "lax", path: "/" });',
        "  const map = new Map<string, string>();",
        '  map.set("session_id", "tok");',
        "}",
      ].join("\n"),
      "src/server/non-cookie-serialize.ts": [
        "function serialize(name: string, val: string, opts: Record<string, unknown>) { return `${name}=${val}`; }",
        'export const out = serialize("session_id", "tok", { httpOnly: false });',
      ].join("\n"),
    });

    expect(violations).toEqual([]);
  });
});
