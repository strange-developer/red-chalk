import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RedChalkError } from "./errors.ts";
import type {
  ResolvedRedChalkConfig,
  RuleContext,
  UxA11ySnapshot,
  UxAxeViolation,
  UxCacheEntry,
  UxConsoleError,
  UxErrorProbe,
  UxFetchedResource,
  UxMediaElement,
  UxPageSnapshot,
  UxResponseRecord,
  UxRunSnapshot,
  UxTouchTarget,
  UxUnlabeledControl,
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
export const DEFAULT_ERROR_PROBE_PATH = "/__red_chalk_404_probe__";
export const SETTLE_ANIMATIONS_MAX_MS = 500;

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
  addScriptTag?: (options: {
    readonly content?: string;
    readonly path?: string;
  }) => Promise<unknown>;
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
export type AxeSourceLoader = (cwd: string) => string | undefined;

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

export function loadAxeCoreSource(
  cwd: string,
  axeSourceLoader?: AxeSourceLoader,
): string | undefined {
  if (axeSourceLoader !== undefined) {
    return axeSourceLoader(cwd);
  }
  try {
    const mod: unknown = createRequire(
      pathToFileURL(path.join(cwd, "package.json")).href,
    )("axe-core");
    if (typeof mod === "object" && mod !== null && "source" in mod) {
      const source: unknown = Reflect.get(mod, "source");
      if (typeof source === "string" && source.length > 0) {
        return source;
      }
    }
  } catch {
    // axe-core is optional; fall back to deterministic DOM a11y checks.
  }
  return undefined;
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

export const SETTLE_RAF_SCRIPT = `
(async () => {
  await new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
    } else {
      resolve(undefined);
    }
  });
  try {
    if (typeof document !== "undefined" && typeof document.getAnimations === "function") {
      const animations = document.getAnimations();
      const finite = animations.filter((anim) => {
        if (!anim || anim.playState !== "running") {
          return false;
        }
        if (!anim.effect || typeof anim.effect.getComputedTiming !== "function") {
          return false;
        }
        const timing = anim.effect.getComputedTiming();
        return timing !== null && timing !== undefined && Number.isFinite(timing.iterations);
      });
      if (finite.length > 0) {
        let timer;
        await Promise.race([
          Promise.allSettled(finite.map((anim) => anim.finished)),
          new Promise((resolve) => {
            timer = setTimeout(resolve, ${SETTLE_ANIMATIONS_MAX_MS});
          })
        ]);
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
  } catch {
    // Animation settling unavailable in this browser context.
  }
})()
`;

const AXE_RUN_SCRIPT = `
(async () => {
  if (typeof window === "undefined" || !window.axe || typeof window.axe.run !== "function") {
    return { available: false, violations: [] };
  }
  const result = await window.axe.run(document, {
    runOnly: {
      type: "tag",
      values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]
    }
  });
  const violations = Array.isArray(result && result.violations)
    ? result.violations.map((v) => ({
        id: String(v && v.id ? v.id : ""),
        ...(typeof (v && v.impact) === "string" && v.impact.length > 0 ? { impact: v.impact } : {}),
        description: String(v && v.description ? v.description : ""),
        help: String(v && v.help ? v.help : ""),
        ...(typeof (v && v.helpUrl) === "string" && v.helpUrl.length > 0 ? { helpUrl: v.helpUrl } : {}),
        nodes: Array.isArray(v && v.nodes)
          ? v.nodes.map((n) => ({
              target: Array.isArray(n && n.target) ? n.target.map((t) => String(t)) : [],
              ...(typeof (n && n.html) === "string" && n.html.length > 0 ? { html: n.html } : {})
            }))
          : []
      }))
    : [];
  return { available: true, violations };
})()
`;

interface RawDomA11ySnapshot {
  readonly htmlLang?: string;
  readonly mainLandmarkCount: number;
  readonly visibleH1Count: number;
  readonly unlabeledControls: readonly UxUnlabeledControl[];
}

interface RawDomSnapshot {
  readonly scrollWidth: number;
  readonly innerWidth: number;
  readonly cls: number;
  readonly touchTargets: readonly UxTouchTarget[];
  readonly mediaElements: readonly UxMediaElement[];
  readonly manifestHref?: string;
  readonly serviceWorkerScriptUrls: readonly string[];
  readonly cacheEntries: readonly UxCacheEntry[];
  readonly a11y?: RawDomA11ySnapshot;
}

interface RawAxeRunResult {
  readonly available?: boolean;
  readonly violations?: readonly unknown[];
}

function normalizeAxeViolations(raw: readonly unknown[] | undefined): readonly UxAxeViolation[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const normalized: UxAxeViolation[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const idVal: unknown = Reflect.get(item, "id");
    const id = typeof idVal === "string" ? idVal.trim() : "";
    if (id.length === 0) {
      continue;
    }
    const impactVal: unknown = Reflect.get(item, "impact");
    const descVal: unknown = Reflect.get(item, "description");
    const helpVal: unknown = Reflect.get(item, "help");
    const helpUrlVal: unknown = Reflect.get(item, "helpUrl");
    const nodesVal: unknown = Reflect.get(item, "nodes");

    const nodes: Array<{ readonly target: readonly string[]; readonly html?: string }> = [];
    if (Array.isArray(nodesVal)) {
      for (const rawNode of nodesVal) {
        if (typeof rawNode !== "object" || rawNode === null) {
          continue;
        }
        const targetVal: unknown = Reflect.get(rawNode, "target");
        const htmlVal: unknown = Reflect.get(rawNode, "html");
        const target = Array.isArray(targetVal)
          ? targetVal.filter((t): t is string => typeof t === "string" && t.length > 0)
          : [];
        nodes.push({
          target,
          ...(typeof htmlVal === "string" && htmlVal.length > 0 ? { html: htmlVal } : {}),
        });
      }
    }

    normalized.push({
      id,
      ...(typeof impactVal === "string" && impactVal.length > 0 ? { impact: impactVal } : {}),
      description: typeof descVal === "string" ? descVal : "",
      help: typeof helpVal === "string" ? helpVal : id,
      ...(typeof helpUrlVal === "string" && helpUrlVal.length > 0 ? { helpUrl: helpUrlVal } : {}),
      nodes,
    });
  }
  return normalized;
}

export function buildDomSnapshotScript(collectTouchTargets: boolean): string {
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

  const isAriaHidden = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.getAttribute("aria-hidden") === "true" || cur.hasAttribute("hidden")) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const isLandmarkVisible = (el) => {
    if (isAriaHidden(el)) {
      return false;
    }
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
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

  // Deterministic DOM accessibility snapshot
  const rawHtmlLang = (document.documentElement?.getAttribute("lang") || "").trim();
  const htmlLang = rawHtmlLang.length > 0 ? rawHtmlLang : undefined;

  let mainLandmarkCount = 0;
  for (const el of document.querySelectorAll('main, [role="main"]')) {
    if (isLandmarkVisible(el)) {
      mainLandmarkCount += 1;
    }
  }

  let visibleH1Count = 0;
  for (const el of document.querySelectorAll('h1, [role="heading"][aria-level="1"]')) {
    if (!isAriaHidden(el) && isVisible(el)) {
      visibleH1Count += 1;
    }
  }

  const getLabelTextOutsideControl = (labelEl, controlEl) => {
    let text = "";
    const collect = (node) => {
      if (!node || node === controlEl) {
        return;
      }
      if (node.nodeType === 3) {
        text += node.textContent || "";
        return;
      }
      if (node.nodeType === 1) {
        const nodeTag = node.tagName.toLowerCase();
        if (nodeTag === "select" || nodeTag === "textarea" || nodeTag === "input") {
          return;
        }
        for (const child of node.childNodes) {
          collect(child);
        }
      }
    };
    collect(labelEl);
    return text.trim();
  };

  const hasAssociatedLabel = (el) => {
    const enclosing = el.closest("label");
    if (enclosing && getLabelTextOutsideControl(enclosing, el).length > 0) {
      return true;
    }
    const id = el.getAttribute("id");
    if (id && id.trim().length > 0) {
      for (const lbl of document.querySelectorAll("label[for]")) {
        if (lbl.getAttribute("for") === id && (lbl.textContent || "").trim().length > 0) {
          return true;
        }
      }
    }
    return false;
  };

  const hasAccessibleName = (el) => {
    if ((el.getAttribute("aria-label") || "").trim().length > 0) {
      return true;
    }
    const labelledBy = (el.getAttribute("aria-labelledby") || "").trim();
    if (labelledBy.length > 0) {
      for (const refId of labelledBy.split(/\\s+/)) {
        const refEl = document.getElementById(refId);
        if (
          refEl &&
          ((refEl.textContent || "").trim().length > 0 ||
            (refEl.getAttribute("aria-label") || "").trim().length > 0)
        ) {
          return true;
        }
      }
    }
    if ((el.getAttribute("title") || "").trim().length > 0) {
      return true;
    }

    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const inputType = (el.getAttribute("type") || "text").toLowerCase();
      if (inputType === "image" && (el.getAttribute("alt") || "").trim().length > 0) {
        return true;
      }
      if (
        (inputType === "submit" || inputType === "button" || inputType === "reset") &&
        (el.getAttribute("value") || "").trim().length > 0
      ) {
        return true;
      }
      return hasAssociatedLabel(el);
    }
    if (tag === "select" || tag === "textarea") {
      return hasAssociatedLabel(el);
    }

    if ((el.textContent || "").trim().length > 0) {
      return true;
    }
    for (const img of el.querySelectorAll("img[alt]")) {
      if (img.getAttribute("aria-hidden") !== "true" && (img.getAttribute("alt") || "").trim().length > 0) {
        return true;
      }
    }
    for (const svgTitle of el.querySelectorAll("svg title")) {
      if ((svgTitle.textContent || "").trim().length > 0) {
        return true;
      }
    }
    for (const namedDesc of el.querySelectorAll("[aria-label]")) {
      if (
        namedDesc.getAttribute("aria-hidden") !== "true" &&
        (namedDesc.getAttribute("aria-label") || "").trim().length > 0
      ) {
        return true;
      }
    }
    return false;
  };

  const a11yControlSelector = [
    "button",
    "a[href]",
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"])',
    "select",
    "textarea",
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="textbox"]',
    '[role="combobox"]'
  ].join(",");

  const unlabeledControls = [];
  for (const el of document.querySelectorAll(a11yControlSelector)) {
    if (el.hasAttribute("disabled") || isAriaHidden(el) || !isVisible(el)) {
      continue;
    }
    if (!hasAccessibleName(el)) {
      const role = (el.getAttribute("role") || "").trim();
      unlabeledControls.push({
        selector: describeSelector(el),
        tag: el.tagName.toLowerCase(),
        ...(role.length > 0 ? { role } : {})
      });
    }
  }

  return {
    scrollWidth: document.documentElement ? document.documentElement.scrollWidth : window.innerWidth,
    innerWidth: window.innerWidth,
    cls: typeof window.__redChalkCls === "number" ? window.__redChalkCls : 0,
    touchTargets,
    mediaElements,
    ...(manifestHref !== undefined ? { manifestHref } : {}),
    serviceWorkerScriptUrls,
    cacheEntries,
    a11y: {
      ...(htmlLang !== undefined ? { htmlLang } : {}),
      mainLandmarkCount,
      visibleH1Count,
      unlabeledControls
    }
  };
})()
`;
}

export interface CollectUxSnapshotOptions {
  readonly cwd: string;
  readonly config: ResolvedRedChalkConfig;
  readonly playwrightLoader?: PlaywrightLoader;
  readonly axeSourceLoader?: AxeSourceLoader;
}

export async function collectUxSnapshot(
  options: CollectUxSnapshotOptions,
): Promise<UxRunSnapshot> {
  const { cwd, config, playwrightLoader, axeSourceLoader } = options;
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
  const axeSource = loadAxeCoreSource(cwd, axeSourceLoader);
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
  let errorProbe: UxErrorProbe | undefined;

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

            let a11y: UxA11ySnapshot | undefined;
            if (domSnapshot.a11y !== undefined) {
              let axeAvailable = false;
              let axeViolations: readonly UxAxeViolation[] = [];
              if (axeSource !== undefined) {
                try {
                  // Inject via page.evaluate (CDP Runtime.evaluate) instead of addScriptTag
                  // so strict CSP headers enforced by UX-005 do not block inline <script> tags
                  // or emit false-positive UX-001 console.error violations.
                  await page.evaluate(axeSource);
                  const rawAxe = await page.evaluate<RawAxeRunResult>(AXE_RUN_SCRIPT);
                  if (
                    rawAxe !== null &&
                    typeof rawAxe === "object" &&
                    rawAxe.available === true
                  ) {
                    axeAvailable = true;
                    axeViolations = normalizeAxeViolations(rawAxe.violations);
                  }
                } catch {
                  axeAvailable = false;
                  axeViolations = [];
                }
              }

              const trimmedLang = domSnapshot.a11y.htmlLang?.trim();
              a11y = {
                ...(trimmedLang !== undefined && trimmedLang.length > 0
                  ? { htmlLang: trimmedLang }
                  : {}),
                mainLandmarkCount: domSnapshot.a11y.mainLandmarkCount,
                visibleH1Count: domSnapshot.a11y.visibleH1Count,
                unlabeledControls: domSnapshot.a11y.unlabeledControls,
                axeAvailable,
                axeViolations,
              };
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
              ...(a11y !== undefined ? { a11y } : {}),
            });
          } finally {
            await page.close();
          }
        }
      } finally {
        await browserContext.close();
      }
    }

    // Fetch discovered manifest/SW URLs and the 404 error probe once per run outside snapshot.pages.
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

      if (fetchContext.request !== undefined) {
        const probeUrl = new URL(DEFAULT_ERROR_PROBE_PATH, baseUrl).href;
        try {
          const probeRes = await fetchContext.request.get(probeUrl, { timeout });
          errorProbe = {
            url: probeUrl,
            status: probeRes.status(),
            headers: normalizeHeaders(probeRes.headers()),
          };
        } catch {
          // Omit errorProbe cleanly if the probe request fails.
        }
      }
    } finally {
      await fetchContext.close();
    }
  } finally {
    await browser.close();
  }

  return {
    baseUrl,
    pages,
    pwaResources,
    ...(errorProbe !== undefined ? { errorProbe } : {}),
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
