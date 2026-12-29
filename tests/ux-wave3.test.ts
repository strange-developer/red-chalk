import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG } from "../src/core/config-loader.ts";
import type {
  ResolvedRedChalkConfig,
  RuleContext,
  Severity,
  UxPageSnapshot,
  UxRunSnapshot,
} from "../src/core/types.ts";
import {
  DEFAULT_ERROR_PROBE_PATH,
  SETTLE_ANIMATIONS_MAX_MS,
  SETTLE_RAF_SCRIPT,
  buildDomSnapshotScript,
  collectUxSnapshot,
  type PlaywrightBrowserContextLike,
  type PlaywrightModuleLike,
  type PlaywrightPageLike,
} from "../src/core/ux-session.ts";
import { uxCustomModalA11yRule } from "../src/rules/static/ux-custom-modal-a11y.ts";
import { uxSuspenseFallbackRule } from "../src/rules/static/ux-suspense-fallback.ts";
import { uxNoRuntimeErrorsRule } from "../src/rules/ux/ux-no-runtime-errors.ts";
import { uxSecurityHeadersRule } from "../src/rules/ux/ux-security-headers.ts";
import { uxWcagA11yRule } from "../src/rules/ux/ux-wcag-a11y.ts";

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

function createUxContext(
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

function createTempProject(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "red-chalk-ux-w3-"));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(dir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return dir;
}

function createStaticContext(
  cwd: string,
  severity: Severity = "warn",
): RuleContext {
  return {
    cwd,
    config: DEFAULT_CONFIG,
    changedOnly: false,
    severity,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Wave 3 collectUxSnapshot (animation settling, 404 errorProbe, DOM/axe a11y)", () => {
  it("awaits finite running animations while ignoring infinite spinners and capping at 500ms", async () => {
    vi.useFakeTimers();

    let resolveFinite!: () => void;
    const finitePromise = new Promise<void>((resolve) => {
      resolveFinite = resolve;
    });
    const infiniteNeverPromise = new Promise<void>(() => {});

    const sandbox = {
      requestAnimationFrame: (cb: () => void) => {
        queueMicrotask(cb);
      },
      setTimeout,
      clearTimeout,
      document: {
        getAnimations: () => [
          {
            playState: "running",
            effect: { getComputedTiming: () => ({ iterations: 1 }) },
            finished: finitePromise,
          },
          {
            playState: "running",
            effect: {
              getComputedTiming: () => ({
                iterations: Number.POSITIVE_INFINITY,
              }),
            },
            finished: infiniteNeverPromise,
          },
          {
            playState: "paused",
            effect: { getComputedTiming: () => ({ iterations: 1 }) },
            finished: infiniteNeverPromise,
          },
        ],
      },
    };

    let settled = false;
    const runPromise: Promise<unknown> = vm.runInNewContext(
      SETTLE_RAF_SCRIPT,
      sandbox,
    );
    void runPromise.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(10);
    // Still waiting for the finite animation (infinite spinner is ignored)
    expect(settled).toBe(false);

    resolveFinite();
    await vi.advanceTimersByTimeAsync(0);
    await runPromise;
    expect(settled).toBe(true);

    // Slow finite animation that never finishes is capped at SETTLE_ANIMATIONS_MAX_MS (500ms)
    let cappedSettled = false;
    const slowSandbox = {
      requestAnimationFrame: (cb: () => void) => {
        queueMicrotask(cb);
      },
      setTimeout,
      clearTimeout,
      document: {
        getAnimations: () => [
          {
            playState: "running",
            effect: { getComputedTiming: () => ({ iterations: 1 }) },
            finished: new Promise<void>(() => {}),
          },
        ],
      },
    };
    const slowPromise: Promise<unknown> = vm.runInNewContext(
      SETTLE_RAF_SCRIPT,
      slowSandbox,
    );
    void slowPromise.then(() => {
      cappedSettled = true;
    });

    await vi.advanceTimersByTimeAsync(SETTLE_ANIMATIONS_MAX_MS - 50);
    expect(cappedSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    await slowPromise;
    expect(cappedSettled).toBe(true);
  });

  it("collects 404 errorProbe outside snapshot.pages so UX-001 does not fail, and captures a11y + optional axe-core", async () => {
    const requestedUrls: string[] = [];
    const injectedScripts: string[] = [];

    const mockPlaywright: PlaywrightModuleLike = {
      chromium: {
        async launch() {
          return {
            async newContext(options): Promise<PlaywrightBrowserContextLike> {
              if (options?.viewport === undefined) {
                return {
                  request: {
                    async get(url: string) {
                      requestedUrls.push(url);
                      return {
                        status: () => 404,
                        headers: () => ({
                          "X-Content-Type-Options": "nosniff",
                          "X-Frame-Options": "DENY",
                          "Referrer-Policy": "no-referrer",
                          "Content-Security-Policy":
                            "default-src 'none'; frame-ancestors 'none'",
                        }),
                      };
                    },
                  },
                  async newPage(): Promise<PlaywrightPageLike> {
                    throw new Error("fetchContext should not open pages");
                  },
                  async close() {},
                };
              }

              return {
                async newPage(): Promise<PlaywrightPageLike> {
                  let evaluateCall = 0;
                  return {
                    on() {},
                    async addInitScript() {},
                    async addScriptTag(opts) {
                      if (opts.content !== undefined) {
                        injectedScripts.push(opts.content);
                      }
                    },
                    async goto(url: string) {
                      return {
                        url: () => url,
                        status: () => 200,
                        headers: () => ({ ...SAFE_DOC_HEADERS }),
                        request: () => ({ resourceType: () => "document" }),
                      };
                    },
                    async evaluate<T>(script: string | (() => T | Promise<T>)): Promise<T> {
                      evaluateCall += 1;
                      if (evaluateCall === 1) {
                        return undefined as T;
                      }
                      if (evaluateCall === 2) {
                        return {
                          scrollWidth: options.viewport?.width ?? 390,
                          innerWidth: options.viewport?.width ?? 390,
                          cls: 0,
                          touchTargets: [],
                          mediaElements: [],
                          serviceWorkerScriptUrls: [],
                          cacheEntries: [],
                          a11y: {
                            htmlLang: "en",
                            mainLandmarkCount: 1,
                            visibleH1Count: 1,
                            unlabeledControls: [],
                          },
                        } as T;
                      }
                      if (evaluateCall === 3) {
                        if (typeof script === "string") {
                          injectedScripts.push(script);
                        }
                        return undefined as T;
                      }
                      expect(typeof script === "string" && script.includes("wcag22aa")).toBe(
                        true,
                      );
                      return {
                        available: true,
                        violations: [
                          {
                            id: "color-contrast",
                            impact: "serious",
                            description: "Insufficient contrast ratio",
                            help: "Elements must meet minimum color contrast ratio thresholds",
                            helpUrl: "https://dequeuniversity.com/rules/axe/4.10/color-contrast",
                            nodes: [{ target: ["button.muted"], html: "<button>Go</button>" }],
                          },
                        ],
                      } as T;
                    },
                    async close() {},
                  };
                },
                async close() {},
              };
            },
            async close() {},
          };
        },
      },
    };

    const config: ResolvedRedChalkConfig = {
      ...DEFAULT_CONFIG,
      ux: {
        ...DEFAULT_CONFIG.ux,
        baseUrl: "http://localhost:3000",
        routes: ["/"],
        viewports: [{ width: 1280, height: 800 }],
      },
    };

    const snapshot = await collectUxSnapshot({
      cwd: process.cwd(),
      config,
      playwrightLoader: () => mockPlaywright,
      axeSourceLoader: () => "/* mock axe-core source */",
    });

    const expectedProbeUrl = `http://localhost:3000${DEFAULT_ERROR_PROBE_PATH}`;
    expect(requestedUrls).toEqual([expectedProbeUrl]);
    expect(snapshot.errorProbe).toEqual({
      url: expectedProbeUrl,
      status: 404,
      headers: {
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      },
    });
    expect(snapshot.pages).toHaveLength(1);
    expect(snapshot.pages[0]?.url).toBe("http://localhost:3000/");
    expect(injectedScripts).toEqual(["/* mock axe-core source */"]);
    expect(snapshot.pages[0]?.a11y).toEqual({
      htmlLang: "en",
      mainLandmarkCount: 1,
      visibleH1Count: 1,
      unlabeledControls: [],
      axeAvailable: true,
      axeViolations: [
        {
          id: "color-contrast",
          impact: "serious",
          description: "Insufficient contrast ratio",
          help: "Elements must meet minimum color contrast ratio thresholds",
          helpUrl: "https://dequeuniversity.com/rules/axe/4.10/color-contrast",
          nodes: [{ target: ["button.muted"], html: "<button>Go</button>" }],
        },
      ],
    });

    // UX-001 MUST NOT fail on the 404 errorProbe
    const ux1Violations = await uxNoRuntimeErrorsRule.run(
      createUxContext(snapshot),
    );
    expect(ux1Violations).toEqual([]);
  });

  it("handles missing axe-core and missing fetchContext.request cleanly without throwing", async () => {
    const mockPlaywright: PlaywrightModuleLike = {
      chromium: {
        async launch() {
          return {
            async newContext(): Promise<PlaywrightBrowserContextLike> {
              return {
                async newPage(): Promise<PlaywrightPageLike> {
                  let evaluateCall = 0;
                  return {
                    on() {},
                    async addInitScript() {},
                    async goto(url: string) {
                      return {
                        url: () => url,
                        status: () => 200,
                        headers: () => ({ ...SAFE_DOC_HEADERS }),
                        request: () => ({ resourceType: () => "document" }),
                      };
                    },
                    async evaluate<T>(): Promise<T> {
                      evaluateCall += 1;
                      if (evaluateCall === 1) {
                        return undefined as T;
                      }
                      return {
                        scrollWidth: 390,
                        innerWidth: 390,
                        cls: 0,
                        touchTargets: [],
                        mediaElements: [],
                        serviceWorkerScriptUrls: [],
                        cacheEntries: [],
                        a11y: {
                          htmlLang: "en",
                          mainLandmarkCount: 1,
                          visibleH1Count: 1,
                          unlabeledControls: [],
                        },
                      } as T;
                    },
                    async close() {},
                  };
                },
                async close() {},
              };
            },
            async close() {},
          };
        },
      },
    };

    const config: ResolvedRedChalkConfig = {
      ...DEFAULT_CONFIG,
      ux: {
        ...DEFAULT_CONFIG.ux,
        baseUrl: "http://localhost:3000",
        routes: ["/"],
        viewports: [{ width: 390, height: 844 }],
      },
    };

    const snapshot = await collectUxSnapshot({
      cwd: process.cwd(),
      config,
      playwrightLoader: () => mockPlaywright,
      axeSourceLoader: () => undefined,
    });

    expect(snapshot.errorProbe).toBeUndefined();
    expect(snapshot.pages[0]?.a11y?.axeAvailable).toBe(false);
    expect(snapshot.pages[0]?.a11y?.axeViolations).toEqual([]);
  });

  it("extracts deterministic DOM a11y fields in buildDomSnapshotScript (unlabeled icon button vs labeled button)", async () => {
    interface FakeEl {
      readonly nodeType: number;
      readonly tagName: string;
      readonly id: string;
      readonly className: string;
      readonly textContent: string;
      readonly parentElement: FakeEl | null;
      readonly childNodes: readonly FakeEl[];
      readonly attrs: Readonly<Record<string, string>>;
      getAttribute(name: string): string | null;
      hasAttribute(name: string): boolean;
      getBoundingClientRect(): { width: number; height: number };
      closest(selector: string): FakeEl | null;
      querySelectorAll(selector: string): readonly FakeEl[];
    }

    const makeEl = (
      tagName: string,
      opts: {
        id?: string;
        className?: string;
        textContent?: string;
        attrs?: Readonly<Record<string, string>>;
      } = {},
    ): FakeEl => {
      const attrs = opts.attrs ?? {};
      return {
        nodeType: 1,
        tagName: tagName.toUpperCase(),
        id: opts.id ?? "",
        className: opts.className ?? "",
        textContent: opts.textContent ?? "",
        parentElement: null,
        childNodes: [],
        attrs,
        getAttribute: (name: string) => attrs[name] ?? null,
        hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
        getBoundingClientRect: () => ({ width: 40, height: 40 }),
        closest: () => null,
        querySelectorAll: () => [],
      };
    };

    const unlabeledBtn = makeEl("button", { className: "icon-only" });
    const labeledBtn = makeEl("button", {
      className: "close-btn",
      attrs: { "aria-label": "Close" },
    });
    const h1A = makeEl("h1", { textContent: "Title A" });
    const h1B = makeEl("h1", { textContent: "Title B" });

    const sandbox = {
      window: {
        innerWidth: 1280,
        location: { href: "http://localhost:3000/" },
        getComputedStyle: () => ({
          display: "block",
          visibility: "visible",
          opacity: "1",
          aspectRatio: "auto",
          position: "static",
        }),
        __redChalkCls: 0,
      },
      navigator: {},
      document: {
        documentElement: {
          scrollWidth: 1280,
          getAttribute: () => "",
        },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
          if (sel === 'main, [role="main"]') return [];
          if (sel === 'h1, [role="heading"][aria-level="1"]') return [h1A, h1B];
          if (sel.includes("button")) return [unlabeledBtn, labeledBtn];
          return [];
        },
      },
    };

    const result: {
      readonly a11y: {
        readonly htmlLang?: string;
        readonly mainLandmarkCount: number;
        readonly visibleH1Count: number;
        readonly unlabeledControls: readonly {
          readonly selector: string;
          readonly tag: string;
        }[];
      };
    } = await vm.runInNewContext(buildDomSnapshotScript(false), sandbox);

    expect(result.a11y.htmlLang).toBeUndefined();
    expect(result.a11y.mainLandmarkCount).toBe(0);
    expect(result.a11y.visibleH1Count).toBe(2);
    expect(result.a11y.unlabeledControls).toEqual([
      { selector: "button.icon-only", tag: "button" },
    ]);
  });
});

describe("UX-005 Wave 3 upgrade (404 errorProbe headers, CSP nonce rotation, x-nonce leak)", () => {
  it("flags missing core security headers and x-nonce leak on 404 errorProbe", async () => {
    const httpsHeaders: Readonly<Record<string, string>> = {
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "content-security-policy":
        "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'",
    };

    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          documentHeaders: httpsHeaders,
        }),
      ],
      pwaResources: [],
      errorProbe: {
        url: `https://app.example.com${DEFAULT_ERROR_PROBE_PATH}`,
        status: 404,
        headers: {
          "x-nonce": "leaked-404-nonce",
        },
      },
    };

    const violations = await uxSecurityHeadersRule.run(createUxContext(snapshot));
    const messages = violations.map((v) => v.message);

    expect(violations).toHaveLength(6);
    expect(violations.every((v) => v.file.includes(DEFAULT_ERROR_PROBE_PATH))).toBe(
      true,
    );
    expect(messages.some((m) => m.includes("X-Content-Type-Options"))).toBe(true);
    expect(messages.some((m) => m.includes("clickjacking"))).toBe(true);
    expect(messages.some((m) => m.includes("Referrer-Policy"))).toBe(true);
    expect(messages.some((m) => m.includes("Strict-Transport-Security"))).toBe(
      true,
    );
    expect(messages.some((m) => m.includes("Content-Security-Policy"))).toBe(true);
    expect(messages.some((m) => m.includes("x-nonce"))).toBe(true);
  });

  it("passes when 404 errorProbe sends core security headers without x-nonce", async () => {
    const httpsHeaders: Readonly<Record<string, string>> = {
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "strict-transport-security": "max-age=31536000; includeSubDomains",
      "content-security-policy":
        "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'",
    };

    const snapshot: UxRunSnapshot = {
      baseUrl: "https://app.example.com/",
      pages: [
        createPageSnapshot({
          url: "https://app.example.com/",
          documentHeaders: httpsHeaders,
        }),
      ],
      pwaResources: [],
      errorProbe: {
        url: `https://app.example.com${DEFAULT_ERROR_PROBE_PATH}`,
        status: 404,
        headers: httpsHeaders,
      },
    };

    const violations = await uxSecurityHeadersRule.run(createUxContext(snapshot));
    expect(violations).toEqual([]);
  });

  it("flags static/reused CSP nonce across dual viewports and leaked x-nonce header, while passing rotated nonces", async () => {
    const reusedSnapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          viewport: { width: 390, height: 844 },
          documentHeaders: {
            ...SAFE_DOC_HEADERS,
            "x-nonce": "static-token-123",
            "content-security-policy":
              "default-src 'self'; script-src 'self' 'nonce-static-token-123'; object-src 'none'; frame-ancestors 'none'",
          },
        }),
        createPageSnapshot({
          viewport: { width: 1280, height: 800 },
          documentHeaders: {
            ...SAFE_DOC_HEADERS,
            "x-nonce": "static-token-123",
            "content-security-policy":
              "default-src 'self'; script-src 'self' 'nonce-static-token-123'; object-src 'none'; frame-ancestors 'none'",
          },
        }),
      ],
      pwaResources: [],
    };

    const reusedViolations = await uxSecurityHeadersRule.run(
      createUxContext(reusedSnapshot),
    );
    expect(reusedViolations).toHaveLength(2);
    expect(
      reusedViolations.some((v) => v.message.includes("x-nonce")),
    ).toBe(true);
    expect(
      reusedViolations.some(
        (v) =>
          v.message.includes("reuses a static script nonce") &&
          v.message.includes("'nonce-static-token-123'"),
      ),
    ).toBe(true);

    const rotatedSnapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          viewport: { width: 390, height: 844 },
          documentHeaders: {
            ...SAFE_DOC_HEADERS,
            "content-security-policy":
              "default-src 'self'; script-src 'self' 'nonce-fresh-mobile-abc'; script-src-elem 'self' 'nonce-fresh-mobile-abc'; object-src 'none'; frame-ancestors 'none'",
          },
        }),
        createPageSnapshot({
          viewport: { width: 1280, height: 800 },
          documentHeaders: {
            ...SAFE_DOC_HEADERS,
            "content-security-policy":
              "default-src 'self'; script-src 'self' 'nonce-fresh-desktop-xyz'; script-src-elem 'self' 'nonce-fresh-desktop-xyz'; object-src 'none'; frame-ancestors 'none'",
          },
        }),
      ],
      pwaResources: [],
    };

    const rotatedViolations = await uxSecurityHeadersRule.run(
      createUxContext(rotatedSnapshot),
    );
    expect(rotatedViolations).toEqual([]);
  });
});

describe("UX-006 (ux-wcag-a11y)", () => {
  it("passes for accessible pages with html lang, main landmark, 0 or 1 visible h1, labeled controls, and no axe violations", async () => {
    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          viewport: { width: 390, height: 844 },
          a11y: {
            htmlLang: "en",
            mainLandmarkCount: 1,
            visibleH1Count: 1,
            unlabeledControls: [],
            axeAvailable: true,
            axeViolations: [],
          },
        }),
        createPageSnapshot({
          route: "/about",
          url: "http://localhost:3000/about",
          viewport: { width: 1280, height: 800 },
          a11y: {
            htmlLang: "en-US",
            mainLandmarkCount: 1,
            visibleH1Count: 0,
            unlabeledControls: [],
            axeAvailable: false,
            axeViolations: [],
          },
        }),
        // Missing a11y snapshot skips gracefully
        createPageSnapshot({
          route: "/legacy",
          url: "http://localhost:3000/legacy",
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxWcagA11yRule.run(createUxContext(snapshot));
    expect(violations).toEqual([]);
  });

  it("flags missing html lang, missing main landmark, multiple visible h1s, unlabeled controls, and axe-core WCAG 2.2 violations (deduped across viewports)", async () => {
    const failingA11y = {
      mainLandmarkCount: 0,
      visibleH1Count: 2,
      unlabeledControls: [
        { selector: "button.icon-close", tag: "button" },
        { selector: "div#toggle", tag: "div", role: "switch" },
      ],
      axeAvailable: true,
      axeViolations: [
        {
          id: "color-contrast",
          impact: "serious",
          description: "Ensures contrast meets WCAG 2 AA thresholds",
          help: "Elements must meet minimum color contrast ratio thresholds",
          helpUrl: "https://dequeuniversity.com/rules/axe/4.10/color-contrast",
          nodes: [{ target: ["p.subtle"] }],
        },
      ],
    };

    const snapshot: UxRunSnapshot = {
      baseUrl: "http://localhost:3000/",
      pages: [
        createPageSnapshot({
          viewport: { width: 390, height: 844 },
          a11y: failingA11y,
        }),
        createPageSnapshot({
          viewport: { width: 1280, height: 800 },
          a11y: failingA11y,
        }),
      ],
      pwaResources: [],
    };

    const violations = await uxWcagA11yRule.run(createUxContext(snapshot));
    const messages = violations.map((v) => v.message);

    expect(violations).toHaveLength(6);
    expect(violations.every((v) => v.code === "UX-006")).toBe(true);
    expect(violations.every((v) => v.docsUrl === "docs/rules.md#ux-006")).toBe(
      true,
    );
    expect(messages.some((m) => m.includes("`lang` attribute on `<html>`"))).toBe(
      true,
    );
    expect(messages.some((m) => m.includes("`<main>` landmark"))).toBe(true);
    expect(messages.some((m) => m.includes("2 visible `<h1>`"))).toBe(true);
    expect(
      messages.some(
        (m) => m.includes("button.icon-close") && m.includes("no accessible name"),
      ),
    ).toBe(true);
    expect(
      messages.some(
        (m) => m.includes("div#toggle") && m.includes('role="switch"'),
      ),
    ).toBe(true);
    expect(
      messages.some(
        (m) =>
          m.includes("color-contrast") &&
          m.includes("serious") &&
          m.includes("p.subtle"),
      ),
    ).toBe(true);
    expect(
      violations.some((v) =>
        v.fix.includes("https://dequeuniversity.com/rules/axe/4.10/color-contrast"),
      ),
    ).toBe(true);
  });
});

describe("UX-007 (ux-suspense-fallback)", () => {
  it("flags missing fallback and blank fallbacks around UI content while allowing Skeleton fallbacks and headless null-returning hook readers", async () => {
    const dir = createTempProject({
      "src/app/dashboard/page.tsx": [
        "import React, { Suspense } from 'react';",
        "import { DashboardContent, UserProfile } from './components';",
        "",
        "export default function DashboardPage() {",
        "  return (",
        "    <div>",
        "      <Suspense>",
        "        <DashboardContent />",
        "      </Suspense>",
        "      <Suspense fallback={null}>",
        "        <DashboardContent />",
        "      </Suspense>",
        "      <React.Suspense fallback={<></>}>",
        "        <UserProfile />",
        "      </React.Suspense>",
        "      <Suspense fallback={<React.Fragment />}>",
        "        <UserProfile />",
        "      </Suspense>",
        "    </div>",
        "  );",
        "}",
      ].join("\n"),
      "src/app/search/page.tsx": [
        "import { Suspense, useEffect } from 'react';",
        "import { useSearchParams } from 'next/navigation';",
        "import { AnalyticsTracker } from './analytics';",
        "",
        "function SearchParamsReader() {",
        "  const params = useSearchParams();",
        "  useEffect(() => {",
        "    void params.get('q');",
        "  }, [params]);",
        "  return null;",
        "}",
        "",
        "export default function SearchPage() {",
        "  return (",
        "    <>",
        "      <Suspense fallback={null}>",
        "        <SearchParamsReader />",
        "      </Suspense>",
        "      <Suspense fallback={null}>",
        "        <AnalyticsTracker />",
        "      </Suspense>",
        "      <main>Search results</main>",
        "    </>",
        "  );",
        "}",
      ].join("\n"),
      "src/components/CleanDashboard.tsx": [
        "import { Suspense } from 'react';",
        "import { DashboardContent } from './DashboardContent';",
        "import { DashboardSkeleton } from './DashboardSkeleton';",
        "",
        "export function CleanDashboard() {",
        "  return (",
        "    <Suspense fallback={<DashboardSkeleton />}>",
        "      <DashboardContent />",
        "    </Suspense>",
        "  );",
        "}",
      ].join("\n"),
    });

    try {
      const violations = await uxSuspenseFallbackRule.run(
        createStaticContext(dir),
      );
      expect(violations).toHaveLength(4);
      expect(violations.every((v) => v.code === "UX-007")).toBe(true);
      expect(violations.every((v) => v.severity === "warn")).toBe(true);
      expect(violations.every((v) => v.docsUrl === "docs/rules.md#ux-007")).toBe(
        true,
      );
      expect(
        violations.every((v) => v.file === "src/app/dashboard/page.tsx"),
      ).toBe(true);
      expect(violations[0]?.message).toContain("missing a `fallback` prop");
      expect(violations[1]?.message).toContain("fallback={null}");
      expect(violations[2]?.message).toContain("fallback={<></>}");
      expect(violations[3]?.message).toContain("fallback={<Fragment />}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("UX-008 (ux-custom-modal-a11y)", () => {
  it("flags custom non-dialog modals missing Escape or focus restoration while exempting native <dialog>, Radix Dialog, and compliant custom modals", async () => {
    const dir = createTempProject({
      "src/components/NativeDialog.tsx": [
        "import { useRef } from 'react';",
        "",
        "export function NativeDialog() {",
        "  const ref = useRef<HTMLDialogElement>(null);",
        "  return (",
        "    <dialog ref={ref} aria-modal=\"true\">",
        "      <p>Native dialog handles Escape via cancel event</p>",
        "    </dialog>",
        "  );",
        "}",
      ].join("\n"),
      "src/components/RadixDialog.tsx": [
        "import * as Dialog from '@radix-ui/react-dialog';",
        "",
        "export function RadixDialog() {",
        "  return (",
        "    <Dialog.Root>",
        "      <Dialog.Content aria-modal=\"true\">Managed by Radix</Dialog.Content>",
        "    </Dialog.Root>",
        "  );",
        "}",
      ].join("\n"),
      "src/components/CompliantCustomModal.tsx": [
        "import { useEffect } from 'react';",
        "",
        "export function CompliantCustomModal({ open, onClose }: { open: boolean; onClose: () => void }) {",
        "  useEffect(() => {",
        "    if (!open) return;",
        "    const prev = document.activeElement as HTMLElement | null;",
        "    const onKeyDown = (e: KeyboardEvent) => {",
        "      if (e.key === 'Escape') onClose();",
        "    };",
        "    window.addEventListener('keydown', onKeyDown);",
        "    return () => {",
        "      window.removeEventListener('keydown', onKeyDown);",
        "      prev?.focus();",
        "    };",
        "  }, [open, onClose]);",
        "  if (!open) return null;",
        "  return <div role=\"dialog\" aria-modal=\"true\"><button onClick={onClose}>Close</button></div>;",
        "}",
      ].join("\n"),
      "src/components/BadModals.tsx": [
        "import { useEffect } from 'react';",
        "",
        "export function MissingBothModal() {",
        "  return <div role=\"dialog\" aria-modal=\"true\"><p>No keyboard or focus</p></div>;",
        "}",
        "",
        "export function MissingFocusModal({ onClose }: { onClose: () => void }) {",
        "  return (",
        "    <section role=\"dialog\" onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>",
        "      <p>Missing focus restore</p>",
        "    </section>",
        "  );",
        "}",
        "",
        "export function MissingEscapeModal() {",
        "  useEffect(() => {",
        "    const prev = document.activeElement as HTMLElement | null;",
        "    return () => prev?.focus();",
        "  }, []);",
        "  return <div aria-modal={true}><p>Missing Escape</p></div>;",
        "}",
      ].join("\n"),
    });

    try {
      const violations = await uxCustomModalA11yRule.run(
        createStaticContext(dir),
      );
      expect(violations).toHaveLength(3);
      expect(violations.every((v) => v.code === "UX-008")).toBe(true);
      expect(violations.every((v) => v.severity === "warn")).toBe(true);
      expect(violations.every((v) => v.docsUrl === "docs/rules.md#ux-008")).toBe(
        true,
      );
      expect(
        violations.every((v) => v.file === "src/components/BadModals.tsx"),
      ).toBe(true);
      expect(violations[0]?.message).toContain("missing keyboard `Escape` dismissal and focus");
      expect(violations[1]?.message).toContain("missing focus management/restoration");
      expect(violations[2]?.message).toContain("missing keyboard `Escape` dismissal");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
