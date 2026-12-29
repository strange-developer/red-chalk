import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type UxFetchedResource,
  type UxRunSnapshot,
  type Violation,
} from "../../core/types.ts";
import {
  DEFAULT_API_PATH_PREFIX,
  resolveUxSnapshot,
} from "../../core/ux-session.ts";
import {
  getHeaderValue,
  matchesApiPathPrefix,
  parseCacheControl,
  parseCspPolicies,
  type CspPolicy,
} from "./ux-security-headers.ts";

const PWA_003_CODE = "PWA-003";
const PWA_003_DOCS_URL = formatRuleDocsUrl(PWA_003_CODE);

export const PWA_003_REMEDIATION =
  "Serve the live Service Worker and Web App Manifest with `Cache-Control` including `no-cache`, `no-store`, or `max-age=0`; ensure CSP `worker-src` and `manifest-src` permit same-origin PWA resources without wildcards; and never persist `apiPathPrefix` URLs inside `window.caches`.";

function hasFreshRevalidationCacheControl(
  cacheControlRaw: string | undefined,
): boolean {
  const directives = parseCacheControl(cacheControlRaw);
  if (directives.has("no-cache") || directives.has("no-store")) {
    return true;
  }
  const maxAge = directives.get("max-age");
  if (maxAge !== undefined && maxAge !== null && /^\d+$/.test(maxAge)) {
    return Number(maxAge) === 0;
  }
  return false;
}

function getOriginSafe(url: string): string | undefined {
  try {
    return new URL(url).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function checkCspDirectiveForPwa(
  effectiveTokens: readonly string[] | undefined,
  directiveLabel: string,
  expectedOrigin: string | undefined,
): string | null {
  if (effectiveTokens === undefined) {
    // No restricting directive in this policy (falls back to open).
    return null;
  }
  const normalized = effectiveTokens.map((t) => t.toLowerCase());
  if (normalized.length === 0 || (normalized.length === 1 && normalized[0] === "'none'")) {
    return `blocks PWA resources via \`${directiveLabel} 'none'\``;
  }
  if (normalized.includes("*") || normalized.includes("data:")) {
    return `uses overly permissive source (\`*\` or \`data:\`) in effective \`${directiveLabel}\``;
  }
  if (normalized.includes("'unsafe-eval'")) {
    return `allows \`'unsafe-eval'\` in effective \`${directiveLabel}\``;
  }

  const allowsSameOrigin =
    normalized.includes("'self'") ||
    (expectedOrigin !== undefined &&
      normalized.some((token) => {
        const tokenOrigin = getOriginSafe(token);
        return tokenOrigin !== undefined && tokenOrigin === expectedOrigin;
      }));

  if (!allowsSameOrigin) {
    return `does not permit \`'self'\` or the app origin in effective \`${directiveLabel}\``;
  }

  return null;
}

function resolveEffectiveWorkerSrc(policy: CspPolicy): readonly string[] | undefined {
  return (
    policy.get("worker-src") ??
    policy.get("child-src") ??
    policy.get("script-src") ??
    policy.get("default-src")
  );
}

function resolveEffectiveManifestSrc(policy: CspPolicy): readonly string[] | undefined {
  return policy.get("manifest-src") ?? policy.get("default-src");
}

function collectLivePwaResources(
  snapshot: UxRunSnapshot,
): readonly UxFetchedResource[] {
  const resources: UxFetchedResource[] = [...snapshot.pwaResources];
  const seen = new Set(resources.map((r) => `${r.kind}::${r.url}`));

  const addObservedResponse = (
    kind: "manifest" | "service-worker",
    url: string,
  ): void => {
    const key = `${kind}::${url}`;
    if (seen.has(key)) {
      return;
    }
    for (const page of snapshot.pages) {
      const matched = page.responses.find((r) => r.url === url);
      if (matched !== undefined) {
        seen.add(key);
        resources.push({
          kind,
          url,
          status: matched.status,
          headers: matched.headers,
        });
        return;
      }
    }
  };

  for (const page of snapshot.pages) {
    if (page.manifestHref !== undefined) {
      addObservedResponse("manifest", page.manifestHref);
    }
    for (const swUrl of page.serviceWorkerScriptUrls) {
      addObservedResponse("service-worker", swUrl);
    }
  }

  return resources;
}

export const pwaLiveHeadersAndCacheRule: Rule = {
  code: PWA_003_CODE,
  tier: "ux",
  defaultSeverity: "error",
  title: "Enforce live PWA cache headers, CSP compatibility, and Cache Storage hygiene",
  description:
    "Auto-enabled when a live Service Worker, Web App Manifest, or Cache Storage bucket is detected (or when `pwa.enabled: true`). Verifies SW & manifest `Cache-Control` includes `no-cache`, `no-store`, or `max-age=0`; checks CSP `worker-src`/`manifest-src` safety when CSP is present; and ensures `window.caches` contains zero `apiPathPrefix` URLs.",
  remediation: PWA_003_REMEDIATION,
  configKeys: [
    "tiers.ux",
    "rules.PWA-003",
    "ux.baseUrl",
    "ux.routes",
    "ux.viewports",
    "ux.apiPathPrefix",
    "pwa.enabled",
    "pwa.apiPathPrefix",
  ],
  examples: {
    lang: "http",
    bad: [
      "# Immutable caching on sw.js prevents clients from receiving updates:",
      "Cache-Control: public, max-age=31536000, immutable",
      "# CSP blocks service workers:",
      "Content-Security-Policy: default-src 'self'; worker-src 'none'",
    ].join("\n"),
    good: [
      "# Revalidate SW and manifest on every check:",
      "Cache-Control: no-cache, must-revalidate",
      "# CSP permits same-origin workers and manifest:",
      "Content-Security-Policy: default-src 'self'; worker-src 'self'; manifest-src 'self'",
    ].join("\n"),
  },
  docsUrl: PWA_003_DOCS_URL,
  async run(context: RuleContext): Promise<readonly Violation[]> {
    if (context.config.pwa?.enabled === false) {
      return [];
    }

    const snapshot = await resolveUxSnapshot(context);
    const liveResources = collectLivePwaResources(snapshot);

    const hasLiveManifest =
      liveResources.some((r) => r.kind === "manifest") ||
      snapshot.pages.some((p) => p.manifestHref !== undefined);
    const hasLiveServiceWorker =
      liveResources.some((r) => r.kind === "service-worker") ||
      snapshot.pages.some((p) => p.serviceWorkerScriptUrls.length > 0);
    const hasLiveCaches = snapshot.pages.some((p) => p.cacheEntries.length > 0);

    const isPwaDetected =
      hasLiveManifest || hasLiveServiceWorker || hasLiveCaches;
    const isExplicitlyEnabled = context.config.pwa?.enabled === true;

    if (!isPwaDetected && !isExplicitlyEnabled) {
      return [];
    }

    const apiPathPrefix =
      context.config.pwa?.apiPathPrefix ??
      context.config.ux.apiPathPrefix ??
      DEFAULT_API_PATH_PREFIX;

    const violations: Violation[] = [];

    // 1. Live Service Worker & Manifest Cache-Control headers
    const seenResourceKeys = new Set<string>();
    for (const resource of liveResources) {
      const resourceKey = `${resource.kind}::${resource.url}`;
      if (seenResourceKeys.has(resourceKey)) {
        continue;
      }
      seenResourceKeys.add(resourceKey);

      const label =
        resource.kind === "service-worker"
          ? "Service Worker"
          : "Web App Manifest";

      if (resource.status <= 0 || resource.status >= 400) {
        violations.push({
          code: PWA_003_CODE,
          severity: context.severity,
          file: resource.url,
          message: `Live ${label} (${resource.url}) failed with HTTP ${resource.status}.`,
          fix: `Ensure ${resource.url} is served with HTTP 200 and \`Cache-Control: no-cache\` (or \`no-store\` / \`max-age=0\`).`,
          docsUrl: PWA_003_DOCS_URL,
        });
        continue;
      }

      const cacheControlRaw = getHeaderValue(resource.headers, "cache-control");
      if (!hasFreshRevalidationCacheControl(cacheControlRaw)) {
        violations.push({
          code: PWA_003_CODE,
          severity: context.severity,
          file: resource.url,
          message: `Live ${label} (${resource.url}) has unsafe \`Cache-Control\` (${cacheControlRaw ?? "missing"}): must include \`no-cache\`, \`no-store\`, or \`max-age=0\`.`,
          fix: `Set \`Cache-Control: no-cache, must-revalidate\` (or \`no-store\` / \`max-age=0\`) on ${resource.url} so browsers revalidate PWA updates promptly.`,
          docsUrl: PWA_003_DOCS_URL,
        });
      }
    }

    // 2. CSP worker-src & manifest-src compatibility when CSP is present
    const checkWorkerCsp = hasLiveServiceWorker || isExplicitlyEnabled;
    const checkManifestCsp = hasLiveManifest || isExplicitlyEnabled;
    const seenDocUrls = new Set<string>();

    for (const page of snapshot.pages) {
      if (seenDocUrls.has(page.url)) {
        continue;
      }
      seenDocUrls.add(page.url);

      const cspRaw = getHeaderValue(
        page.documentHeaders,
        "content-security-policy",
      );
      if (cspRaw === undefined || cspRaw.trim().length === 0) {
        continue;
      }
      const policies = parseCspPolicies(cspRaw);
      if (policies.length === 0) {
        continue;
      }

      const pageOrigin = getOriginSafe(page.url);

      if (checkWorkerCsp) {
        for (const policy of policies) {
          const workerIssue = checkCspDirectiveForPwa(
            resolveEffectiveWorkerSrc(policy),
            "worker-src",
            pageOrigin,
          );
          if (workerIssue !== null) {
            violations.push({
              code: PWA_003_CODE,
              severity: context.severity,
              file: page.url,
              message: `Content-Security-Policy on ${page.route} ${workerIssue}.`,
              fix: "Set `worker-src 'self'` in your `Content-Security-Policy` header so same-origin Service Workers can register safely.",
              docsUrl: PWA_003_DOCS_URL,
            });
            break;
          }
        }
      }

      if (checkManifestCsp) {
        const manifestOrigin =
          page.manifestHref !== undefined
            ? (getOriginSafe(page.manifestHref) ?? pageOrigin)
            : pageOrigin;
        for (const policy of policies) {
          const manifestIssue = checkCspDirectiveForPwa(
            resolveEffectiveManifestSrc(policy),
            "manifest-src",
            manifestOrigin,
          );
          if (manifestIssue !== null) {
            violations.push({
              code: PWA_003_CODE,
              severity: context.severity,
              file: page.url,
              message: `Content-Security-Policy on ${page.route} ${manifestIssue}.`,
              fix: "Set `manifest-src 'self'` in your `Content-Security-Policy` header so the Web App Manifest can load safely.",
              docsUrl: PWA_003_DOCS_URL,
            });
            break;
          }
        }
      }
    }

    // 3. Cache Storage (window.caches) must contain zero apiPathPrefix URLs
    const seenCachedApi = new Set<string>();
    for (const page of snapshot.pages) {
      for (const entry of page.cacheEntries) {
        for (const cachedUrl of entry.urls) {
          if (!matchesApiPathPrefix(cachedUrl, apiPathPrefix)) {
            continue;
          }
          const dedupeKey = `${entry.cacheName}::${cachedUrl}`;
          if (seenCachedApi.has(dedupeKey)) {
            continue;
          }
          seenCachedApi.add(dedupeKey);

          violations.push({
            code: PWA_003_CODE,
            severity: context.severity,
            file: `${page.url} (cache: ${entry.cacheName})`,
            message: `Cache Storage bucket "${entry.cacheName}" contains API URL ${cachedUrl} matching "${apiPathPrefix}".`,
            fix: `Exclude "${apiPathPrefix}" requests from Service Worker Cache Storage and purge stale caches on activate/logout.`,
            docsUrl: PWA_003_DOCS_URL,
          });
        }
      }
    }

    return violations;
  },
};
