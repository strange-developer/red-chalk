import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import { RedChalkError } from "../src/core/errors.ts";
import { resolveUxRouteUrl } from "../src/core/ux-session.ts";
import type {
  ResolvedRedChalkConfig,
  RuleContext,
  Severity,
  UxPageSnapshot,
  UxRunSnapshot,
} from "../src/core/types.ts";
import { pwaLiveHeadersAndCacheRule } from "../src/rules/ux/pwa-live-headers-and-cache.ts";
import { uxClsAndMediaDimensionsRule } from "../src/rules/ux/ux-cls-and-media-dimensions.ts";
import { uxMobileTouchTargetsRule } from "../src/rules/ux/ux-mobile-touch-targets.ts";
import { uxNoHorizontalOverflowRule } from "../src/rules/ux/ux-no-horizontal-overflow.ts";
import { uxNoRuntimeErrorsRule } from "../src/rules/ux/ux-no-runtime-errors.ts";
import { uxSecurityHeadersRule } from "../src/rules/ux/ux-security-headers.ts";

const SAFE_DOC_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'",
};

function createPageSnapshot(
  overrides: Partial<UxPageSnapshot> = {},
): UxPageSnapshot {
  return {
    route: "/",
    url: "http://localhost:3000/",
    viewport: { width: 390, height: 844 },
    documentStatus: 200,
    documentHeaders: SAFE_DOC_HEADERS,
    consoleErrors: [],
    pageErrors: [],
    responses: [
      {
        url: "http://localhost:3000/",
        status: 200,
        resourceType: "document",
        headers: SAFE_DOC_HEADERS,
        isDocument: true,
      },
    ],
    scrollWidth: 390,
    innerWidth: 390,
    touchTargets: [],
    cls: 0,
    mediaElements: [],
    serviceWorkerScriptUrls: [],
    cacheEntries: [],
    ...overrides,
  };
}

function createContext(
  uxSnapshot: UxRunSnapshot,
  options?: {
    readonly config?: Partial<ResolvedRedChalkConfig>;
    readonly severity?: Severity;
  },
): RuleContext {
  const config: ResolvedRedChalkConfig = {
    ...DEFAULT_CONFIG,
    ...options?.config,
    ux: {
      ...DEFAULT_CONFIG.ux,
      baseUrl: uxSnapshot.baseUrl,
      ...options?.config?.ux,
    },
    ...(options?.config?.pwa !== undefined ? { pwa: options.config.pwa } : {}),
    ...(options?.config?.security !== undefined
      ? { security: options.config.security }
      : {}),
  };

  return {
    cwd: process.cwd(),
    config,
    changedOnly: false,
    severity: options?.severity ?? "error",
    uxSnapshot,
  };
}

describe("UX-001 (ux-no-runtime-errors)", () => {
  it("passes when there are no console errors, page errors, or >= 400 responses", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          responses: [
            {
              url: "http://localhost:3000/",
              status: 200,
              resourceType: "document",
              headers: SAFE_DOC_HEADERS,
              isDocument: true,
            },
            {
              url: "http://localhost:3000/api/health",
              status: 204,
              resourceType: "fetch",
              headers: { "cache-control": "no-store" },
              isDocument: false,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxNoRuntimeErrorsRule.run(createContext(snapshot));
    expect(violations).toEqual([]);
  });

  it("flags console.error, pageerror, and HTTP >= 400 responses while honoring allowedErrorStatuses", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          route: "/dashboard",
          url: "http://localhost:3000/dashboard",
          consoleErrors: [
            {
              text: "Hydration mismatch",
              locationUrl: "http://localhost:3000/app.js",
              lineNumber: 42,
            },
          ],
          pageErrors: ["TypeError: Cannot read properties of undefined"],
          responses: [
            {
              url: "http://localhost:3000/api/profile",
              status: 401,
              resourceType: "fetch",
              headers: {},
              isDocument: false,
            },
            {
              url: "http://localhost:3000/api/missing",
              status: 404,
              resourceType: "fetch",
              headers: {},
              isDocument: false,
            },
            {
              url: "http://localhost:3000/api/boom",
              status: 500,
              resourceType: "fetch",
              headers: {},
              isDocument: false,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxNoRuntimeErrorsRule.run(
      createContext(snapshot, {
        config: {
          ux: {
            allowedErrorStatuses: [401],
          },
        },
      }),
    );

    expect(violations).toHaveLength(4);
    expect(violations.every((v) => v.code === "UX-001")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#ux-001")).toBe(
      true,
    );
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    expect(violations[0]?.fix).toContain("console.error");
    expect(violations[1]?.fix).toContain("uncaught runtime exception");
    expect(violations[2]?.fix).toContain("ux.allowedErrorStatuses");
    expect(violations[3]?.fix).toContain("ux.allowedErrorStatuses");
    expect(violations[0]?.message).toContain("Hydration mismatch");
    expect(violations[0]?.message).toContain("app.js:42");
    expect(violations[1]?.message).toContain("TypeError");
    expect(violations[2]?.message).toContain("HTTP 404");
    expect(violations[3]?.message).toContain("HTTP 500");
    expect(violations.some((v) => v.message.includes("HTTP 401"))).toBe(false);
  });

  it("flags documentStatus >= 400 even when omitted from responses array", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          route: "/broken",
          url: "http://localhost:3000/broken",
          documentStatus: 502,
          responses: [],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxNoRuntimeErrorsRule.run(createContext(snapshot));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe("UX-001");
    expect(violations[0]?.message).toContain("HTTP 502");
  });
});

describe("UX-002 (ux-no-horizontal-overflow)", () => {
  it("passes when scrollWidth <= innerWidth + 1 across all viewports", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          viewport: { width: 390, height: 844 },
          innerWidth: 390,
          scrollWidth: 391,
        }),
        createPageSnapshot({
          viewport: { width: 1280, height: 800 },
          innerWidth: 1280,
          scrollWidth: 1280,
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxNoHorizontalOverflowRule.run(
      createContext(snapshot),
    );
    expect(violations).toEqual([]);
  });

  it("flags viewports where scrollWidth exceeds innerWidth + 1", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          route: "/pricing",
          url: "http://localhost:3000/pricing",
          viewport: { width: 390, height: 844 },
          innerWidth: 390,
          scrollWidth: 452,
        }),
        createPageSnapshot({
          route: "/pricing",
          url: "http://localhost:3000/pricing",
          viewport: { width: 1280, height: 800 },
          innerWidth: 1280,
          scrollWidth: 1280,
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxNoHorizontalOverflowRule.run(
      createContext(snapshot),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      code: "UX-002",
      severity: "error",
      file: "http://localhost:3000/pricing (390x844)",
      docsUrl: "docs/rules.md#ux-002",
    });
    expect(violations[0]?.message).toContain("452px");
    expect(violations[0]?.message).toContain("62px");
    expect(violations[0]?.fix).toContain("scrollWidth <= innerWidth + 1");
  });
});

describe("UX-003 (ux-mobile-touch-targets)", () => {
  it("defaults to warn severity and passes for >= 44x44 controls, inline prose links, and desktop viewports", async () => {
    expect(uxMobileTouchTargetsRule.defaultSeverity).toBe("warn");

    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          viewport: { width: 390, height: 844 },
          touchTargets: [
            {
              selector: "button#submit",
              tag: "button",
              text: "Submit",
              width: 44,
              height: 44,
              isInlineProseLink: false,
            },
            {
              selector: "a.prose-link",
              tag: "a",
              text: "Learn more",
              width: 60,
              height: 18,
              isInlineProseLink: true,
            },
          ],
        }),
        createPageSnapshot({
          viewport: { width: 1280, height: 800 },
          touchTargets: [
            {
              selector: "button.desktop-icon",
              tag: "button",
              text: "Menu",
              width: 24,
              height: 24,
              isInlineProseLink: false,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxMobileTouchTargetsRule.run(
      createContext(snapshot, { severity: "warn" }),
    );
    expect(violations).toEqual([]);
  });

  it("warns on undersized interactive controls on mobile viewports (<= 768px) and respects custom minTouchTargetPx", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          viewport: { width: 768, height: 1024 },
          touchTargets: [
            {
              selector: "button.close-btn",
              tag: "button",
              text: "Close",
              width: 32,
              height: 32,
              isInlineProseLink: false,
            },
            {
              selector: "a.nav-item",
              tag: "a",
              text: "Home",
              width: 46,
              height: 46,
              isInlineProseLink: false,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const defaultViolations = await uxMobileTouchTargetsRule.run(
      createContext(snapshot, { severity: "warn" }),
    );
    expect(defaultViolations).toHaveLength(1);
    expect(defaultViolations[0]).toMatchObject({
      code: "UX-003",
      severity: "warn",
      docsUrl: "docs/rules.md#ux-003",
    });
    expect(defaultViolations[0]?.message).toContain("button.close-btn");
    expect(defaultViolations[0]?.message).toContain("32x32px");
    expect(defaultViolations[0]?.fix).toContain("44x44px");

    const stricterViolations = await uxMobileTouchTargetsRule.run(
      createContext(snapshot, {
        severity: "warn",
        config: { ux: { minTouchTargetPx: 48 } },
      }),
    );
    expect(stricterViolations).toHaveLength(2);
    expect(stricterViolations[1]?.fix).toContain("48x48px");
  });
});

describe("UX-004 (ux-cls-and-media-dimensions)", () => {
  it("passes when CLS <= maxCls and media use width+height attrs, aspect-ratio, Tailwind CSS dimensions, or absolute/fixed fill", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          cls: 0.1,
          mediaElements: [
            {
              tag: "img",
              src: "/hero.webp",
              selector: "img.hero",
              hasWidthAttr: true,
              hasHeightAttr: true,
              hasAspectRatio: false,
              hasExplicitCssDimensions: false,
              isAbsoluteOrFixed: false,
              renderedWidth: 600,
              renderedHeight: 300,
            },
            {
              tag: "img",
              src: "/avatar.webp",
              selector: "img.w-10.h-10",
              hasWidthAttr: false,
              hasHeightAttr: false,
              hasAspectRatio: false,
              hasExplicitCssDimensions: true,
              isAbsoluteOrFixed: false,
              renderedWidth: 40,
              renderedHeight: 40,
            },
            {
              tag: "video",
              src: "/demo.mp4",
              selector: "video.demo",
              hasWidthAttr: false,
              hasHeightAttr: false,
              hasAspectRatio: true,
              hasExplicitCssDimensions: false,
              isAbsoluteOrFixed: false,
              renderedWidth: 320,
              renderedHeight: 180,
            },
            {
              tag: "img",
              src: "/bg.webp",
              selector: "img.fill-bg",
              hasWidthAttr: false,
              hasHeightAttr: false,
              hasAspectRatio: false,
              hasExplicitCssDimensions: false,
              isAbsoluteOrFixed: true,
              renderedWidth: 390,
              renderedHeight: 844,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxClsAndMediaDimensionsRule.run(
      createContext(snapshot),
    );
    expect(violations).toEqual([]);
  });

  it("flags CLS exceeding ux.maxCls and unsized in-flow <img>/<video> elements", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          cls: 0.245,
          mediaElements: [
            {
              tag: "img",
              src: "/banner.png",
              selector: "img.banner",
              hasWidthAttr: true,
              hasHeightAttr: false,
              hasAspectRatio: false,
              hasExplicitCssDimensions: false,
              isAbsoluteOrFixed: false,
              renderedWidth: 390,
              renderedHeight: 200,
            },
            {
              tag: "video",
              src: "/intro.mp4",
              selector: "video#intro",
              hasWidthAttr: false,
              hasHeightAttr: false,
              hasAspectRatio: false,
              hasExplicitCssDimensions: false,
              isAbsoluteOrFixed: false,
              renderedWidth: 360,
              renderedHeight: 240,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxClsAndMediaDimensionsRule.run(
      createContext(snapshot),
    );
    expect(violations).toHaveLength(3);
    expect(violations.every((v) => v.code === "UX-004")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#ux-004")).toBe(
      true,
    );
    expect(violations[0]?.message).toContain("0.245");
    expect(violations[1]?.message).toContain("img.banner");
    expect(violations[1]?.fix).toContain("w-10 h-10");
    expect(violations[2]?.message).toContain("video#intro");
  });
});

describe("UX-005 (ux-security-headers)", () => {
  it("passes with strict headers, style-src 'unsafe-inline' non-FP, and RFC 9111 Cache-Control: no-store without redundant private", async () => {
    const httpsHeaders: Readonly<Record<string, string>> = {
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "content-security-policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'",
    };

    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          documentHeaders: httpsHeaders,
          responses: [
            {
              url: "https://app.example.com/api/me",
              status: 200,
              resourceType: "fetch",
              headers: { "cache-control": "no-store" },
              isDocument: false,
            },
            {
              url: "https://app.example.com/api/orders",
              status: 200,
              resourceType: "fetch",
              headers: { "cache-control": "private, no-store, max-age=0" },
              isDocument: false,
            },
            {
              url: "https://app.example.com/assets/main.js",
              status: 200,
              resourceType: "script",
              headers: { "cache-control": "public, max-age=31536000, immutable" },
              isDocument: false,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxSecurityHeadersRule.run(createContext(snapshot));
    expect(violations).toEqual([]);
  });

  it("does not flag script-src when default-src has 'unsafe-inline' but explicit script-src overrides it safely", async () => {
    const headers: Readonly<Record<string, string>> = {
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy":
        "default-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'",
    };

    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [createPageSnapshot({ documentHeaders: headers })],
      pwaResources: [],
    };

    const violations = await uxSecurityHeadersRule.run(createContext(snapshot));
    expect(violations).toEqual([]);
  });

  it("flags missing security headers, HSTS on https:// or requireHsts, unsafe effective script-src, and unsafe API Cache-Control", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          documentHeaders: {
            "referrer-policy": "unsafe-url",
            "content-security-policy":
              "default-src 'self' 'unsafe-inline' 'unsafe-eval'",
          },
          responses: [
            {
              url: "https://app.example.com/api/account",
              status: 200,
              resourceType: "fetch",
              headers: { "cache-control": "public, no-store" },
              isDocument: false,
            },
            {
              url: "https://app.example.com/api/settings",
              status: 200,
              resourceType: "fetch",
              headers: { "cache-control": "private, max-age=60" },
              isDocument: false,
            },
            {
              url: "https://app.example.com/api/error",
              status: 500,
              resourceType: "fetch",
              headers: {},
              isDocument: false,
            },
          ],
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxSecurityHeadersRule.run(createContext(snapshot));
    const messages = violations.map((v) => v.message);

    expect(violations.every((v) => v.code === "UX-005")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#ux-005")).toBe(
      true,
    );
    expect(messages.some((m) => m.includes("X-Content-Type-Options"))).toBe(
      true,
    );
    expect(messages.some((m) => m.includes("clickjacking"))).toBe(true);
    expect(messages.some((m) => m.includes("Referrer-Policy"))).toBe(true);
    expect(messages.some((m) => m.includes("Strict-Transport-Security"))).toBe(
      true,
    );
    expect(messages.some((m) => m.includes("object-src 'none'"))).toBe(true);
    expect(messages.some((m) => m.includes("'unsafe-inline'"))).toBe(true);
    expect(messages.some((m) => m.includes("'unsafe-eval'"))).toBe(true);
    expect(
      messages.some(
        (m) => m.includes("/api/account") && m.includes("contains `public`"),
      ),
    ).toBe(true);
    expect(
      messages.some(
        (m) =>
          m.includes("/api/settings") && m.includes("is missing `no-store`"),
      ),
    ).toBe(true);
    // >= 400 API responses are excluded from UX-005 cache check
    expect(messages.some((m) => m.includes("/api/error"))).toBe(false);
    const fixes = violations.map((v) => v.fix);
    expect(fixes.some((f) => f.includes("nosniff"))).toBe(true);
    expect(fixes.some((f) => f.includes("frame-ancestors"))).toBe(true);
    expect(fixes.some((f) => f.includes("Referrer-Policy"))).toBe(true);
    expect(fixes.some((f) => f.includes("Strict-Transport-Security"))).toBe(true);
    expect(fixes.some((f) => f.includes("object-src 'none'"))).toBe(true);
    expect(fixes.some((f) => f.includes("'unsafe-inline'"))).toBe(true);
    expect(fixes.some((f) => f.includes("'unsafe-eval'"))).toBe(true);
    expect(fixes.some((f) => f.includes("Cache-Control: no-store"))).toBe(true);
  });

  it("supports security.requireHsts on http://, security.allowUnsafeInlineScript, and security.requireCsp: false", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          url: "http://localhost:3000/",
          documentHeaders: {
            "x-content-type-options": "nosniff",
            "x-frame-options": "SAMEORIGIN",
            "referrer-policy": "strict-origin",
            "content-security-policy":
              "default-src 'self'; script-src 'self' 'unsafe-inline'; object-src 'none'",
          },
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxSecurityHeadersRule.run(
      createContext(snapshot, {
        config: {
          security: {
            allowUnsafeInlineScript: true,
            requireHsts: true,
          },
        },
      }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]?.message).toContain("Strict-Transport-Security");

    const noCspSnapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          documentHeaders: {
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "no-referrer",
          },
        }),
      ],
      pwaResources: [],
    };
    const noCspViolations = await uxSecurityHeadersRule.run(
      createContext(noCspSnapshot, {
        config: { security: { requireCsp: false } },
      }),
    );
    expect(noCspViolations).toEqual([]);
  });
});

describe("PWA-003 (pwa-live-headers-and-cache)", () => {
  it("auto-skips non-PWA apps when no live SW/manifest/caches are present and pwa.enabled is unset", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          documentHeaders: {
            "content-security-policy":
              "default-src 'self'; worker-src 'none'; manifest-src 'none'",
          },
        }),
      ],
      pwaResources: [],
    };

    const violations = await pwaLiveHeadersAndCacheRule.run(
      createContext(snapshot),
    );
    expect(violations).toEqual([]);
  });

  it("passes for live PWA with no-cache/no-store/max-age=0 headers, safe CSP, and clean Cache Storage", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          documentHeaders: {
            "content-security-policy":
              "default-src 'self'; worker-src 'self'; manifest-src 'self'",
          },
          manifestHref: "https://app.example.com/manifest.webmanifest",
          serviceWorkerScriptUrls: ["https://app.example.com/sw.js"],
          cacheEntries: [
            {
              cacheName: "static-v1",
              urls: [
                "https://app.example.com/",
                "https://app.example.com/assets/app.js",
              ],
            },
          ],
        }),
      ],
      pwaResources: [
        {
          kind: "manifest",
          url: "https://app.example.com/manifest.webmanifest",
          status: 200,
          headers: { "cache-control": "no-store" },
        },
        {
          kind: "service-worker",
          url: "https://app.example.com/sw.js",
          status: 200,
          headers: { "cache-control": "max-age=0, must-revalidate" },
        },
      ],
    };

    const violations = await pwaLiveHeadersAndCacheRule.run(
      createContext(snapshot),
    );
    expect(violations).toEqual([]);
  });

  it("flags stale SW/manifest Cache-Control, restrictive/wildcard CSP directives, and leaked API URLs in Cache Storage", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          documentHeaders: {
            "content-security-policy":
              "default-src 'self'; worker-src 'none'; manifest-src *",
          },
          manifestHref: "https://app.example.com/manifest.webmanifest",
          serviceWorkerScriptUrls: ["https://app.example.com/sw.js"],
          cacheEntries: [
            {
              cacheName: "runtime-v1",
              urls: [
                "https://app.example.com/api/v1/users/me",
                "https://app.example.com/static/logo.png",
              ],
            },
          ],
        }),
      ],
      pwaResources: [
        {
          kind: "manifest",
          url: "https://app.example.com/manifest.webmanifest",
          status: 200,
          headers: { "cache-control": "public, max-age=86400" },
        },
        {
          kind: "service-worker",
          url: "https://app.example.com/sw.js",
          status: 200,
          headers: { "cache-control": "public, max-age=31536000, immutable" },
        },
      ],
    };

    const violations = await pwaLiveHeadersAndCacheRule.run(
      createContext(snapshot),
    );
    const messages = violations.map((v) => v.message);

    expect(violations).toHaveLength(5);
    expect(violations.every((v) => v.code === "PWA-003")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#pwa-003")).toBe(
      true,
    );
    expect(violations.every((v) => v.fix.length > 0)).toBe(true);
    const fixes = violations.map((v) => v.fix);
    expect(fixes.some((f) => f.includes("Cache-Control: no-cache"))).toBe(true);
    expect(fixes.some((f) => f.includes("worker-src 'self'"))).toBe(true);
    expect(fixes.some((f) => f.includes("manifest-src 'self'"))).toBe(true);
    expect(fixes.some((f) => f.includes("Cache Storage"))).toBe(true);
    expect(
      messages.some(
        (m) =>
          m.includes("Web App Manifest") && m.includes("no-cache"),
      ),
    ).toBe(true);
    expect(
      messages.some(
        (m) => m.includes("Service Worker") && m.includes("no-cache"),
      ),
    ).toBe(true);
    expect(messages.some((m) => m.includes("worker-src 'none'"))).toBe(true);
    expect(messages.some((m) => m.includes("manifest-src"))).toBe(true);
    expect(
      messages.some(
        (m) =>
          m.includes("runtime-v1") &&
          m.includes("https://app.example.com/api/v1/users/me"),
      ),
    ).toBe(true);
  });

  it("enforces checks when pwa.enabled is true even before SW registers (e.g. blocked by CSP)", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          documentHeaders: {
            "content-security-policy":
              "default-src 'none'; script-src 'self'",
          },
        }),
      ],
      pwaResources: [],
    };

    const violations = await pwaLiveHeadersAndCacheRule.run(
      createContext(snapshot, {
        config: { pwa: { enabled: true } },
      }),
    );

    // worker-src falls back to script-src ('self') -> OK; manifest-src falls back to default-src ('none') -> flagged
    expect(violations).toHaveLength(1);
    expect(violations[0]?.code).toBe("PWA-003");
    expect(violations[0]?.message).toContain("manifest-src 'none'");
  });

  it("respects pwa.enabled: false and custom pwa.apiPathPrefix", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          serviceWorkerScriptUrls: ["https://app.example.com/sw.js"],
          cacheEntries: [
            {
              cacheName: "data-cache",
              urls: ["https://app.example.com/graphql/query"],
            },
          ],
        }),
      ],
      pwaResources: [
        {
          kind: "service-worker",
          url: "https://app.example.com/sw.js",
          status: 200,
          headers: { "cache-control": "no-cache" },
        },
      ],
    };

    const disabledViolations = await pwaLiveHeadersAndCacheRule.run(
      createContext(snapshot, {
        config: { pwa: { enabled: false } },
      }),
    );
    expect(disabledViolations).toEqual([]);

    const customPrefixViolations = await pwaLiveHeadersAndCacheRule.run(
      createContext(snapshot, {
        config: { pwa: { apiPathPrefix: "/graphql/" } },
      }),
    );
    expect(customPrefixViolations).toHaveLength(1);
    expect(customPrefixViolations[0]?.message).toContain("/graphql/query");
  });

  it("deduplicates viewport-repeated document headers and Cache Storage API leaks, and avoids prefix collisions like /apiv2", async () => {
    const ux5Snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          viewport: { width: 390, height: 844 },
          documentHeaders: {
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "strict-origin",
            "strict-transport-security": "max-age=0",
            "content-security-policy":
              "default-src 'self'; object-src 'none'; frame-ancestors 'none'",
          },
          responses: [
            {
              url: "https://app.example.com/apiv2/public-feed",
              status: 200,
              resourceType: "fetch",
              headers: { "cache-control": "public, max-age=60" },
              isDocument: false,
            },
          ],
        }),
        createPageSnapshot({
          url: "https://app.example.com/",
          viewport: { width: 1280, height: 800 },
          documentHeaders: {
            "x-content-type-options": "nosniff",
            "x-frame-options": "DENY",
            "referrer-policy": "strict-origin",
            "strict-transport-security": "max-age=0",
            "content-security-policy":
              "default-src 'self'; object-src 'none'; frame-ancestors 'none'",
          },
        }),
      ],
      pwaResources: [],
    };

    const ux5Violations = await uxSecurityHeadersRule.run(
      createContext(ux5Snapshot, { config: { ux: { apiPathPrefix: "/api" } } }),
    );
    // Only 1 HSTS violation (deduplicated across 2 viewports), and /apiv2 is not matched by /api
    expect(ux5Violations).toHaveLength(1);
    expect(ux5Violations[0]?.message).toContain("Strict-Transport-Security");

    const pwaSnapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          viewport: { width: 390, height: 844 },
          documentHeaders: {
            "content-security-policy":
              "default-src 'self'; worker-src 'self' blob:; manifest-src 'self'",
          },
          serviceWorkerScriptUrls: ["https://app.example.com/sw.js"],
          cacheEntries: [
            {
              cacheName: "api-leak",
              urls: ["https://app.example.com/api/token"],
            },
          ],
        }),
        createPageSnapshot({
          url: "https://app.example.com/",
          viewport: { width: 1280, height: 800 },
          documentHeaders: {
            "content-security-policy":
              "default-src 'self'; worker-src 'self' blob:; manifest-src 'self'",
          },
          serviceWorkerScriptUrls: ["https://app.example.com/sw.js"],
          cacheEntries: [
            {
              cacheName: "api-leak",
              urls: ["https://app.example.com/api/token"],
            },
          ],
        }),
      ],
      pwaResources: [
        {
          kind: "service-worker",
          url: "https://app.example.com/sw.js",
          status: 200,
          headers: { "cache-control": "no-cache" },
        },
      ],
    };

    const pwaViolations = await pwaLiveHeadersAndCacheRule.run(
      createContext(pwaSnapshot),
    );
    // worker-src 'self' blob: is accepted; cache leak deduplicated across viewports to 1 violation
    expect(pwaViolations).toHaveLength(1);
    expect(pwaViolations[0]?.message).toContain("/api/token");
  });

  it("rejects file:// and cross-origin ux.routes overrides via resolveUxRouteUrl", () => {
    expect(resolveUxRouteUrl("/dashboard", "https://app.example.com")).toBe(
      "https://app.example.com/dashboard",
    );
    expect(resolveUxRouteUrl("pricing", "https://app.example.com")).toBe(
      "https://app.example.com/pricing",
    );
    expect(() =>
      resolveUxRouteUrl("file:///etc/passwd", "https://app.example.com"),
    ).toThrow(RedChalkError);
    expect(() =>
      resolveUxRouteUrl("https://evil.example/steal", "https://app.example.com"),
    ).toThrow(RedChalkError);
    expect(() =>
      resolveUxRouteUrl("//evil.example/steal", "https://app.example.com"),
    ).toThrow(RedChalkError);
  });
});
