import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";
import {
  DEFAULT_API_PATH_PREFIX,
  resolveUxSnapshot,
} from "../../core/ux-session.ts";

const UX_005_CODE = "UX-005";
const UX_005_DOCS_URL = formatRuleDocsUrl(UX_005_CODE);

export const UX_005_REMEDIATION =
  "Send `X-Content-Type-Options: nosniff`, clickjacking protection (`X-Frame-Options` or CSP `frame-ancestors`), a safe `Referrer-Policy`, HSTS on HTTPS origins, a strict CSP (`default-src`, `object-src 'none'`, no `'unsafe-inline'`/`'unsafe-eval'` on effective `script-src`, fresh per-request CSP nonces with no `x-nonce` response header leak), matching core security headers on 404 error responses, and `Cache-Control: no-store` (without `public`) on API responses.";

const CSP_NONCE_TOKEN_PATTERN = /^'nonce-([^']+)'$/i;

const SAFE_REFERRER_POLICIES = new Set([
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
]);

export type CspPolicy = ReadonlyMap<string, readonly string[]>;

export function getHeaderValue(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  const direct = headers[lower];
  if (direct !== undefined) {
    return direct;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

export function parseCspPolicies(headerValue: string): readonly CspPolicy[] {
  const policies: CspPolicy[] = [];
  for (const rawPolicy of headerValue.split(",")) {
    const directives = new Map<string, readonly string[]>();
    for (const rawDirective of rawPolicy.split(";")) {
      const trimmed = rawDirective.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const parts = trimmed.split(/\s+/);
      const directiveName = parts[0]?.toLowerCase();
      if (directiveName === undefined || directiveName.length === 0) {
        continue;
      }
      // Per CSP3 §2.2.1, duplicate directives in the same policy are ignored.
      if (!directives.has(directiveName)) {
        directives.set(directiveName, parts.slice(1));
      }
    }
    if (directives.size > 0) {
      policies.push(directives);
    }
  }
  return policies;
}

export function parseCacheControl(
  headerValue: string | undefined,
): ReadonlyMap<string, string | null> {
  const directives = new Map<string, string | null>();
  if (headerValue === undefined) {
    return directives;
  }
  for (const rawPart of headerValue.split(",")) {
    const trimmed = rawPart.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) {
      directives.set(trimmed.toLowerCase(), null);
    } else {
      const name = trimmed.slice(0, eqIdx).trim().toLowerCase();
      let value = trimmed.slice(eqIdx + 1).trim();
      if (
        value.length >= 2 &&
        value.startsWith('"') &&
        value.endsWith('"')
      ) {
        value = value.slice(1, -1);
      }
      if (name.length > 0) {
        directives.set(name, value);
      }
    }
  }
  return directives;
}

export function matchesApiPathPrefix(
  url: string,
  apiPathPrefix: string,
): boolean {
  const normalizedPrefix = apiPathPrefix.startsWith("/")
    ? apiPathPrefix
    : `/${apiPathPrefix}`;
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }

  if (normalizedPrefix.endsWith("/")) {
    const withoutTrailingSlash = normalizedPrefix.slice(0, -1);
    return (
      pathname.startsWith(normalizedPrefix) ||
      (withoutTrailingSlash.length > 0 && pathname === withoutTrailingSlash)
    );
  }
  return (
    pathname === normalizedPrefix ||
    pathname.startsWith(`${normalizedPrefix}/`)
  );
}

function isValidXFrameOptions(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  return normalized === "deny" || normalized === "sameorigin";
}

function hasValidFrameAncestors(policies: readonly CspPolicy[]): boolean {
  return policies.some((policy) => {
    const tokens = policy.get("frame-ancestors");
    if (tokens === undefined || tokens.length === 0) {
      return false;
    }
    return !tokens.some((token) => token.trim() === "*");
  });
}

function isSafeReferrerPolicy(value: string | undefined): boolean {
  if (value === undefined || value.trim().length === 0) {
    return false;
  }
  // Per Referrer Policy spec, browsers pick the last recognized token in a comma-separated list.
  const tokens = value
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return false;
  }
  const effective = tokens[tokens.length - 1];
  return effective !== undefined && SAFE_REFERRER_POLICIES.has(effective);
}

function isValidHsts(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const match = /(?:^|;)\s*max-age\s*=\s*"?(\d+)"?/i.exec(value);
  if (match === null) {
    return false;
  }
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0;
}

function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeCspTokens(tokens: readonly string[]): readonly string[] {
  return tokens.map((token) => token.toLowerCase());
}

export function extractScriptCspNonces(
  policies: readonly CspPolicy[],
): readonly string[] {
  const nonces = new Set<string>();
  for (const policy of policies) {
    const tokenLists: Array<readonly string[]> = [];
    const explicitScriptSrc = policy.get("script-src");
    if (explicitScriptSrc !== undefined) {
      tokenLists.push(explicitScriptSrc);
    } else {
      const fallbackDefaultSrc = policy.get("default-src");
      if (fallbackDefaultSrc !== undefined) {
        tokenLists.push(fallbackDefaultSrc);
      }
    }
    const scriptSrcElem = policy.get("script-src-elem");
    if (scriptSrcElem !== undefined) {
      tokenLists.push(scriptSrcElem);
    }

    for (const tokens of tokenLists) {
      for (const token of tokens) {
        const match = CSP_NONCE_TOKEN_PATTERN.exec(token.trim());
        const nonce = match?.[1];
        if (nonce !== undefined && nonce.length > 0) {
          nonces.add(nonce);
        }
      }
    }
  }
  return [...nonces];
}

export const uxSecurityHeadersRule: Rule = {
  code: UX_005_CODE,
  tier: "ux",
  defaultSeverity: "error",
  title: "Enforce live HTTP security headers and API cache-control",
  description:
    "Verifies live document security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options` or CSP `frame-ancestors`, `Referrer-Policy`, HSTS on HTTPS or `security.requireHsts`, strict CSP with effective `script-src` checks, per-request CSP nonce rotation across dual-viewport navigations, and absence of leaked `x-nonce` response headers), checks that 404 error probe responses preserve core security headers, and ensures observed `ux.apiPathPrefix` `< 400` responses set `Cache-Control: no-store` without `public` (RFC 9111).",
  remediation: UX_005_REMEDIATION,
  configKeys: [
    "tiers.ux",
    "rules.UX-005",
    "ux.baseUrl",
    "ux.routes",
    "ux.viewports",
    "ux.apiPathPrefix",
    "security.requireCsp",
    "security.allowUnsafeInlineScript",
    "security.requireHsts",
  ],
  examples: {
    lang: "http",
    bad: [
      "HTTP/1.1 200 OK",
      "Content-Security-Policy: default-src 'self' 'unsafe-inline' 'unsafe-eval'; script-src 'nonce-static-123'",
      "x-nonce: static-123",
      "# Missing X-Content-Type-Options, Referrer-Policy, 404 error headers, and API Cache-Control: no-store",
    ].join("\n"),
    good: [
      "HTTP/1.1 200 OK",
      "X-Content-Type-Options: nosniff",
      "Referrer-Policy: strict-origin-when-cross-origin",
      "Strict-Transport-Security: max-age=31536000; includeSubDomains",
      "Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-<fresh-per-request>'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'",
      "# Same core security headers on 404 error responses, no x-nonce response header, and on /api/* responses:",
      "Cache-Control: no-store",
    ].join("\n"),
  },
  docsUrl: UX_005_DOCS_URL,
  async run(context: RuleContext): Promise<readonly Violation[]> {
    const snapshot = await resolveUxSnapshot(context);
    const requireCsp = context.config.security?.requireCsp ?? true;
    const allowUnsafeInlineScript =
      context.config.security?.allowUnsafeInlineScript ?? false;
    const requireHsts = context.config.security?.requireHsts ?? false;
    const apiPathPrefix =
      context.config.ux.apiPathPrefix ?? DEFAULT_API_PATH_PREFIX;

    const violations: Violation[] = [];
    const seenDocUrls = new Set<string>();
    const seenXNonceUrls = new Set<string>();
    const seenApiResponses = new Set<string>();
    const routeNavNonces = new Map<
      string,
      { readonly route: string; readonly url: string; readonly navNonces: Array<readonly string[]> }
    >();

    for (const page of snapshot.pages) {
      const headers = page.documentHeaders;
      const cspRaw = getHeaderValue(headers, "content-security-policy");
      const cspPolicies =
        cspRaw !== undefined && cspRaw.trim().length > 0
          ? parseCspPolicies(cspRaw)
          : [];

      // Collect per-navigation CSP script nonces for Check 8 (nonce rotation across viewports).
      const routeKey = page.url.length > 0 ? page.url : page.route;
      const existingNavGroup = routeNavNonces.get(routeKey);
      const pageNonces = extractScriptCspNonces(cspPolicies);
      if (existingNavGroup !== undefined) {
        existingNavGroup.navNonces.push(pageNonces);
      } else {
        routeNavNonces.set(routeKey, {
          route: page.route,
          url: page.url,
          navNonces: [pageNonces],
        });
      }

      // Check 8a: x-nonce response header leak on any document navigation
      if (
        !seenXNonceUrls.has(page.url) &&
        getHeaderValue(headers, "x-nonce") !== undefined
      ) {
        seenXNonceUrls.add(page.url);
        violations.push({
          code: UX_005_CODE,
          severity: context.severity,
          file: page.url,
          message: `Document response for ${page.route} exposes an \`x-nonce\` response header, leaking the CSP script nonce to clients and proxies.`,
          fix: "Remove the `x-nonce` HTTP response header; pass per-request nonces internally (e.g. via request headers or SSR context) instead of emitting them on HTTP responses.",
          docsUrl: UX_005_DOCS_URL,
        });
      }

      if (!seenDocUrls.has(page.url)) {
        seenDocUrls.add(page.url);

        // 1. X-Content-Type-Options: nosniff
        const contentTypeOptions = getHeaderValue(
          headers,
          "x-content-type-options",
        );
        if (contentTypeOptions?.trim().toLowerCase() !== "nosniff") {
          violations.push({
            code: UX_005_CODE,
            severity: context.severity,
            file: page.url,
            message: `Document response for ${page.route} is missing \`X-Content-Type-Options: nosniff\` (received: ${contentTypeOptions ?? "missing"}).`,
            fix: "Set response header `X-Content-Type-Options: nosniff` on all document responses.",
            docsUrl: UX_005_DOCS_URL,
          });
        }

        // 2. Clickjacking protection: X-Frame-Options OR CSP frame-ancestors
        const xfo = getHeaderValue(headers, "x-frame-options");
        if (!isValidXFrameOptions(xfo) && !hasValidFrameAncestors(cspPolicies)) {
          violations.push({
            code: UX_005_CODE,
            severity: context.severity,
            file: page.url,
            message: `Document response for ${page.route} lacks clickjacking protection (\`X-Frame-Options: DENY|SAMEORIGIN\` or CSP \`frame-ancestors\`).`,
            fix: "Add `Content-Security-Policy: frame-ancestors 'none'` (or `'self'`) and/or `X-Frame-Options: DENY`.",
            docsUrl: UX_005_DOCS_URL,
          });
        }

        // 3. Referrer-Policy
        const referrerPolicy = getHeaderValue(headers, "referrer-policy");
        if (!isSafeReferrerPolicy(referrerPolicy)) {
          violations.push({
            code: UX_005_CODE,
            severity: context.severity,
            file: page.url,
            message: `Document response for ${page.route} has a missing or unsafe \`Referrer-Policy\` header (received: ${referrerPolicy ?? "missing"}).`,
            fix: "Set `Referrer-Policy: strict-origin-when-cross-origin` (or `no-referrer`) on document responses.",
            docsUrl: UX_005_DOCS_URL,
          });
        }

        // 4. HSTS on https:// or when security.requireHsts is enabled
        if (isHttpsUrl(page.url) || requireHsts) {
          const hsts = getHeaderValue(headers, "strict-transport-security");
          if (!isValidHsts(hsts)) {
            violations.push({
              code: UX_005_CODE,
              severity: context.severity,
              file: page.url,
              message: `Document response for ${page.route} is missing a valid \`Strict-Transport-Security\` header with positive \`max-age\` (received: ${hsts ?? "missing"}).`,
              fix: "Set `Strict-Transport-Security: max-age=31536000; includeSubDomains` on HTTPS responses.",
              docsUrl: UX_005_DOCS_URL,
            });
          }
        }

        // 5. Strict Content-Security-Policy
        if (cspPolicies.length === 0) {
          if (requireCsp) {
            violations.push({
              code: UX_005_CODE,
              severity: context.severity,
              file: page.url,
              message: `Document response for ${page.route} is missing a \`Content-Security-Policy\` header.`,
              fix: "Send a strict `Content-Security-Policy` with `default-src 'self'`, `object-src 'none'`, `frame-ancestors 'none'`, and no `'unsafe-inline'`/`'unsafe-eval'` scripts.",
              docsUrl: UX_005_DOCS_URL,
            });
          }
        } else {
          const hasDefaultSrc = cspPolicies.some((policy) => {
            const tokens = policy.get("default-src");
            return tokens !== undefined && tokens.length > 0;
          });
          if (!hasDefaultSrc) {
            violations.push({
              code: UX_005_CODE,
              severity: context.severity,
              file: page.url,
              message: `Content-Security-Policy on ${page.route} is missing a \`default-src\` directive.`,
              fix: "Add `default-src 'self'` (or `'none'`) to your `Content-Security-Policy` header.",
              docsUrl: UX_005_DOCS_URL,
            });
          }

          const blocksObjects = cspPolicies.some((policy) => {
            const effectiveObj =
              policy.get("object-src") ?? policy.get("default-src");
            if (effectiveObj === undefined) {
              return false;
            }
            const normalized = normalizeCspTokens(effectiveObj);
            return normalized.length === 1 && normalized[0] === "'none'";
          });
          if (!blocksObjects) {
            violations.push({
              code: UX_005_CODE,
              severity: context.severity,
              file: page.url,
              message: `Content-Security-Policy on ${page.route} must restrict plugins with \`object-src 'none'\`.`,
              fix: "Add `object-src 'none'` to your `Content-Security-Policy` header.",
              docsUrl: UX_005_DOCS_URL,
            });
          }

          // Check 'unsafe-inline' and 'unsafe-eval' strictly on effective script-src
          // (script-src, falling back to default-src ONLY when script-src is absent)
          // and explicit script-src-elem. Never inspect style-src.
          let flaggedUnsafeInline = false;
          let flaggedUnsafeEval = false;

          for (const policy of cspPolicies) {
            const scriptDirectives: Array<{
              readonly name: string;
              readonly tokens: readonly string[];
            }> = [];

            const explicitScriptSrc = policy.get("script-src");
            if (explicitScriptSrc !== undefined) {
              scriptDirectives.push({
                name: "script-src",
                tokens: normalizeCspTokens(explicitScriptSrc),
              });
            } else {
              const fallbackDefaultSrc = policy.get("default-src");
              if (fallbackDefaultSrc !== undefined) {
                scriptDirectives.push({
                  name: "default-src",
                  tokens: normalizeCspTokens(fallbackDefaultSrc),
                });
              }
            }

            const scriptSrcElem = policy.get("script-src-elem");
            if (scriptSrcElem !== undefined) {
              scriptDirectives.push({
                name: "script-src-elem",
                tokens: normalizeCspTokens(scriptSrcElem),
              });
            }

            for (const directive of scriptDirectives) {
              if (
                !allowUnsafeInlineScript &&
                !flaggedUnsafeInline &&
                directive.tokens.includes("'unsafe-inline'")
              ) {
                flaggedUnsafeInline = true;
                violations.push({
                  code: UX_005_CODE,
                  severity: context.severity,
                  file: page.url,
                  message: `Content-Security-Policy on ${page.route} allows \`'unsafe-inline'\` scripts via \`${directive.name}\`.`,
                  fix: "Remove `'unsafe-inline'` from effective `script-src` and use nonces/hashes or external scripts (or opt out explicitly via `security.allowUnsafeInlineScript: true`).",
                  docsUrl: UX_005_DOCS_URL,
                });
              }

              if (
                !flaggedUnsafeEval &&
                directive.tokens.includes("'unsafe-eval'")
              ) {
                flaggedUnsafeEval = true;
                violations.push({
                  code: UX_005_CODE,
                  severity: context.severity,
                  file: page.url,
                  message: `Content-Security-Policy on ${page.route} allows \`'unsafe-eval'\` scripts via \`${directive.name}\`.`,
                  fix: "Remove `'unsafe-eval'` from effective `script-src` and eliminate `eval()` / `new Function()` usage.",
                  docsUrl: UX_005_DOCS_URL,
                });
              }
            }
          }
        }
      }

      // 6. Observed API (< 400) responses must send Cache-Control: no-store without public (RFC 9111 §5.2.2.5)
      for (const response of page.responses) {
        if (response.status <= 0 || response.status >= 400) {
          continue;
        }
        if (!matchesApiPathPrefix(response.url, apiPathPrefix)) {
          continue;
        }

        const cacheControlRaw = getHeaderValue(
          response.headers,
          "cache-control",
        );
        const dedupeKey = `${response.url}::${response.status}::${cacheControlRaw ?? ""}`;
        if (seenApiResponses.has(dedupeKey)) {
          continue;
        }
        seenApiResponses.add(dedupeKey);

        const directives = parseCacheControl(cacheControlRaw);
        const hasNoStore = directives.has("no-store");
        const hasPublic = directives.has("public");

        if (!hasNoStore || hasPublic) {
          const reason = hasPublic
            ? "contains `public`"
            : "is missing `no-store`";
          violations.push({
            code: UX_005_CODE,
            severity: context.severity,
            file: response.url,
            message: `API response ${response.url} (HTTP ${response.status}) has unsafe \`Cache-Control\` (${cacheControlRaw ?? "missing"}): ${reason}.`,
            fix: "Set `Cache-Control: no-store` (without `public`) on API responses so sensitive payloads are never stored in shared or private caches.",
            docsUrl: UX_005_DOCS_URL,
          });
        }
      }
    }

    // 7. 404 errorProbe core security headers & x-nonce leak check
    if (snapshot.errorProbe !== undefined) {
      const probe = snapshot.errorProbe;
      const probeHeaders = probe.headers;
      const probeLabel = `Error response (HTTP ${probe.status}) for ${probe.url}`;

      const probeContentTypeOptions = getHeaderValue(
        probeHeaders,
        "x-content-type-options",
      );
      if (probeContentTypeOptions?.trim().toLowerCase() !== "nosniff") {
        violations.push({
          code: UX_005_CODE,
          severity: context.severity,
          file: probe.url,
          message: `${probeLabel} is missing \`X-Content-Type-Options: nosniff\` (received: ${probeContentTypeOptions ?? "missing"}).`,
          fix: "Apply core security headers including `X-Content-Type-Options: nosniff` to 404/error responses as well as normal routes.",
          docsUrl: UX_005_DOCS_URL,
        });
      }

      const probeCspRaw = getHeaderValue(
        probeHeaders,
        "content-security-policy",
      );
      const probeCspPolicies =
        probeCspRaw !== undefined && probeCspRaw.trim().length > 0
          ? parseCspPolicies(probeCspRaw)
          : [];

      const probeXfo = getHeaderValue(probeHeaders, "x-frame-options");
      if (
        !isValidXFrameOptions(probeXfo) &&
        !hasValidFrameAncestors(probeCspPolicies)
      ) {
        violations.push({
          code: UX_005_CODE,
          severity: context.severity,
          file: probe.url,
          message: `${probeLabel} lacks clickjacking protection (\`X-Frame-Options: DENY|SAMEORIGIN\` or CSP \`frame-ancestors\`).`,
          fix: "Send `Content-Security-Policy: frame-ancestors 'none'` and/or `X-Frame-Options: DENY` on 404/error responses.",
          docsUrl: UX_005_DOCS_URL,
        });
      }

      const probeReferrerPolicy = getHeaderValue(
        probeHeaders,
        "referrer-policy",
      );
      if (!isSafeReferrerPolicy(probeReferrerPolicy)) {
        violations.push({
          code: UX_005_CODE,
          severity: context.severity,
          file: probe.url,
          message: `${probeLabel} has a missing or unsafe \`Referrer-Policy\` header (received: ${probeReferrerPolicy ?? "missing"}).`,
          fix: "Send a safe `Referrer-Policy` (such as `strict-origin-when-cross-origin`) on 404/error responses.",
          docsUrl: UX_005_DOCS_URL,
        });
      }

      if (isHttpsUrl(probe.url) || requireHsts) {
        const probeHsts = getHeaderValue(
          probeHeaders,
          "strict-transport-security",
        );
        if (!isValidHsts(probeHsts)) {
          violations.push({
            code: UX_005_CODE,
            severity: context.severity,
            file: probe.url,
            message: `${probeLabel} is missing a valid \`Strict-Transport-Security\` header with positive \`max-age\` (received: ${probeHsts ?? "missing"}).`,
            fix: "Send `Strict-Transport-Security: max-age=31536000; includeSubDomains` on HTTPS 404/error responses.",
            docsUrl: UX_005_DOCS_URL,
          });
        }
      }

      if (requireCsp && probeCspPolicies.length === 0) {
        violations.push({
          code: UX_005_CODE,
          severity: context.severity,
          file: probe.url,
          message: `${probeLabel} is missing a \`Content-Security-Policy\` header.`,
          fix: "Apply `Content-Security-Policy` to 404/error responses (e.g. via global middleware or reverse proxy headers).",
          docsUrl: UX_005_DOCS_URL,
        });
      }

      if (getHeaderValue(probeHeaders, "x-nonce") !== undefined) {
        violations.push({
          code: UX_005_CODE,
          severity: context.severity,
          file: probe.url,
          message: `${probeLabel} exposes an \`x-nonce\` response header, leaking the CSP script nonce to clients and proxies.`,
          fix: "Remove the `x-nonce` HTTP response header from error responses as well as normal routes.",
          docsUrl: UX_005_DOCS_URL,
        });
      }
    }

    // 8b. CSP script nonce rotation across repeated navigations (e.g. dual viewports) of the same route
    for (const group of routeNavNonces.values()) {
      if (group.navNonces.length < 2) {
        continue;
      }
      const seenNonces = new Set<string>();
      const reusedNonces = new Set<string>();
      for (const navNonces of group.navNonces) {
        for (const nonce of navNonces) {
          if (seenNonces.has(nonce)) {
            reusedNonces.add(nonce);
          } else {
            seenNonces.add(nonce);
          }
        }
      }
      if (reusedNonces.size > 0) {
        const formatted = [...reusedNonces]
          .sort((a, b) => a.localeCompare(b))
          .map((n) => `'nonce-${n}'`)
          .join(", ");
        violations.push({
          code: UX_005_CODE,
          severity: context.severity,
          file: group.url,
          message: `Content-Security-Policy on ${group.route} reuses a static script nonce across multiple navigations (${formatted}).`,
          fix: "Generate a fresh cryptographically random CSP nonce (e.g. `crypto.randomBytes(16).toString(\"base64\")`) per HTTP request instead of reusing a static or cached nonce.",
          docsUrl: UX_005_DOCS_URL,
        });
      }
    }

    return violations;
  },
};
