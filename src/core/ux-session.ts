import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RedChalkError } from "./errors.ts";
import type {
  ResolvedRedChalkConfig,
  RuleContext,
  UxCacheEntry,
  UxConsoleError,
  UxFetchedResource,
  UxMediaElement,
  UxPageSnapshot,
  UxResponseRecord,
  UxRunSnapshot,
  UxTouchTarget,
  UxViewport,
} from "./types.ts";

export const DEFAULT_UX_VIEWPORTS: readonly UxViewport[] = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];

export const DEFAULT_UX_ROUTES: readonly string[] = ["/"];
export const DEFAULT_UX_NAVIGATION_TIMEOUT_MS = 15_000;
export const DEFAULT_UX_MAX_CLS = 0.1;
export const DEFAULT_UX_MIN_TOUCH_TARGET_PX = 44;
export const DEFAULT_API_PATH_PREFIX = "/api/";

export interface PlaywrightConsoleMessageLike {
  type(): string;
  text(): string;
  location?: () => { url?: string; lineNumber?: number };
}

export interface PlaywrightRequestLike {
  resourceType(): string;
  isNavigationRequest?: () => boolean;
}

export interface PlaywrightResponseLike {
  url(): string;
  status(): number;
  headers(): Record<string, string>;
  request(): PlaywrightRequestLike;
}

export interface PlaywrightApiResponseLike {
  status(): number;
  headers(): Record<string, string>;
}

export interface PlaywrightApiRequestContextLike {
  get(
    url: string,
    options?: { readonly timeout?: number },
  ): Promise<PlaywrightApiResponseLike>;
}

export interface PlaywrightPageLike {
  on(event: "console", listener: (msg: PlaywrightConsoleMessageLike) => void): void;
  on(event: "pageerror", listener: (err: unknown) => void): void;
  on(event: "response", listener: (res: PlaywrightResponseLike) => void): void;
  addInitScript(script: string): Promise<void>;
  goto(
    url: string,
    options?: { readonly waitUntil?: string; readonly timeout?: number },
  ): Promise<PlaywrightResponseLike | null>;
  evaluate<T>(pageFunction: string | (() => T | Promise<T>)): Promise<T>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserContextLike {
  readonly request?: PlaywrightApiRequestContextLike;
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

export interface PlaywrightBrowserLike {
  newContext(options?: {
    readonly viewport?: { readonly width: number; readonly height: number };
  }): Promise<PlaywrightBrowserContextLike>;
  close(): Promise<void>;
}

export interface PlaywrightModuleLike {
  readonly chromium: {
    launch(options?: { readonly headless?: boolean }): Promise<PlaywrightBrowserLike>;
  };
}

export type PlaywrightLoader = (cwd: string) => PlaywrightModuleLike;

function normalizeHeaders(
  headers: Record<string, string>,
): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

export function validateUxBaseUrl(baseUrl: string | undefined): string {
  if (baseUrl === undefined || baseUrl.trim().length === 0) {
    throw new RedChalkError(
      "UX rules require `ux.baseUrl` to be configured (e.g. `http://localhost:3000`).",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (error) {
    throw new RedChalkError(
      `Invalid \`ux.baseUrl\` "${baseUrl}": expected a valid http:// or https:// URL.`,
      { cause: error },
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RedChalkError(
      `Invalid \`ux.baseUrl\` "${baseUrl}": protocol must be http: or https:.`,
    );
  }
  return parsed.href;
}

export function resolveUxRouteUrl(route: string, baseUrl: string): string {
  const baseOrigin = new URL(baseUrl).origin;
  let resolved: URL;
  try {
    resolved = new URL(route, baseUrl);
  } catch (error) {
    throw new RedChalkError(
      `Invalid \`ux.routes\` entry "${route}": expected a valid route relative to \`ux.baseUrl\` (${baseUrl}).`,
      { cause: error },
    );
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
    throw new RedChalkError(
      `Invalid \`ux.routes\` entry "${route}": resolved protocol "${resolved.protocol}" must be http: or https:.`,
    );
  }
  if (resolved.origin !== baseOrigin) {
    throw new RedChalkError(
      `Invalid \`ux.routes\` entry "${route}": resolved origin "${resolved.origin}" does not match \`ux.baseUrl\` origin "${baseOrigin}".`,
    );
  }
  return resolved.href;
}

export function loadPlaywright(
  cwd: string,
  loaderFn?: PlaywrightLoader,
): PlaywrightModuleLike {
  try {
    const mod: unknown =
      loaderFn !== undefined
        ? loaderFn(cwd)
        : createRequire(pathToFileURL(path.join(cwd, "package.json")).href)(
            "playwright",
          );
    if (
      typeof mod !== "object" ||
      mod === null ||
      !("chromium" in mod) ||
      typeof (mod as Record<string, unknown>)["chromium"] !== "object" ||
      (mod as Record<string, unknown>)["chromium"] === null
    ) {
      throw new Error("Loaded playwright module is missing `chromium`.");
    }
    return mod as PlaywrightModuleLike;
  } catch (error) {
    if (error instanceof RedChalkError) {
      throw error;
    }
    throw new RedChalkError(
      "Playwright is required to run `ux` tier rules, but it is not installed. Install it with: pnpm add -D playwright",
      { cause: error },
    );
  }
}

const CLS_INIT_SCRIPT = `
(() => {
  window.__redChalkCls = 0;
  try {
    if (typeof PerformanceObserver !== "undefined") {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (!entry.hadRecentInput && typeof entry.value === "number") {
            window.__redChalkCls += entry.value;
          }
        }
      });
      observer.observe({ type: "layout-shift", buffered: true });
    }
  } catch {
    // PerformanceObserver layout-shift unsupported in this browser context.
  }
})();
`;

const SETTLE_RAF_SCRIPT = `
new Promise((resolve) => {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
  } else {
    resolve(undefined);
  }
})
`;

interface RawDomSnapshot {
  readonly scrollWidth: number;
  readonly innerWidth: number;
  readonly cls: number;
  readonly touchTargets: readonly UxTouchTarget[];
  readonly mediaElements: readonly UxMediaElement[];
  readonly manifestHref?: string;
  readonly serviceWorkerScriptUrls: readonly string[];
  readonly cacheEntries: readonly UxCacheEntry[];
}

function buildDomSnapshotScript(collectTouchTargets: boolean): string {
  return `
(async () => {
  const describeSelector = (el) => {
    const tag = el.tagName.toLowerCase();
    if (el.id) return tag + "#" + el.id;
    const testId = el.getAttribute("data-testid");
    if (testId) return tag + '[data-testid="' + testId + '"]';
    const cls = typeof el.className === "string"
      ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join(".")
      : "";
    return cls ? tag + "." + cls : tag;
  };

  const isVisible = (el) => {
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  };

  const touchTargets = [];
  if (${collectTouchTargets ? "true" : "false"}) {
    const interactiveSelector = [
      "a[href]",
      "button",
      'input:not([type="hidden"])',
      "select",
      "textarea",
      "summary",
      '[role="button"]',
      '[role="link"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="switch"]',
      '[role="tab"]',
      '[tabindex]:not([tabindex="-1"])'
    ].join(",");

    for (const el of document.querySelectorAll(interactiveSelector)) {
      if (el.hasAttribute("disabled") || el.getAttribute("aria-hidden") === "true") {
        continue;
      }
      if (!isVisible(el)) {
        continue;
      }
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const isInlineProseLink =
        el.tagName === "A" &&
        style.display === "inline" &&
        el.closest("p, li, blockquote, figcaption") !== null;
      touchTargets.push({
        selector: describeSelector(el),
        tag: el.tagName.toLowerCase(),
        text: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 60),
        width: rect.width,
        height: rect.height,
        isInlineProseLink
      });
    }
  }

  const mediaElements = [];
  for (const el of document.querySelectorAll("img, video")) {
    if (!isVisible(el)) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const hasWidthAttr = el.hasAttribute("width") && (el.getAttribute("width") || "").trim() !== "";
    const hasHeightAttr = el.hasAttribute("height") && (el.getAttribute("height") || "").trim() !== "";
    const aspectRatio = style.aspectRatio || "";
    const hasAspectRatio = aspectRatio !== "" && aspectRatio !== "auto" && aspectRatio !== "normal";
    const isAbsoluteOrFixed = style.position === "absolute" || style.position === "fixed";

    let hasExplicitCssDimensions = false;
    if (typeof el.computedStyleMap === "function") {
      try {
        const styleMap = el.computedStyleMap();
        const cssW = styleMap.get("width")?.toString();
        const cssH = styleMap.get("height")?.toString();
        hasExplicitCssDimensions =
          cssW !== undefined && cssW !== "auto" && cssH !== undefined && cssH !== "auto";
      } catch {
        hasExplicitCssDimensions = false;
      }
    }

    mediaElements.push({
      tag: el.tagName.toLowerCase() === "video" ? "video" : "img",
      src: el.getAttribute("src") || el.currentSrc || "",
      selector: describeSelector(el),
      hasWidthAttr,
      hasHeightAttr,
      hasAspectRatio,
      hasExplicitCssDimensions,
      isAbsoluteOrFixed,
      renderedWidth: rect.width,
      renderedHeight: rect.height
    });
  }

  let manifestHref;
  const manifestLink = document.querySelector('link[rel="manifest"]');
  const rawManifestHref = manifestLink ? manifestLink.getAttribute("href") : null;
  if (rawManifestHref && rawManifestHref.trim().length > 0) {
    try {
      manifestHref = new URL(rawManifestHref, window.location.href).href;
    } catch {
      manifestHref = rawManifestHref;
    }
  }

  const serviceWorkerScriptUrls = [];
  try {
    if (navigator.serviceWorker && typeof navigator.serviceWorker.getRegistrations === "function") {
      const regs = await navigator.serviceWorker.getRegistrations();
      const seen = new Set();
      for (const reg of regs) {
        for (const worker of [reg.active, reg.waiting, reg.installing]) {
          if (worker && typeof worker.scriptURL === "string" && !seen.has(worker.scriptURL)) {
            seen.add(worker.scriptURL);
            serviceWorkerScriptUrls.push(worker.scriptURL);
          }
        }
      }
    }
  } catch {
    // Service worker API unavailable on this origin.
  }

  const cacheEntries = [];
  try {
    if (typeof window.caches !== "undefined" && typeof window.caches.keys === "function") {
      const names = await window.caches.keys();
      for (const cacheName of names) {
        const cache = await window.caches.open(cacheName);
        const requests = await cache.keys();
        cacheEntries.push({
          cacheName,
          urls: requests.map((req) => req.url)
        });
      }
    }
  } catch {
    // Cache Storage API unavailable on this origin.
  }

  return {
    scrollWidth: document.documentElement ? document.documentElement.scrollWidth : window.innerWidth,
    innerWidth: window.innerWidth,
    cls: typeof window.__redChalkCls === "number" ? window.__redChalkCls : 0,
    touchTargets,
    mediaElements,
    ...(manifestHref !== undefined ? { manifestHref } : {}),
    serviceWorkerScriptUrls,
    cacheEntries
  };
})()
`;
}

export interface CollectUxSnapshotOptions {
  readonly cwd: string;
  readonly config: ResolvedRedChalkConfig;
  readonly playwrightLoader?: PlaywrightLoader;
}

export async function collectUxSnapshot(
  options: CollectUxSnapshotOptions,
): Promise<UxRunSnapshot> {
  const { cwd, config, playwrightLoader } = options;
  const baseUrl = validateUxBaseUrl(config.ux.baseUrl);
  const routes =
    config.ux.routes !== undefined && config.ux.routes.length > 0
      ? config.ux.routes
      : DEFAULT_UX_ROUTES;
  const resolvedRoutes = routes.map((route) => ({
    route,
    targetUrl: resolveUxRouteUrl(route, baseUrl),
  }));
  const playwright = loadPlaywright(cwd, playwrightLoader);
  const viewports =
    config.ux.viewports !== undefined && config.ux.viewports.length > 0
      ? config.ux.viewports
      : DEFAULT_UX_VIEWPORTS;
  const headless = config.ux.headless ?? true;
  const timeout =
    config.ux.navigationTimeoutMs ?? DEFAULT_UX_NAVIGATION_TIMEOUT_MS;

  const browser = await playwright.chromium.launch({ headless });
  const pages: UxPageSnapshot[] = [];
  const manifestUrls = new Set<string>();
  const swScriptUrls = new Set<string>();
  const pwaResources: UxFetchedResource[] = [];

  try {
    for (const viewport of viewports) {
      const browserContext = await browser.newContext({ viewport });
      try {
        for (const { route, targetUrl } of resolvedRoutes) {
          const page = await browserContext.newPage();
          const consoleErrors: UxConsoleError[] = [];
          const pageErrors: string[] = [];
          const responses: UxResponseRecord[] = [];

          try {
            page.on("console", (msg) => {
              if (msg.type() !== "error") {
                return;
              }
              const loc = msg.location?.();
              consoleErrors.push({
                text: msg.text(),
                ...(loc?.url !== undefined ? { locationUrl: loc.url } : {}),
                ...(loc?.lineNumber !== undefined
                  ? { lineNumber: loc.lineNumber }
                  : {}),
              });
            });

            page.on("pageerror", (err) => {
              pageErrors.push(err instanceof Error ? err.message : String(err));
            });

            page.on("response", (res) => {
              const req = res.request();
              const resourceType = req.resourceType();
              const isDocument =
                resourceType === "document" ||
                (req.isNavigationRequest?.() ?? false);
              responses.push({
                url: res.url(),
                status: res.status(),
                resourceType,
                headers: normalizeHeaders(res.headers()),
                isDocument,
              });
            });

            await page.addInitScript(CLS_INIT_SCRIPT);

            let docResponse: PlaywrightResponseLike | null;
            try {
              docResponse = await page.goto(targetUrl, {
                waitUntil: "load",
                timeout,
              });
            } catch (error) {
              const detail =
                error instanceof Error ? error.message : String(error);
              throw new RedChalkError(
                `Failed to navigate to ${targetUrl}: ${detail}`,
                { cause: error },
              );
            }

            await page.evaluate(SETTLE_RAF_SCRIPT);
            const domSnapshot = await page.evaluate<RawDomSnapshot>(
              buildDomSnapshotScript(viewport.width <= 768),
            );

            if (domSnapshot.manifestHref !== undefined) {
              manifestUrls.add(domSnapshot.manifestHref);
            }
            for (const swUrl of domSnapshot.serviceWorkerScriptUrls) {
              swScriptUrls.add(swUrl);
            }

            const documentStatus = docResponse?.status() ?? 0;
            const documentHeaders =
              docResponse !== null ? normalizeHeaders(docResponse.headers()) : {};

            pages.push({
              route,
              url: targetUrl,
              viewport,
              documentStatus,
              documentHeaders,
              consoleErrors,
              pageErrors,
              responses,
              scrollWidth: domSnapshot.scrollWidth,
              innerWidth: domSnapshot.innerWidth,
              touchTargets: domSnapshot.touchTargets,
              cls: domSnapshot.cls,
              mediaElements: domSnapshot.mediaElements,
              ...(domSnapshot.manifestHref !== undefined
                ? { manifestHref: domSnapshot.manifestHref }
                : {}),
              serviceWorkerScriptUrls: domSnapshot.serviceWorkerScriptUrls,
              cacheEntries: domSnapshot.cacheEntries,
            });
          } finally {
            await page.close();
          }
        }
      } finally {
        await browserContext.close();
      }
    }

    // Fetch discovered manifest and service worker URLs once per run for header checks.
    if (manifestUrls.size > 0 || swScriptUrls.size > 0) {
      const fetchContext = await browser.newContext();
      try {
        const fetchResource = async (
          kind: "manifest" | "service-worker",
          url: string,
        ): Promise<void> => {
          // Reuse headers from an observed page response if browserContext.request is absent
          if (fetchContext.request === undefined) {
            for (const pageSnap of pages) {
              const matched = pageSnap.responses.find((r) => r.url === url);
              if (matched !== undefined) {
                pwaResources.push({
                  kind,
                  url,
                  status: matched.status,
                  headers: matched.headers,
                });
                return;
              }
            }
            return;
          }
          try {
            const res = await fetchContext.request.get(url, { timeout });
            pwaResources.push({
              kind,
              url,
              status: res.status(),
              headers: normalizeHeaders(res.headers()),
            });
          } catch {
            // If direct fetch fails, fall back to any observed response captured during navigation.
            for (const pageSnap of pages) {
              const matched = pageSnap.responses.find((r) => r.url === url);
              if (matched !== undefined) {
                pwaResources.push({
                  kind,
                  url,
                  status: matched.status,
                  headers: matched.headers,
                });
                return;
              }
            }
          }
        };

        for (const url of [...manifestUrls].sort((a, b) => a.localeCompare(b))) {
          await fetchResource("manifest", url);
        }
        for (const url of [...swScriptUrls].sort((a, b) => a.localeCompare(b))) {
          await fetchResource("service-worker", url);
        }
      } finally {
        await fetchContext.close();
      }
    }
  } finally {
    await browser.close();
  }

  return {
    baseUrl,
    pages,
    pwaResources,
  };
}

export async function resolveUxSnapshot(
  context: RuleContext,
  playwrightLoader?: PlaywrightLoader,
): Promise<UxRunSnapshot> {
  if (context.uxSnapshot !== undefined) {
    return context.uxSnapshot;
  }
  return collectUxSnapshot({
    cwd: context.cwd,
    config: context.config,
    ...(playwrightLoader !== undefined ? { playwrightLoader } : {}),
  });
}
