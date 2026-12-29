import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getPropertyName,
  getStringLiteralValue,
  hasRuntimeImport,
  isAstNode,
  isFunctionNode,
  lineNumberFromOffset,
  unwrapExpression,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import { isJsxFile, isNonTestCodeFile, resolveTargetFiles } from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const RULE_CODE = "PERF-003";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const FRONTEND_PACKAGES = [
  "react",
  "vue",
  "svelte",
  "solid-js",
  "@angular/core",
] as const;

const SET_INTERVAL_CALLEES = new Set([
  "setInterval",
  "window.setInterval",
  "globalThis.setInterval",
]);

const CLEAR_INTERVAL_CALLEES = new Set([
  "clearInterval",
  "window.clearInterval",
  "globalThis.clearInterval",
]);

const POLLING_CALL_NAMES = new Set([
  "fetch",
  "refetch",
  "poll",
  "reload",
  "mutate",
  "invalidateQueries",
  "sendBeacon",
]);

const NETWORK_ROOTS = new Set(["axios", "got", "ky", "undici"]);

export const PERF_003_REMEDIATION =
  "Store the `setInterval` handle, call `clearInterval(handle)` on cleanup/unmount, and guard async/network polling callbacks with `document.hidden` / `document.visibilityState` or a `visibilitychange` listener.";

function isFrontendFile(relPath: string, parsed: ParsedFile): boolean {
  if (isJsxFile(relPath)) {
    return true;
  }
  if (hasRuntimeImport(parsed, FRONTEND_PACKAGES)) {
    return true;
  }
  let referencesDom = false;
  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (referencesDom) {
        return false;
      }
      if (
        node.type === "Identifier" &&
        (node["name"] === "window" || node["name"] === "document")
      ) {
        const parent = ancestors[ancestors.length - 1];
        if (
          parent !== undefined &&
          parent.type === "MemberExpression" &&
          parent["property"] === node &&
          parent["computed"] !== true
        ) {
          return;
        }
        if (
          parent !== undefined &&
          parent.type === "Property" &&
          parent["key"] === node &&
          parent["computed"] !== true
        ) {
          return;
        }
        referencesDom = true;
        return false;
      }
    },
  });
  return referencesDom;
}

function collectNamedFunctions(parsed: ParsedFile): ReadonlyMap<string, AstNode> {
  const fns = new Map<string, AstNode>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "FunctionDeclaration") {
        const id = node["id"];
        if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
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
    },
  });
  return fns;
}

function hasVisibilityGuard(node: AstNode): boolean {
  let guarded = false;
  walkAst(node, {
    enter(cur) {
      if (guarded) {
        return false;
      }
      if (cur.type === "MemberExpression") {
        const chain = getMemberChain(cur);
        if (chain !== undefined) {
          if (
            chain.length === 2 &&
            chain[0] === "document" &&
            (chain[1] === "hidden" || chain[1] === "visibilityState")
          ) {
            guarded = true;
            return false;
          }
          if (
            chain.length === 3 &&
            chain[0] === "window" &&
            chain[1] === "document" &&
            (chain[2] === "hidden" || chain[2] === "visibilityState")
          ) {
            guarded = true;
            return false;
          }
        }
      } else if (cur.type === "CallExpression") {
        const chain = getMemberChain(cur["callee"]);
        const last = chain !== undefined ? chain[chain.length - 1] : undefined;
        if (last === "addEventListener") {
          const args = cur["arguments"];
          if (
            Array.isArray(args) &&
            args.length > 0 &&
            getStringLiteralValue(args[0]) === "visibilitychange"
          ) {
            guarded = true;
            return false;
          }
        }
      }
    },
  });
  return guarded;
}

function performsAsyncOrNetworkPolling(
  callbackNode: AstNode,
  namedFunctions: ReadonlyMap<string, AstNode>,
  visited: Set<AstNode>,
): boolean {
  if (visited.has(callbackNode)) {
    return false;
  }
  visited.add(callbackNode);

  if (callbackNode["async"] === true) {
    return true;
  }

  let isPolling = false;
  walkAst(callbackNode, {
    enter(cur) {
      if (isPolling) {
        return false;
      }
      if (cur.type === "AwaitExpression") {
        isPolling = true;
        return false;
      }
      if (cur.type === "NewExpression") {
        const chain = getMemberChain(cur["callee"]);
        if (chain !== undefined && chain.length === 1 && chain[0] === "XMLHttpRequest") {
          isPolling = true;
          return false;
        }
      }
      if (cur.type === "CallExpression") {
        const chain = getMemberChain(cur["callee"]);
        if (chain !== undefined && chain.length > 0) {
          const root = chain[0] ?? "";
          const last = chain[chain.length - 1] ?? "";
          if (POLLING_CALL_NAMES.has(last) || NETWORK_ROOTS.has(root)) {
            isPolling = true;
            return false;
          }
          if (chain.length === 1) {
            const target = namedFunctions.get(root);
            if (target !== undefined && performsAsyncOrNetworkPolling(target, namedFunctions, visited)) {
              isPolling = true;
              return false;
            }
          }
        } else {
          const callee = unwrapExpression(cur["callee"]);
          if (callee !== undefined && callee.type === "MemberExpression") {
            const prop =
              callee["computed"] === true
                ? getStringLiteralValue(callee["property"])
                : getPropertyName(callee["property"]);
            if (prop !== undefined && POLLING_CALL_NAMES.has(prop)) {
              isPolling = true;
              return false;
            }
          }
        }
      }
    },
  });

  return isPolling;
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  if (!isFrontendFile(relPath, parsed)) {
    return [];
  }

  let hasClearInterval = false;
  let hasFileVisibilityListener = false;
  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "CallExpression") {
        return;
      }
      const chain = getMemberChain(node["callee"]);
      if (chain === undefined || chain.length === 0) {
        return;
      }
      const full = chain.join(".");
      if (CLEAR_INTERVAL_CALLEES.has(full)) {
        hasClearInterval = true;
      }
      const last = chain[chain.length - 1];
      if (last === "addEventListener") {
        const args = node["arguments"];
        if (
          Array.isArray(args) &&
          args.length > 0 &&
          getStringLiteralValue(args[0]) === "visibilitychange"
        ) {
          hasFileVisibilityListener = true;
        }
      }
    },
  });

  const namedFunctions = collectNamedFunctions(parsed);
  const violations: Violation[] = [];

  const report = (node: AstNode, message: string, fix: string): void => {
    const offset = typeof node.start === "number" ? node.start : 0;
    violations.push({
      code: RULE_CODE,
      severity,
      file: relPath,
      line: lineNumberFromOffset(parsed.lineStarts, offset),
      message,
      fix,
      docsUrl: DOCS_URL,
    });
  };

  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (node.type !== "CallExpression") {
        return;
      }
      const chain = getMemberChain(node["callee"]);
      if (chain === undefined || !SET_INTERVAL_CALLEES.has(chain.join("."))) {
        return;
      }

      const parent = ancestors[ancestors.length - 1];
      const isDiscarded =
        parent !== undefined &&
        (parent.type === "ExpressionStatement" ||
          (parent.type === "UnaryExpression" && parent["operator"] === "void"));

      if (isDiscarded) {
        report(
          node,
          "`setInterval()` return handle is discarded, so it cannot be cleared on cleanup.",
          "Assign the return value to a variable/ref (e.g. `const id = setInterval(...)`) and pass it to `clearInterval(id)` on cleanup.",
        );
      }

      if (!hasClearInterval) {
        report(
          node,
          "`setInterval()` is called without a corresponding `clearInterval()` in this file.",
          "Clear the interval handle via `clearInterval(id)` in your cleanup/unmount handler.",
        );
      }

      const args = node["arguments"];
      if (!Array.isArray(args) || args.length === 0) {
        return;
      }
      const rawCb = unwrapExpression(args[0]);
      const callbackNode =
        rawCb !== undefined && isFunctionNode(rawCb)
          ? rawCb
          : rawCb !== undefined && rawCb.type === "Identifier" && typeof rawCb["name"] === "string"
            ? namedFunctions.get(rawCb["name"])
            : undefined;

      if (
        callbackNode !== undefined &&
        performsAsyncOrNetworkPolling(callbackNode, namedFunctions, new Set()) &&
        !hasVisibilityGuard(callbackNode) &&
        !hasFileVisibilityListener
      ) {
        report(
          node,
          "Async/network `setInterval()` polling lacks a `document.hidden` / `visibilityState` / `visibilitychange` guard.",
          "Skip polling when the tab is hidden (`if (document.hidden) return;`) or pause/resume on `visibilitychange`.",
        );
      }
    },
  });

  return violations;
}

export const perfUnguardedPollingRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "warn",
  title: "Require cleanup and visibility guards for frontend polling intervals",
  description:
    "Frontend-gated (`.tsx`/`.jsx`, UI framework imports, or `window`/`document` usage): always flags discarded `setInterval()` handles or missing `clearInterval()` in the file. Requires a `document.hidden`/`visibilityState`/`visibilitychange` guard only when the interval performs async or network polling.",
  remediation: PERF_003_REMEDIATION,
  configKeys: ["tiers.static", "rules.PERF-003", "ignore"],
  examples: {
    lang: "tsx",
    bad: [
      'import { useEffect } from "react";',
      "",
      "export function StatusPoller() {",
      "  useEffect(() => {",
      '    setInterval(async () => { await fetch("/api/status"); }, 5000);',
      "  }, []);",
      "  return null;",
      "}",
    ].join("\n"),
    good: [
      'import { useEffect } from "react";',
      "",
      "export function StatusPoller() {",
      "  useEffect(() => {",
      "    const id = setInterval(async () => {",
      "      if (document.hidden) return;",
      '      await fetch("/api/status", { signal: AbortSignal.timeout(4000) });',
      "    }, 5000);",
      "    return () => clearInterval(id);",
      "  }, []);",
      "  return null;",
      "}",
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isNonTestCodeFile });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(path.resolve(context.cwd, relPath), relPath);
      if (parsed === null) {
        continue;
      }
      violations.push(...scanFile(parsed, relPath, context.severity));
    }

    return violations;
  },
};
