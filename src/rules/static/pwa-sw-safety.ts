import { statSync } from "node:fs";
import path from "node:path";
import {
  type AstNode,
  getAstCache,
  getBooleanLiteralValue,
  getCalleeName,
  getMemberChain,
  getObjectProperty,
  getPropertyName,
  getSourceSlice,
  getStringLiteralValue,
  hasSpreadElement,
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
  isNonTestCodeFile,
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

const WORKBOX_SW_APIS = new Set([
  "skipWaiting",
  "clientsClaim",
  "precacheAndRoute",
  "registerRoute",
  "setDefaultHandler",
  "setCatchHandler",
]);

const REMEDIATION_SKIP_WAITING =
  "Do not call `skipWaiting()` unconditionally inside the `install` event handler or set `skipWaiting: true` in Serwist/Workbox; trigger `self.skipWaiting()` from a `message` event listener after user confirmation so active tabs do not break on mismatched chunks.";
const REMEDIATION_FETCH_GUARDS =
  "Before calling `cache.put`/`cache.add` inside the `fetch` handler, exclude `apiPathPrefix` requests and guard against responses with `Cache-Control: no-store`/`private`, `Authorization` request headers, and `Set-Cookie` response headers.";
const REMEDIATION_ACTIVATE_CLEANUP =
  "Add an `activate` event listener that prunes obsolete cache versions with `caches.delete(...)` whenever the Service Worker opens caches.";
const REMEDIATION_SERWIST_PROVIDER =
  "Pass `reloadOnOnline={false}` explicitly to `<SerwistProvider>` so transient mobile reconnects do not trigger jarring full-page reloads.";
const REMEDIATION_UPDATE_VIA_CACHE =
  'Pass `{ updateViaCache: "none" }` to `navigator.serviceWorker.register(...)` so browser HTTP caches never serve stale Service Worker scripts.';

function isSwCandidateFile(relPath: string): boolean {
  if (!isCodeFile(relPath) || isTestFile(relPath)) {
    return false;
  }
  const base = path.posix.basename(toPosixPath(relPath)).toLowerCase();
  return SW_BASENAMES.has(base);
}

function isSerwistImportSource(source: string): boolean {
  return (
    source === "serwist" ||
    source.startsWith("serwist/") ||
    source.startsWith("@serwist/")
  );
}

function isWorkboxImportSource(source: string): boolean {
  return (
    source === "workbox" ||
    source.startsWith("workbox-") ||
    source.startsWith("workbox/")
  );
}

function hasSerwistImport(parsed: ParsedFile): boolean {
  for (const source of parsed.importSources) {
    if (isSerwistImportSource(source)) {
      return true;
    }
  }
  return false;
}

function hasWorkboxImport(parsed: ParsedFile): boolean {
  for (const source of parsed.importSources) {
    if (isWorkboxImportSource(source)) {
      return true;
    }
  }
  return false;
}

function collectLocalConstBindings(program: unknown): Map<string, AstNode> {
  const bindings = new Map<string, AstNode>();
  walkAst(program, {
    enter(node) {
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          !bindings.has(id["name"])
        ) {
          bindings.set(id["name"], init);
        }
      }
      return undefined;
    },
  });
  return bindings;
}

function resolveIdentifierExpr(
  rawNode: unknown,
  bindings: ReadonlyMap<string, AstNode>,
  visited = new Set<string>(),
): AstNode | undefined {
  const expr = unwrapExpression(rawNode);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const name = expr["name"];
    if (!visited.has(name) && bindings.has(name)) {
      const nextVisited = new Set(visited);
      nextVisited.add(name);
      return resolveIdentifierExpr(bindings.get(name), bindings, nextVisited);
    }
  }
  return expr;
}

interface SerwistImportInfo {
  readonly serwistCtorLocals: ReadonlySet<string>;
  readonly serwistProviderLocals: ReadonlySet<string>;
  readonly serwistFnLocals: ReadonlySet<string>;
  readonly serwistNamespaces: ReadonlySet<string>;
}

function getSerwistImportInfo(parsed: ParsedFile): SerwistImportInfo {
  const serwistCtorLocals = new Set<string>();
  const serwistProviderLocals = new Set<string>();
  const serwistFnLocals = new Set<string>();
  const serwistNamespaces = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly || !isSerwistImportSource(binding.source)) {
      continue;
    }
    if (binding.importedName === "*") {
      serwistNamespaces.add(binding.localName);
      continue;
    }
    if (binding.importedName === "Serwist") {
      serwistCtorLocals.add(binding.localName);
    }
    if (
      binding.importedName === "SerwistProvider" ||
      (binding.importedName === "default" &&
        binding.localName === "SerwistProvider")
    ) {
      serwistProviderLocals.add(binding.localName);
    }
    serwistFnLocals.add(binding.localName);
  }

  return {
    serwistCtorLocals,
    serwistProviderLocals,
    serwistFnLocals,
    serwistNamespaces,
  };
}

interface WorkboxImportInfo {
  readonly skipWaitingLocals: ReadonlySet<string>;
  readonly allLocals: ReadonlySet<string>;
  readonly swApiLocals: ReadonlySet<string>;
  readonly namespaces: ReadonlySet<string>;
}

function getWorkboxImportInfo(parsed: ParsedFile): WorkboxImportInfo {
  const skipWaitingLocals = new Set<string>();
  const allLocals = new Set<string>();
  const swApiLocals = new Set<string>();
  const namespaces = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly || !isWorkboxImportSource(binding.source)) {
      continue;
    }
    if (binding.importedName === "*") {
      namespaces.add(binding.localName);
      continue;
    }
    allLocals.add(binding.localName);
    if (binding.importedName === "skipWaiting") {
      skipWaitingLocals.add(binding.localName);
    }
    if (WORKBOX_SW_APIS.has(binding.importedName)) {
      swApiLocals.add(binding.localName);
    }
  }

  return { skipWaitingLocals, allLocals, swApiLocals, namespaces };
}

function isNewSerwistExpression(
  node: AstNode,
  serwistInfo: SerwistImportInfo,
): boolean {
  if (node.type !== "NewExpression") {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  if (chain.length === 1 && serwistInfo.serwistCtorLocals.has(chain[0] ?? "")) {
    return true;
  }
  if (
    chain.length === 2 &&
    serwistInfo.serwistNamespaces.has(chain[0] ?? "") &&
    chain[1] === "Serwist"
  ) {
    return true;
  }
  return false;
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
  const serwistInfo = hasSerwistImport(parsed)
    ? getSerwistImportInfo(parsed)
    : undefined;
  const workboxInfo = hasWorkboxImport(parsed)
    ? getWorkboxImportInfo(parsed)
    : undefined;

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
      if (serwistInfo !== undefined && isNewSerwistExpression(node, serwistInfo)) {
        detected = true;
        return false;
      }
      if (node.type === "CallExpression") {
        const name = getCalleeName(node);
        if (
          name === "self.skipWaiting" ||
          name === "caches.open" ||
          name === "workbox.core.skipWaiting"
        ) {
          detected = true;
          return false;
        }
        if (workboxInfo !== undefined) {
          const chain = getMemberChain(node["callee"]);
          if (
            chain !== undefined &&
            ((chain.length === 1 && workboxInfo.swApiLocals.has(chain[0] ?? "")) ||
              (chain.length >= 2 &&
                workboxInfo.namespaces.has(chain[0] ?? "") &&
                WORKBOX_SW_APIS.has(chain[chain.length - 1] ?? "")))
          ) {
            detected = true;
            return false;
          }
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
          if (
            callee !== undefined &&
            callee.type === "Identifier" &&
            typeof callee["name"] === "string"
          ) {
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
                if (
                  Array.isArray(params) &&
                  isAstNode(params[0]) &&
                  params[0].type === "Identifier" &&
                  typeof params[0]["name"] === "string"
                ) {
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
        if (
          callee !== undefined &&
          callee.type === "Identifier" &&
          typeof callee["name"] === "string"
        ) {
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

function findSkipWaitingTrueProperty(
  rawArg: unknown,
  bindings: ReadonlyMap<string, AstNode>,
): AstNode | undefined {
  const opts = resolveIdentifierExpr(rawArg, bindings);
  if (opts === undefined || opts.type !== "ObjectExpression") {
    return undefined;
  }
  const skipProp = getObjectProperty(opts, "skipWaiting");
  if (skipProp === undefined) {
    return undefined;
  }
  const valNode = resolveIdentifierExpr(skipProp["value"], bindings);
  if (getBooleanLiteralValue(valNode) === true) {
    return skipProp;
  }
  return undefined;
}

function isInsideNodeSet(
  ancestors: readonly AstNode[],
  handlers: ReadonlySet<AstNode>,
): boolean {
  for (const anc of ancestors) {
    if (handlers.has(anc)) {
      return true;
    }
  }
  return false;
}

function scanServiceWorkerParsed(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  apiPathPrefix: string,
  requireSwMarker: boolean,
): readonly Violation[] {
  if (requireSwMarker && !isServiceWorkerAst(parsed)) {
    return [];
  }

  const bindings = collectLocalConstBindings(parsed.program);
  const localFns = collectLocalFunctions(parsed.program);
  const cacheVarNames = collectCacheVarNames(parsed.program);
  const serwistInfo = hasSerwistImport(parsed)
    ? getSerwistImportInfo(parsed)
    : undefined;
  const workboxInfo = hasWorkboxImport(parsed)
    ? getWorkboxImportInfo(parsed)
    : undefined;

  const violations: Violation[] = [];
  const activateHandlers: AstNode[] = [];
  const messageHandlers = new Set<AstNode>();
  const installHandlers = new Set<AstNode>();
  let firstCacheOpenOffset: number | undefined;

  // Pre-collect message & install handlers so Workbox skipWaiting() checks know their enclosing listener.
  walkAst(parsed.program, {
    enter(node) {
      const msgHandler = getEventListenerHandler(node, "message");
      if (msgHandler !== undefined) {
        messageHandlers.add(msgHandler);
      }
      const instHandler = getEventListenerHandler(node, "install");
      if (instHandler !== undefined) {
        installHandlers.add(instHandler);
      }
      return undefined;
    },
  });

  walkAst(parsed.program, {
    enter(node, ancestors) {
      // Serwist: new Serwist({ ..., skipWaiting: true })
      if (serwistInfo !== undefined && isNewSerwistExpression(node, serwistInfo)) {
        const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
        const skipProp = findSkipWaitingTrueProperty(args[0], bindings);
        if (skipProp !== undefined) {
          const offset =
            typeof skipProp.start === "number"
              ? skipProp.start
              : typeof node.start === "number"
                ? node.start
                : 0;
          violations.push({
            code: PWA_002_CODE,
            severity,
            file: relPath,
            line: lineNumberFromOffset(parsed.lineStarts, offset),
            message:
              "Disallowed `skipWaiting: true` in `new Serwist(...)` forces immediate Service Worker activation without user confirmation.",
            fix: REMEDIATION_SKIP_WAITING,
            docsUrl: PWA_002_DOCS_URL,
          });
        }
      }

      if (node.type === "CallExpression") {
        const name = getCalleeName(node);
        if (
          (name === "caches.open" || name === "self.caches.open") &&
          firstCacheOpenOffset === undefined
        ) {
          firstCacheOpenOffset = typeof node.start === "number" ? node.start : 0;
        }

        // Workbox: skipWaiting() outside message listener or { skipWaiting: true } in Workbox call
        if (workboxInfo !== undefined || name === "workbox.core.skipWaiting") {
          const chain = getMemberChain(node["callee"]);
          const isWorkboxSkipCall =
            name === "workbox.core.skipWaiting" ||
            (workboxInfo !== undefined &&
              chain !== undefined &&
              ((chain.length === 1 &&
                workboxInfo.skipWaitingLocals.has(chain[0] ?? "")) ||
                (chain.length >= 2 &&
                  workboxInfo.namespaces.has(chain[0] ?? "") &&
                  chain[chain.length - 1] === "skipWaiting")));

          if (isWorkboxSkipCall) {
            const inMessage = isInsideNodeSet(ancestors, messageHandlers);
            const alreadyCaughtInInstall =
              isInsideNodeSet(ancestors, installHandlers) &&
              (name === "skipWaiting" || name === "self.skipWaiting");
            if (!inMessage && !alreadyCaughtInInstall) {
              const offset = typeof node.start === "number" ? node.start : 0;
              violations.push({
                code: PWA_002_CODE,
                severity,
                file: relPath,
                line: lineNumberFromOffset(parsed.lineStarts, offset),
                message:
                  "Disallowed unconditional Workbox `skipWaiting()` forces immediate Service Worker activation without user confirmation.",
                fix: REMEDIATION_SKIP_WAITING,
                docsUrl: PWA_002_DOCS_URL,
              });
            }
          } else if (
            workboxInfo !== undefined &&
            chain !== undefined &&
            ((chain.length === 1 && workboxInfo.allLocals.has(chain[0] ?? "")) ||
              (chain.length >= 2 && workboxInfo.namespaces.has(chain[0] ?? "")))
          ) {
            const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
            for (const arg of args) {
              const skipProp = findSkipWaitingTrueProperty(arg, bindings);
              if (skipProp !== undefined) {
                const offset =
                  typeof skipProp.start === "number"
                    ? skipProp.start
                    : typeof node.start === "number"
                      ? node.start
                      : 0;
                violations.push({
                  code: PWA_002_CODE,
                  severity,
                  file: relPath,
                  line: lineNumberFromOffset(parsed.lineStarts, offset),
                  message:
                    "Disallowed `skipWaiting: true` in Workbox configuration forces immediate Service Worker activation without user confirmation.",
                  fix: REMEDIATION_SKIP_WAITING,
                  docsUrl: PWA_002_DOCS_URL,
                });
              }
            }
          }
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
                  message:
                    "Disallowed blind `skipWaiting()` call inside Service Worker `install` listener.",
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
  return scanServiceWorkerParsed(
    parsed,
    relPath,
    severity,
    apiPathPrefix,
    requireSwMarker,
  );
}

function isSerwistProviderOpeningElement(
  node: AstNode,
  serwistInfo: SerwistImportInfo,
): boolean {
  if (node.type !== "JSXOpeningElement") {
    return false;
  }
  const nameNode = node["name"];
  if (!isAstNode(nameNode)) {
    return false;
  }
  if (
    nameNode.type === "JSXIdentifier" &&
    typeof nameNode["name"] === "string" &&
    serwistInfo.serwistProviderLocals.has(nameNode["name"])
  ) {
    return true;
  }
  if (nameNode.type === "JSXMemberExpression") {
    const obj = nameNode["object"];
    const prop = nameNode["property"];
    if (
      isAstNode(obj) &&
      obj.type === "JSXIdentifier" &&
      typeof obj["name"] === "string" &&
      serwistInfo.serwistNamespaces.has(obj["name"]) &&
      isAstNode(prop) &&
      prop.type === "JSXIdentifier" &&
      prop["name"] === "SerwistProvider"
    ) {
      return true;
    }
  }
  return false;
}

function evaluateObjectPropertyViaSpreads(
  objNode: AstNode,
  propName: string,
  bindings: ReadonlyMap<string, AstNode>,
): {
  readonly status: "found" | "missing" | "unknown";
  readonly propNode?: AstNode;
} {
  const direct = getObjectProperty(objNode, propName);
  if (direct !== undefined) {
    return { status: "found", propNode: direct };
  }
  if (!hasSpreadElement(objNode)) {
    return { status: "missing" };
  }
  const properties = objNode["properties"];
  if (!Array.isArray(properties)) {
    return { status: "unknown" };
  }
  let allSpreadsResolved = true;
  let lastFoundProp: AstNode | undefined;
  for (const prop of properties) {
    if (!isAstNode(prop) || prop.type !== "SpreadElement") {
      continue;
    }
    const resolvedSpread = resolveIdentifierExpr(prop["argument"], bindings);
    if (resolvedSpread === undefined || resolvedSpread.type !== "ObjectExpression") {
      allSpreadsResolved = false;
      continue;
    }
    const nested = getObjectProperty(resolvedSpread, propName);
    if (nested !== undefined) {
      lastFoundProp = nested;
    }
  }
  if (lastFoundProp !== undefined) {
    return { status: "found", propNode: lastFoundProp };
  }
  return { status: allSpreadsResolved ? "missing" : "unknown" };
}

function scanClientPwaParsed(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const hasSerwist = hasSerwistImport(parsed);
  const hasSwRegisterHint = parsed.source.includes("serviceWorker");

  if (!hasSerwist && !hasSwRegisterHint) {
    return [];
  }

  const serwistInfo = hasSerwist ? getSerwistImportInfo(parsed) : undefined;
  const bindings = collectLocalConstBindings(parsed.program);
  const violations: Violation[] = [];

  walkAst(parsed.program, {
    enter(node) {
      // 1. <SerwistProvider> JSX check (import-gated on serwist / @serwist/*)
      if (
        serwistInfo !== undefined &&
        isSerwistProviderOpeningElement(node, serwistInfo)
      ) {
        const attrs = Array.isArray(node["attributes"]) ? node["attributes"] : [];
        let reloadAttr: AstNode | undefined;
        const spreadAttrs: AstNode[] = [];

        for (const attr of attrs) {
          if (!isAstNode(attr)) {
            continue;
          }
          if (attr.type === "JSXSpreadAttribute") {
            spreadAttrs.push(attr);
            continue;
          }
          if (attr.type === "JSXAttribute") {
            const attrName = attr["name"];
            if (
              isAstNode(attrName) &&
              attrName.type === "JSXIdentifier" &&
              attrName["name"] === "reloadOnOnline"
            ) {
              reloadAttr = attr;
            }
          }
        }

        const elemOffset = typeof node.start === "number" ? node.start : 0;

        if (reloadAttr !== undefined) {
          const attrOffset =
            typeof reloadAttr.start === "number" ? reloadAttr.start : elemOffset;
          const attrVal = reloadAttr["value"];
          if (attrVal === null || attrVal === undefined) {
            // Shorthand boolean true: <SerwistProvider reloadOnOnline />
            violations.push({
              code: PWA_002_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, attrOffset),
              message:
                "`<SerwistProvider reloadOnOnline>` enables forced page reloads on reconnect, disrupting active user sessions.",
              fix: REMEDIATION_SERWIST_PROVIDER,
              docsUrl: PWA_002_DOCS_URL,
            });
          } else if (
            isAstNode(attrVal) &&
            attrVal.type === "JSXExpressionContainer"
          ) {
            const resolved = resolveIdentifierExpr(attrVal["expression"], bindings);
            const boolVal = getBooleanLiteralValue(resolved);
            if (boolVal === true) {
              violations.push({
                code: PWA_002_CODE,
                severity,
                file: relPath,
                line: lineNumberFromOffset(parsed.lineStarts, attrOffset),
                message:
                  "`<SerwistProvider reloadOnOnline={true}>` enables forced page reloads on reconnect, disrupting active user sessions.",
                fix: REMEDIATION_SERWIST_PROVIDER,
                docsUrl: PWA_002_DOCS_URL,
              });
            }
          }
        } else {
          // Omitted reloadOnOnline prop (defaults to true in SerwistProvider!)
          let spreadDeterminate = true;
          let spreadValue: boolean | undefined;

          for (const spread of spreadAttrs) {
            const resolvedSpread = resolveIdentifierExpr(
              spread["argument"],
              bindings,
            );
            if (
              resolvedSpread === undefined ||
              resolvedSpread.type !== "ObjectExpression"
            ) {
              spreadDeterminate = false;
              continue;
            }
            const prop = getObjectProperty(resolvedSpread, "reloadOnOnline");
            if (prop !== undefined) {
              const val = getBooleanLiteralValue(
                resolveIdentifierExpr(prop["value"], bindings),
              );
              if (val !== undefined) {
                spreadValue = val;
              } else {
                spreadDeterminate = false;
              }
            }
          }

          if (spreadValue === true) {
            violations.push({
              code: PWA_002_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, elemOffset),
              message:
                "`<SerwistProvider>` enables `reloadOnOnline: true` via spread props, causing forced page reloads on reconnect.",
              fix: REMEDIATION_SERWIST_PROVIDER,
              docsUrl: PWA_002_DOCS_URL,
            });
          } else if (spreadValue !== false && spreadDeterminate) {
            violations.push({
              code: PWA_002_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, elemOffset),
              message:
                "`<SerwistProvider>` omits `reloadOnOnline={false}` (defaults to `true`, causing forced page reloads on reconnect).",
              fix: REMEDIATION_SERWIST_PROVIDER,
              docsUrl: PWA_002_DOCS_URL,
            });
          }
        }
        return undefined;
      }

      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];

        // 2. withSerwist({ skipWaiting: true }) / withSerwistInit({ skipWaiting: true })
        if (serwistInfo !== undefined && chain !== undefined) {
          const isSerwistCall =
            (chain.length === 1 &&
              serwistInfo.serwistFnLocals.has(chain[0] ?? "")) ||
            (chain.length >= 2 &&
              serwistInfo.serwistNamespaces.has(chain[0] ?? ""));
          if (isSerwistCall) {
            for (const arg of args) {
              const skipProp = findSkipWaitingTrueProperty(arg, bindings);
              if (skipProp !== undefined) {
                const offset =
                  typeof skipProp.start === "number"
                    ? skipProp.start
                    : typeof node.start === "number"
                      ? node.start
                      : 0;
                violations.push({
                  code: PWA_002_CODE,
                  severity,
                  file: relPath,
                  line: lineNumberFromOffset(parsed.lineStarts, offset),
                  message:
                    "Disallowed `skipWaiting: true` in Serwist configuration forces immediate Service Worker activation without user confirmation.",
                  fix: REMEDIATION_SKIP_WAITING,
                  docsUrl: PWA_002_DOCS_URL,
                });
              }
            }
          }
        }

        // 3. navigator.serviceWorker.register(...) must pass { updateViaCache: "none" }
        if (
          hasSwRegisterHint &&
          chain !== undefined &&
          chain.length >= 3 &&
          chain[chain.length - 3] === "navigator" &&
          chain[chain.length - 2] === "serviceWorker" &&
          chain[chain.length - 1] === "register"
        ) {
          const callOffset = typeof node.start === "number" ? node.start : 0;

          if (args.length < 2) {
            violations.push({
              code: PWA_002_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, callOffset),
              message:
                '`navigator.serviceWorker.register(...)` omits `{ updateViaCache: "none" }`, allowing browser HTTP caches to serve stale Service Worker scripts.',
              fix: REMEDIATION_UPDATE_VIA_CACHE,
              docsUrl: PWA_002_DOCS_URL,
            });
            return undefined;
          }

          const rawSecondArg = unwrapExpression(args[1]);
          if (
            rawSecondArg !== undefined &&
            rawSecondArg.type === "Identifier" &&
            rawSecondArg["name"] === "undefined" &&
            !bindings.has("undefined")
          ) {
            violations.push({
              code: PWA_002_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, callOffset),
              message:
                '`navigator.serviceWorker.register(...)` omits `{ updateViaCache: "none" }`, allowing browser HTTP caches to serve stale Service Worker scripts.',
              fix: REMEDIATION_UPDATE_VIA_CACHE,
              docsUrl: PWA_002_DOCS_URL,
            });
            return undefined;
          }

          const resolvedOpts = resolveIdentifierExpr(args[1], bindings);
          if (
            resolvedOpts === undefined ||
            resolvedOpts.type !== "ObjectExpression"
          ) {
            return undefined;
          }

          const propCheck = evaluateObjectPropertyViaSpreads(
            resolvedOpts,
            "updateViaCache",
            bindings,
          );
          if (propCheck.status === "missing") {
            violations.push({
              code: PWA_002_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, callOffset),
              message:
                '`navigator.serviceWorker.register(...)` options object omits `updateViaCache: "none"`, allowing browser HTTP caches to serve stale Service Worker scripts.',
              fix: REMEDIATION_UPDATE_VIA_CACHE,
              docsUrl: PWA_002_DOCS_URL,
            });
          } else if (
            propCheck.status === "found" &&
            propCheck.propNode !== undefined
          ) {
            const valNode = resolveIdentifierExpr(
              propCheck.propNode["value"],
              bindings,
            );
            const strVal = getStringLiteralValue(valNode);
            if (strVal !== undefined && strVal !== "none") {
              const propOffset =
                typeof propCheck.propNode.start === "number"
                  ? propCheck.propNode.start
                  : callOffset;
              violations.push({
                code: PWA_002_CODE,
                severity,
                file: relPath,
                line: lineNumberFromOffset(parsed.lineStarts, propOffset),
                message: `\`navigator.serviceWorker.register(...)\` sets \`updateViaCache: "${strVal}"\` instead of \`"none"\`, allowing browser HTTP caches to serve stale Service Worker scripts.`,
                fix: REMEDIATION_UPDATE_VIA_CACHE,
                docsUrl: PWA_002_DOCS_URL,
              });
            }
          }
        }
      }

      return undefined;
    },
  });

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const pwaSwSafetyRule: Rule = {
  code: PWA_002_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Enforce safe Service Worker lifecycle, registration, and caching guards",
  description:
    'Auto-enabled when a Service Worker, Serwist/Workbox setup, `<SerwistProvider>`, or `navigator.serviceWorker.register(...)` call is detected (or `pwa.enabled: true`). Bans blind `skipWaiting()` in `install` and `skipWaiting: true` in Serwist/Workbox, requires `apiPathPrefix` exclusion and `Cache-Control` (`no-store`/`private`), `Authorization`, and `Set-Cookie` guards before `cache.put`/`cache.add` in `fetch`, requires `caches.delete(...)` in `activate` when caches are opened, requires `<SerwistProvider reloadOnOnline={false}>`, and requires `{ updateViaCache: "none" }` on `navigator.serviceWorker.register(...)`.',
  remediation: `${REMEDIATION_SKIP_WAITING} ${REMEDIATION_FETCH_GUARDS} ${REMEDIATION_ACTIVATE_CLEANUP} ${REMEDIATION_SERWIST_PROVIDER} ${REMEDIATION_UPDATE_VIA_CACHE}`,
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
    lang: "tsx",
    bad: [
      'import { Serwist } from "serwist";',
      'import { SerwistProvider } from "@serwist/next/react";',
      "",
      "const serwist = new Serwist({ skipWaiting: true });",
      'navigator.serviceWorker.register("/sw.js");',
      'export const App = ({ children }: { children: React.ReactNode }) => <SerwistProvider swUrl="/sw.js">{children}</SerwistProvider>;',
    ].join("\n"),
    good: [
      'import { Serwist } from "serwist";',
      'import { SerwistProvider } from "@serwist/next/react";',
      "",
      "const serwist = new Serwist({ skipWaiting: false });",
      'navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });',
      'export const App = ({ children }: { children: React.ReactNode }) => <SerwistProvider swUrl="/sw.js" reloadOnOnline={false}>{children}</SerwistProvider>;',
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

    const astCache = getAstCache(context);
    const violations: Violation[] = [];
    const scannedSwFiles = new Set<string>();

    const configuredSwPath = context.config.pwa?.swPath;
    if (configuredSwPath !== undefined) {
      const relPath = toPosixPath(configuredSwPath);
      const changedSet = context.changedOnly
        ? new Set((context.changedFiles ?? []).map((file) => toPosixPath(file)))
        : undefined;
      const shouldScanConfigured =
        !isIgnoredPath(relPath, context.config.ignore) &&
        (changedSet === undefined || changedSet.has(relPath));

      if (shouldScanConfigured) {
        const safePath = resolveSafePathWithinCwd(context.cwd, configuredSwPath);
        if (safePath !== null) {
          let isFile = false;
          try {
            isFile = statSync(safePath).isFile();
          } catch {
            isFile = false;
          }
          if (isFile) {
            scannedSwFiles.add(relPath);
            violations.push(
              ...scanServiceWorkerFile(
                safePath,
                relPath,
                context,
                context.severity,
                apiPathPrefix,
                false,
              ),
            );
          }
        }
      }
    }

    const codeFiles = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
    });

    for (const relPath of codeFiles) {
      const absPath = path.resolve(context.cwd, relPath);
      const parsed = astCache.parseFile(absPath, relPath);
      if (parsed === null) {
        continue;
      }

      // Scan Service Worker files when pwa.swPath was not explicitly configured
      if (configuredSwPath === undefined && !scannedSwFiles.has(relPath)) {
        const isCandidate = isSwCandidateFile(relPath);
        const hasSwLibImport =
          hasSerwistImport(parsed) || hasWorkboxImport(parsed);
        if (isCandidate || hasSwLibImport) {
          const swViolations = scanServiceWorkerParsed(
            parsed,
            relPath,
            context.severity,
            apiPathPrefix,
            true,
          );
          if (swViolations.length > 0) {
            violations.push(...swViolations);
          }
          scannedSwFiles.add(relPath);
        }
      }

      // Always scan client registration / <SerwistProvider> / Serwist config files
      violations.push(
        ...scanClientPwaParsed(parsed, relPath, context.severity),
      );
    }

    return violations;
  },
};
