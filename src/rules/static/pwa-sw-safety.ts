import { statSync } from "node:fs";
import path from "node:path";
import {
  type AstNode,
  getAstCache,
  getCalleeName,
  getMemberChain,
  getPropertyName,
  getSourceSlice,
  getStringLiteralValue,
  isAstNode,
  isFunctionNode,
  lineNumberFromOffset,
  type ParsedFile,
  unwrapExpression,
  walkAst,
} from "../../core/ast.ts";
import {
  isCodeFile,
  isIgnoredPath,
  isTestFile,
  resolveSafePathWithinCwd,
  resolveTargetFiles,
  toPosixPath,
} from "../../core/files.ts";
import { DEFAULT_API_PATH_PREFIX } from "../../core/ux-session.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const PWA_002_CODE = "PWA-002";
const PWA_002_DOCS_URL = formatRuleDocsUrl(PWA_002_CODE);

const SW_BASENAMES = new Set([
  "sw.js",
  "sw.ts",
  "sw.mjs",
  "sw.cjs",
  "service-worker.js",
  "service-worker.ts",
  "service-worker.mjs",
  "service-worker.cjs",
  "serviceworker.js",
  "serviceworker.ts",
  "serviceworker.mjs",
  "serviceworker.cjs",
]);

const REMEDIATION_SKIP_WAITING =
  "Do not call `skipWaiting()` unconditionally inside the `install` event handler; trigger `self.skipWaiting()` from a `message` event listener after user confirmation so active tabs do not break on mismatched chunks.";
const REMEDIATION_FETCH_GUARDS =
  "Before calling `cache.put`/`cache.add` inside the `fetch` handler, exclude `apiPathPrefix` requests and guard against responses with `Cache-Control: no-store`/`private`, `Authorization` request headers, and `Set-Cookie` response headers.";
const REMEDIATION_ACTIVATE_CLEANUP =
  "Add an `activate` event listener that prunes obsolete cache versions with `caches.delete(...)` whenever the Service Worker opens caches.";

function isSwCandidateFile(relPath: string): boolean {
  if (!isCodeFile(relPath) || isTestFile(relPath)) {
    return false;
  }
  const base = path.posix.basename(toPosixPath(relPath)).toLowerCase();
  return SW_BASENAMES.has(base);
}

function getEventListenerHandler(
  node: AstNode,
  eventName: string,
): AstNode | undefined {
  if (node.type !== "CallExpression") {
    return undefined;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined) {
    return undefined;
  }
  const isAddEventListener =
    (chain.length === 1 && chain[0] === "addEventListener") ||
    (chain.length === 2 && chain[0] === "self" && chain[1] === "addEventListener");
  if (!isAddEventListener) {
    return undefined;
  }
  const args = node["arguments"];
  if (!Array.isArray(args) || args.length < 2) {
    return undefined;
  }
  if (getStringLiteralValue(args[0]) !== eventName) {
    return undefined;
  }
  const handler = unwrapExpression(args[1]);
  if (handler !== undefined && isFunctionNode(handler)) {
    return handler;
  }
  return undefined;
}

function isServiceWorkerAst(parsed: ParsedFile): boolean {
  let detected = false;
  walkAst(parsed.program, {
    enter(node) {
      if (detected) {
        return false;
      }
      if (
        getEventListenerHandler(node, "install") !== undefined ||
        getEventListenerHandler(node, "fetch") !== undefined ||
        getEventListenerHandler(node, "activate") !== undefined
      ) {
        detected = true;
        return false;
      }
      if (node.type === "CallExpression") {
        const name = getCalleeName(node);
        if (name === "self.skipWaiting" || name === "caches.open") {
          detected = true;
          return false;
        }
      }
      return undefined;
    },
  });
  return detected;
}

function collectLocalFunctions(program: unknown): ReadonlyMap<string, AstNode> {
  const fns = new Map<string, AstNode>();
  walkAst(program, {
    enter(node) {
      if (node.type === "FunctionDeclaration") {
        const id = node["id"];
        if (isAstNode(id) && typeof id["name"] === "string") {
          fns.set(id["name"], node);
        }
      } else if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          isFunctionNode(init)
        ) {
          fns.set(id["name"], init);
        }
      }
      return undefined;
    },
  });
  return fns;
}

function collectReachableSource(
  root: AstNode,
  parsed: ParsedFile,
  localFns: ReadonlyMap<string, AstNode>,
): string {
  const chunks: string[] = [getSourceSlice(parsed, root)];
  const visited = new Set<string>();
  const queue: AstNode[] = [root];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) {
      continue;
    }
    walkAst(current, {
      enter(node) {
        if (node.type === "CallExpression") {
          const callee = unwrapExpression(node["callee"]);
          if (callee !== undefined && callee.type === "Identifier" && typeof callee["name"] === "string") {
            const name = callee["name"];
            if (!visited.has(name)) {
              const target = localFns.get(name);
              if (target !== undefined) {
                visited.add(name);
                chunks.push(getSourceSlice(parsed, target));
                queue.push(target);
              }
            }
          }
        }
        return undefined;
      },
    });
  }

  return chunks.join("\n");
}

function collectCacheVarNames(root: unknown): ReadonlySet<string> {
  const names = new Set<string>();
  walkAst(root, {
    enter(node) {
      // const cache = await caches.open(...)
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined
        ) {
          const maybeCall =
            init.type === "AwaitExpression"
              ? unwrapExpression(init["argument"])
              : init;
          if (maybeCall !== undefined && getCalleeName(maybeCall) === "caches.open") {
            names.add(id["name"]);
          }
        }
      }
      // caches.open(...).then((cache) => ...)
      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node["callee"]);
        if (
          callee !== undefined &&
          callee.type === "MemberExpression" &&
          getPropertyName(callee["property"]) === "then"
        ) {
          const obj = unwrapExpression(callee["object"]);
          if (obj !== undefined && getCalleeName(obj) === "caches.open") {
            const args = node["arguments"];
            if (Array.isArray(args) && isAstNode(args[0])) {
              const cb = unwrapExpression(args[0]);
              if (cb !== undefined && isFunctionNode(cb)) {
                const params = cb["params"];
                if (Array.isArray(params) && isAstNode(params[0]) && params[0].type === "Identifier" && typeof params[0]["name"] === "string") {
                  names.add(params[0]["name"]);
                }
              }
            }
          }
        }
      }
      return undefined;
    },
  });
  return names;
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasApiPrefixGuard(source: string, apiPathPrefix: string): boolean {
  const normalized = apiPathPrefix.trim();
  if (normalized.length === 0) {
    return true;
  }
  const lowered = source.toLowerCase();
  const prefixLower = normalized.toLowerCase();
  if (lowered.includes(prefixLower)) {
    return true;
  }
  const trimmed = prefixLower.replace(/\/+$/, "");
  if (trimmed.length > 0) {
    // Allow regex forms like /^\/api(?:\/|$)/ or pathname === '/api'
    const escapedSlashes = escapeForRegex(trimmed).replaceAll("/", "\\\\?/");
    const regexCheck = new RegExp(`['"\`/]${escapedSlashes}(?:[/'"\`$?]|$)`, "i");
    if (regexCheck.test(source)) {
      return true;
    }
  }
  return false;
}

function getMissingFetchGuards(
  reachableSource: string,
  apiPathPrefix: string,
): readonly string[] {
  const missing: string[] = [];

  if (!hasApiPrefixGuard(reachableSource, apiPathPrefix)) {
    missing.push(`\`${apiPathPrefix}\` path exclusion`);
  }

  const hasCacheControl = /cache-control/i.test(reachableSource);
  const hasNoStore = /no-store/i.test(reachableSource);
  const hasPrivate = /private/i.test(reachableSource);
  if (!hasCacheControl || !hasNoStore || !hasPrivate) {
    missing.push("`Cache-Control` (`no-store`/`private`) guard");
  }

  if (!/authorization/i.test(reachableSource)) {
    missing.push("`Authorization` header guard");
  }

  if (!/set-cookie/i.test(reachableSource)) {
    missing.push("`Set-Cookie` header guard");
  }

  return missing;
}

function isCacheWriteCall(
  node: AstNode,
  cacheVarNames: ReadonlySet<string>,
): "put" | "add" | undefined {
  if (node.type !== "CallExpression") {
    return undefined;
  }
  const callee = unwrapExpression(node["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return undefined;
  }
  const method = getPropertyName(callee["property"]);
  if (method !== "put" && method !== "add") {
    return undefined;
  }
  const obj = unwrapExpression(callee["object"]);
  if (obj === undefined || obj.type !== "Identifier" || typeof obj["name"] !== "string") {
    return undefined;
  }
  const objName = obj["name"];
  if (cacheVarNames.has(objName) || /cache/i.test(objName)) {
    return method;
  }
  return undefined;
}

function containsCachesDelete(
  root: AstNode,
  localFns: ReadonlyMap<string, AstNode>,
  visited = new Set<string>(),
): boolean {
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node.type === "CallExpression") {
        const calleeName = getCalleeName(node);
        if (calleeName === "caches.delete" || calleeName === "self.caches.delete") {
          found = true;
          return false;
        }
        const callee = unwrapExpression(node["callee"]);
        if (callee !== undefined && callee.type === "Identifier" && typeof callee["name"] === "string") {
          const fnName = callee["name"];
          if (!visited.has(fnName)) {
            const target = localFns.get(fnName);
            if (target !== undefined) {
              visited.add(fnName);
              if (containsCachesDelete(target, localFns, visited)) {
                found = true;
                return false;
              }
            }
          }
        }
      }
      return undefined;
    },
  });
  return found;
}

export function scanServiceWorkerFile(
  absPath: string,
  relPath: string,
  context: RuleContext,
  severity: Severity,
  apiPathPrefix: string,
  requireSwMarker: boolean,
): readonly Violation[] {
  const parsed = getAstCache(context).parseFile(absPath, relPath);
  if (parsed === null) {
    return [];
  }
  if (requireSwMarker && !isServiceWorkerAst(parsed)) {
    return [];
  }

  const localFns = collectLocalFunctions(parsed.program);
  const cacheVarNames = collectCacheVarNames(parsed.program);
  const violations: Violation[] = [];
  const activateHandlers: AstNode[] = [];
  let firstCacheOpenOffset: number | undefined;

  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "CallExpression") {
        const name = getCalleeName(node);
        if (
          (name === "caches.open" || name === "self.caches.open") &&
          firstCacheOpenOffset === undefined
        ) {
          firstCacheOpenOffset = typeof node.start === "number" ? node.start : 0;
        }
      }

      // 1. install listener: ban blind skipWaiting()
      const installHandler = getEventListenerHandler(node, "install");
      if (installHandler !== undefined) {
        walkAst(installHandler["body"], {
          enter(inner) {
            if (inner.type === "CallExpression") {
              const name = getCalleeName(inner);
              if (name === "skipWaiting" || name === "self.skipWaiting") {
                const offset = typeof inner.start === "number" ? inner.start : 0;
                violations.push({
                  code: PWA_002_CODE,
                  severity,
                  file: relPath,
                  line: lineNumberFromOffset(parsed.lineStarts, offset),
                  message: "Disallowed blind `skipWaiting()` call inside Service Worker `install` listener.",
                  fix: REMEDIATION_SKIP_WAITING,
                  docsUrl: PWA_002_DOCS_URL,
                });
              }
            }
            return undefined;
          },
        });
        return undefined;
      }

      // 2. fetch listener: require apiPathPrefix exclusion + sensitive response/auth guards
      const fetchHandler = getEventListenerHandler(node, "fetch");
      if (fetchHandler !== undefined) {
        const reachableSource = collectReachableSource(fetchHandler, parsed, localFns);
        const missingGuards = getMissingFetchGuards(reachableSource, apiPathPrefix);
        if (missingGuards.length > 0) {
          walkAst(fetchHandler["body"], {
            enter(inner) {
              const writeMethod = isCacheWriteCall(inner, cacheVarNames);
              if (writeMethod !== undefined) {
                const offset = typeof inner.start === "number" ? inner.start : 0;
                violations.push({
                  code: PWA_002_CODE,
                  severity,
                  file: relPath,
                  line: lineNumberFromOffset(parsed.lineStarts, offset),
                  message: `Service Worker \`fetch\` handler calls \`cache.${writeMethod}(...)\` without required safety guards: ${missingGuards.join(", ")}.`,
                  fix: REMEDIATION_FETCH_GUARDS,
                  docsUrl: PWA_002_DOCS_URL,
                });
              }
              return undefined;
            },
          });
        }
        return undefined;
      }

      // Collect activate handlers for check 3
      const activateHandler = getEventListenerHandler(node, "activate");
      if (activateHandler !== undefined) {
        activateHandlers.push(activateHandler);
      }

      return undefined;
    },
  });

  // 3. When caches are opened, require caches.delete inside activate listener
  if (firstCacheOpenOffset !== undefined) {
    const hasDeleteInActivate = activateHandlers.some((handler) =>
      containsCachesDelete(handler, localFns),
    );
    if (!hasDeleteInActivate) {
      const reportOffset =
        activateHandlers[0] !== undefined && typeof activateHandlers[0].start === "number"
          ? activateHandlers[0].start
          : firstCacheOpenOffset;
      const message =
        activateHandlers.length === 0
          ? "Service Worker opens caches (`caches.open`) without an `activate` listener calling `caches.delete(...)`."
          : "Service Worker `activate` listener does not call `caches.delete(...)` to prune stale caches.";
      violations.push({
        code: PWA_002_CODE,
        severity,
        file: relPath,
        line: lineNumberFromOffset(parsed.lineStarts, reportOffset),
        message,
        fix: REMEDIATION_ACTIVATE_CLEANUP,
        docsUrl: PWA_002_DOCS_URL,
      });
    }
  }

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const pwaSwSafetyRule: Rule = {
  code: PWA_002_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Enforce safe Service Worker lifecycle and caching guards",
  description:
    "Auto-enabled when a Service Worker file is detected (or `pwa.enabled: true`). Bans blind `skipWaiting()` in `install`, requires `apiPathPrefix` exclusion and `Cache-Control` (`no-store`/`private`), `Authorization`, and `Set-Cookie` guards before `cache.put`/`cache.add` in `fetch`, and requires `caches.delete(...)` in `activate` when caches are opened.",
  remediation: `${REMEDIATION_SKIP_WAITING} ${REMEDIATION_FETCH_GUARDS} ${REMEDIATION_ACTIVATE_CLEANUP}`,
  configKeys: [
    "pwa.enabled",
    "pwa.swPath",
    "pwa.apiPathPrefix",
    "ux.apiPathPrefix",
    "tiers.static",
    "rules.PWA-002",
    "ignore",
  ],
  examples: {
    bad: [
      'self.addEventListener("install", () => {',
      "  self.skipWaiting();",
      "});",
      'self.addEventListener("fetch", (event) => {',
      "  event.respondWith(caches.open('v1').then(async (cache) => {",
      "    const res = await fetch(event.request);",
      "    await cache.put(event.request, res.clone());",
      "    return res;",
      "  }));",
      "});",
    ].join("\n"),
    good: [
      'self.addEventListener("message", (event) => {',
      '  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();',
      "});",
      'self.addEventListener("activate", (event) => {',
      "  event.waitUntil(caches.keys().then((keys) => Promise.all(",
      '    keys.filter((k) => k !== "v2").map((k) => caches.delete(k)),',
      "  )));",
      "});",
      'self.addEventListener("fetch", (event) => {',
      "  const url = new URL(event.request.url);",
      '  if (url.pathname.startsWith("/api/")) return;',
      '  if (event.request.headers.get("Authorization")) return;',
      "  event.respondWith((async () => {",
      "    const res = await fetch(event.request);",
      '    const cc = res.headers.get("Cache-Control") || "";',
      '    if (cc.includes("no-store") || cc.includes("private") || res.headers.has("Set-Cookie")) return res;',
      '    const cache = await caches.open("v2");',
      "    await cache.put(event.request, res.clone());",
      "    return res;",
      "  })());",
      "});",
    ].join("\n"),
  },
  docsUrl: PWA_002_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    if (context.config.pwa?.enabled === false) {
      return [];
    }

    const apiPathPrefix =
      context.config.pwa?.apiPathPrefix ??
      context.config.ux.apiPathPrefix ??
      DEFAULT_API_PATH_PREFIX;

    const configuredSwPath = context.config.pwa?.swPath;
    if (configuredSwPath !== undefined) {
      const relPath = toPosixPath(configuredSwPath);
      if (isIgnoredPath(relPath, context.config.ignore)) {
        return [];
      }
      if (context.changedOnly) {
        const changedSet = new Set(
          (context.changedFiles ?? []).map((file) => toPosixPath(file)),
        );
        if (!changedSet.has(relPath)) {
          return [];
        }
      }
      const safePath = resolveSafePathWithinCwd(context.cwd, configuredSwPath);
      if (safePath === null) {
        return [];
      }
      try {
        if (!statSync(safePath).isFile()) {
          return [];
        }
      } catch {
        return [];
      }
      return scanServiceWorkerFile(
        safePath,
        relPath,
        context,
        context.severity,
        apiPathPrefix,
        false,
      );
    }

    const files = resolveTargetFiles(context, { predicate: isSwCandidateFile });
    const violations: Violation[] = [];
    for (const relPath of files) {
      const absPath = path.resolve(context.cwd, relPath);
      violations.push(
        ...scanServiceWorkerFile(
          absPath,
          relPath,
          context,
          context.severity,
          apiPathPrefix,
          true,
        ),
      );
    }
    return violations;
  },
};
