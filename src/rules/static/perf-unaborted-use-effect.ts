import path from "node:path";
import {
  getAstCache,
  getImportedLocalNames,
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
import {
  isJsxFile,
  isNonTestCodeFile,
  resolveTargetFiles,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const RULE_CODE = "PERF-007";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const REACT_PACKAGES = ["react"] as const;
const AXIOS_PACKAGES = ["axios"] as const;

const STATE_SETTER_NAME_PATTERN = /^set[A-Z][A-Za-z0-9_$]*$/;
const DISPATCH_NAME_PATTERN = /^dispatch(?:[A-Z][A-Za-z0-9_$]*)?$/;

const IGNORED_SETTER_NAMES = new Set([
  "setTimeout",
  "setInterval",
  "setImmediate",
  "setPrototypeOf",
]);

const IGNORED_DISPATCH_NAMES = new Set(["dispatchEvent"]);

const FETCH_CALLEES = new Set([
  "fetch",
  "window.fetch",
  "globalThis.fetch",
  "self.fetch",
]);

const PROMISE_CHAIN_METHODS = new Set(["then", "catch", "finally"]);

export const PERF_007_REMEDIATION =
  "Return a cleanup function from `useEffect` that aborts in-flight requests (`const controller = new AbortController(); ... return () => controller.abort();`) or guards post-await state updates with an `ignore`/`cancelled` flag cleared in cleanup.";

function isStateSetterOrDispatchName(name: string): boolean {
  if (
    STATE_SETTER_NAME_PATTERN.test(name) &&
    !IGNORED_SETTER_NAMES.has(name)
  ) {
    return true;
  }
  if (
    DISPATCH_NAME_PATTERN.test(name) &&
    !IGNORED_DISPATCH_NAMES.has(name)
  ) {
    return true;
  }
  return false;
}

function isStateSetterOrDispatchCall(node: AstNode): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  if (chain.length === 1) {
    const first = chain[0];
    return first !== undefined && isStateSetterOrDispatchName(first);
  }
  const last = chain[chain.length - 1];
  return last === "setState" || last === "dispatch";
}

function isNullishReturnExpr(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return true;
  }
  if (expr.type === "Literal" && expr["value"] === null) {
    return true;
  }
  if (expr.type === "Identifier" && expr["name"] === "undefined") {
    return true;
  }
  if (expr.type === "UnaryExpression" && expr["operator"] === "void") {
    return true;
  }
  return false;
}

function callbackReturnsCleanup(callbackNode: AstNode): boolean {
  const body = callbackNode["body"];
  if (!isAstNode(body)) {
    return false;
  }

  // Expression-bodied arrow function: `useEffect(() => () => controller.abort(), [])`
  if (body.type !== "BlockStatement") {
    const expr = unwrapExpression(body);
    if (expr === undefined || isNullishReturnExpr(expr)) {
      return false;
    }
    return isFunctionNode(expr);
  }

  let hasCleanup = false;
  walkAst(body, {
    enter(node) {
      if (hasCleanup) {
        return false;
      }
      if (node !== body && isFunctionNode(node)) {
        return false;
      }
      if (node.type === "ReturnStatement") {
        const arg = node["argument"];
        if (arg !== null && arg !== undefined && !isNullishReturnExpr(arg)) {
          hasCleanup = true;
          return false;
        }
      }
    },
  });

  return hasCleanup;
}

function isAsyncCallNode(
  node: AstNode,
  axiosNames: ReadonlySet<string>,
): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain !== undefined && chain.length > 0) {
    const full = chain.join(".");
    if (FETCH_CALLEES.has(full)) {
      return true;
    }
    const root = chain[0];
    if (root !== undefined && (root === "axios" || axiosNames.has(root))) {
      return true;
    }
    const last = chain[chain.length - 1];
    if (last === "then") {
      return true;
    }
  } else {
    const callee = unwrapExpression(node["callee"]);
    if (callee !== undefined && callee.type === "MemberExpression") {
      const prop =
        callee["computed"] === true
          ? getStringLiteralValue(callee["property"])
          : getPropertyName(callee["property"]);
      if (prop === "then") {
        return true;
      }
    }
  }
  return false;
}

function hasAsyncOperation(
  root: AstNode,
  axiosNames: ReadonlySet<string>,
  namedFunctions: ReadonlyMap<string, AstNode>,
  visited: Set<AstNode>,
): boolean {
  if (visited.has(root)) {
    return false;
  }
  visited.add(root);

  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node.type === "AwaitExpression") {
        found = true;
        return false;
      }
      if (node.type === "ForOfStatement" && node["await"] === true) {
        found = true;
        return false;
      }
      if (isAsyncCallNode(node, axiosNames)) {
        found = true;
        return false;
      }
      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain !== undefined && chain.length === 1 && chain[0] !== undefined) {
          const target = namedFunctions.get(chain[0]);
          if (
            target !== undefined &&
            hasAsyncOperation(target, axiosNames, namedFunctions, visited)
          ) {
            found = true;
            return false;
          }
        }
      }
    },
  });

  return found;
}

function containsAwaitInSameFunction(root: unknown): boolean {
  if (!isAstNode(root)) {
    return false;
  }
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node !== root && isFunctionNode(node)) {
        return false;
      }
      if (node.type === "AwaitExpression") {
        found = true;
        return false;
      }
      if (node.type === "ForOfStatement" && node["await"] === true) {
        found = true;
        return false;
      }
    },
  });
  return found;
}

function containsStateSetterInSubtree(root: unknown): boolean {
  if (!isAstNode(root)) {
    return false;
  }
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (isStateSetterOrDispatchCall(node)) {
        found = true;
        return false;
      }
    },
  });
  return found;
}

function containsSetterWithAwaitedArg(root: unknown): boolean {
  if (!isAstNode(root)) {
    return false;
  }
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node !== root && isFunctionNode(node)) {
        return false;
      }
      if (isStateSetterOrDispatchCall(node)) {
        const args = node["arguments"];
        if (
          Array.isArray(args) &&
          args.some((arg) => containsAwaitInSameFunction(arg))
        ) {
          found = true;
          return false;
        }
      }
    },
  });
  return found;
}

interface AwaitScanResult {
  readonly sawAwait: boolean;
  readonly setterAfterAwait: boolean;
}

function scanStatementsAfterAwait(
  stmts: readonly unknown[],
  initialAfterAwait: boolean,
): AwaitScanResult {
  let afterAwait = initialAfterAwait;

  for (const rawStmt of stmts) {
    if (!isAstNode(rawStmt)) {
      continue;
    }
    const res = scanStatementAfterAwait(rawStmt, afterAwait);
    if (res.setterAfterAwait) {
      return { sawAwait: true, setterAfterAwait: true };
    }
    if (res.sawAwait) {
      afterAwait = true;
    }
  }

  return { sawAwait: afterAwait, setterAfterAwait: false };
}

function scanStatementAfterAwait(
  stmt: AstNode,
  afterAwait: boolean,
): AwaitScanResult {
  if (afterAwait) {
    if (containsStateSetterInSubtree(stmt)) {
      return { sawAwait: true, setterAfterAwait: true };
    }
    return { sawAwait: true, setterAfterAwait: false };
  }

  if (stmt.type === "BlockStatement") {
    const body = stmt["body"];
    return Array.isArray(body)
      ? scanStatementsAfterAwait(body, false)
      : { sawAwait: false, setterAfterAwait: false };
  }

  if (stmt.type === "TryStatement") {
    const block = stmt["block"];
    const handler = stmt["handler"];
    const finalizer = stmt["finalizer"];

    const blockRes = isAstNode(block)
      ? scanStatementAfterAwait(block, false)
      : { sawAwait: false, setterAfterAwait: false };
    if (blockRes.setterAfterAwait) {
      return blockRes;
    }

    let sawAwait = blockRes.sawAwait;
    if (isAstNode(handler) && isAstNode(handler["body"])) {
      const catchRes = scanStatementAfterAwait(handler["body"], blockRes.sawAwait);
      if (catchRes.setterAfterAwait) {
        return catchRes;
      }
      if (catchRes.sawAwait) {
        sawAwait = true;
      }
    }
    if (isAstNode(finalizer)) {
      const finallyRes = scanStatementAfterAwait(finalizer, sawAwait);
      if (finallyRes.setterAfterAwait) {
        return finallyRes;
      }
      if (finallyRes.sawAwait) {
        sawAwait = true;
      }
    }
    return { sawAwait, setterAfterAwait: false };
  }

  if (stmt.type === "IfStatement") {
    const testHasAwait = containsAwaitInSameFunction(stmt["test"]);
    const consequent = stmt["consequent"];
    const alternate = stmt["alternate"];

    const consRes = isAstNode(consequent)
      ? scanStatementAfterAwait(consequent, testHasAwait)
      : { sawAwait: testHasAwait, setterAfterAwait: false };
    if (consRes.setterAfterAwait) {
      return consRes;
    }

    const altRes = isAstNode(alternate)
      ? scanStatementAfterAwait(alternate, testHasAwait)
      : { sawAwait: testHasAwait, setterAfterAwait: false };
    if (altRes.setterAfterAwait) {
      return altRes;
    }

    return {
      sawAwait: testHasAwait || consRes.sawAwait || altRes.sawAwait,
      setterAfterAwait: false,
    };
  }

  if (
    stmt.type === "ForStatement" ||
    stmt.type === "ForInStatement" ||
    stmt.type === "ForOfStatement" ||
    stmt.type === "WhileStatement" ||
    stmt.type === "DoWhileStatement"
  ) {
    const isForAwait = stmt.type === "ForOfStatement" && stmt["await"] === true;
    const loopBody = stmt["body"];
    const loopHasAwait = isForAwait || containsAwaitInSameFunction(stmt);
    if (loopHasAwait && isAstNode(loopBody)) {
      if (containsStateSetterInSubtree(loopBody)) {
        return { sawAwait: true, setterAfterAwait: true };
      }
    }
    return { sawAwait: loopHasAwait, setterAfterAwait: false };
  }

  if (containsSetterWithAwaitedArg(stmt)) {
    return { sawAwait: true, setterAfterAwait: true };
  }

  const stmtHasAwait = containsAwaitInSameFunction(stmt);
  return { sawAwait: stmtHasAwait, setterAfterAwait: false };
}

function hasSetterAfterAsyncBoundary(
  root: AstNode,
  namedFunctions: ReadonlyMap<string, AstNode>,
  visited: Set<AstNode>,
): boolean {
  if (visited.has(root)) {
    return false;
  }
  visited.add(root);

  // 1. If `root` itself is an async function, check statements after `await`.
  if (isFunctionNode(root) && root["async"] === true) {
    const body = root["body"];
    if (isAstNode(body)) {
      if (body.type === "BlockStatement") {
        const res = scanStatementAfterAwait(body, false);
        if (res.setterAfterAwait) {
          return true;
        }
      } else if (containsSetterWithAwaitedArg(body)) {
        return true;
      }
    }
  }

  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }

      // 2. Promise chains: `.then(cb)`, `.catch(cb)`, `.finally(cb)`
      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node["callee"]);
        if (callee !== undefined && callee.type === "MemberExpression") {
          const prop =
            callee["computed"] === true
              ? getStringLiteralValue(callee["property"])
              : getPropertyName(callee["property"]);
          if (prop !== undefined && PROMISE_CHAIN_METHODS.has(prop)) {
            const args = Array.isArray(node["arguments"])
              ? node["arguments"]
              : [];
            for (const arg of args) {
              const argExpr = unwrapExpression(arg);
              if (argExpr === undefined) {
                continue;
              }
              if (
                argExpr.type === "Identifier" &&
                typeof argExpr["name"] === "string" &&
                isStateSetterOrDispatchName(argExpr["name"])
              ) {
                found = true;
                return false;
              }
              if (isFunctionNode(argExpr)) {
                if (containsStateSetterInSubtree(argExpr)) {
                  found = true;
                  return false;
                }
              }
            }
          }
        }

        // Follow calls to local named async/helper functions declared in the same file.
        const chain = getMemberChain(node["callee"]);
        if (chain !== undefined && chain.length === 1 && chain[0] !== undefined) {
          const target = namedFunctions.get(chain[0]);
          if (
            target !== undefined &&
            hasSetterAfterAsyncBoundary(target, namedFunctions, visited)
          ) {
            found = true;
            return false;
          }
        }
      }

      // 3. Nested async functions (IIFEs or inner async helpers) inside `useEffect`.
      if (node !== root && isFunctionNode(node) && node["async"] === true) {
        const body = node["body"];
        if (isAstNode(body)) {
          if (body.type === "BlockStatement") {
            const res = scanStatementAfterAwait(body, false);
            if (res.setterAfterAwait) {
              found = true;
              return false;
            }
          } else if (containsSetterWithAwaitedArg(body)) {
            found = true;
            return false;
          }
        }
      }
    },
  });

  return found;
}

function collectNamedLocalFunctions(
  parsed: ParsedFile,
): ReadonlyMap<string, AstNode> {
  const fns = new Map<string, AstNode>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "FunctionDeclaration") {
        const id = node["id"];
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string"
        ) {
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

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const isReactImported = hasRuntimeImport(parsed, REACT_PACKAGES);
  if (!isJsxFile(relPath) && !isReactImported) {
    return [];
  }

  const useEffectLocals = new Set<string>(["useEffect"]);
  const reactNamespaces = new Set<string>(["React"]);
  if (isReactImported) {
    for (const local of getImportedLocalNames(parsed, REACT_PACKAGES, "useEffect")) {
      useEffectLocals.add(local);
    }
    for (const local of getImportedLocalNames(parsed, REACT_PACKAGES, "default")) {
      reactNamespaces.add(local);
    }
    for (const local of getImportedLocalNames(parsed, REACT_PACKAGES, "*")) {
      reactNamespaces.add(local);
    }
  }

  const axiosNames = hasRuntimeImport(parsed, AXIOS_PACKAGES)
    ? getImportedLocalNames(parsed, AXIOS_PACKAGES)
    : new Set<string>();
  const namedFunctions = collectNamedLocalFunctions(parsed);

  const violations: Violation[] = [];

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "CallExpression") {
        return;
      }

      const chain = getMemberChain(node["callee"]);
      if (chain === undefined) {
        return;
      }
      const isUseEffectCall =
        (chain.length === 1 &&
          chain[0] !== undefined &&
          useEffectLocals.has(chain[0])) ||
        (chain.length === 2 &&
          chain[0] !== undefined &&
          reactNamespaces.has(chain[0]) &&
          chain[1] === "useEffect");
      if (!isUseEffectCall) {
        return;
      }

      const args = node["arguments"];
      if (!Array.isArray(args) || args.length === 0) {
        return;
      }

      let callback = unwrapExpression(args[0]);
      if (
        callback !== undefined &&
        callback.type === "Identifier" &&
        typeof callback["name"] === "string"
      ) {
        callback = namedFunctions.get(callback["name"]);
      }
      if (callback === undefined || !isFunctionNode(callback)) {
        return;
      }

      if (callbackReturnsCleanup(callback)) {
        return;
      }

      if (
        !hasAsyncOperation(callback, axiosNames, namedFunctions, new Set())
      ) {
        return;
      }

      if (
        !hasSetterAfterAsyncBoundary(callback, namedFunctions, new Set())
      ) {
        return;
      }

      const offset = typeof node.start === "number" ? node.start : 0;
      const line = lineNumberFromOffset(parsed.lineStarts, offset);

      violations.push({
        code: RULE_CODE,
        severity,
        file: relPath,
        line,
        message:
          "`useEffect` performs an async request and updates React state after the async boundary without returning a cleanup/abort function.",
        fix: "Create an `AbortController` (or a `cancelled` flag) inside `useEffect`, pass `controller.signal` to the request, and return `() => controller.abort()` so stale responses cannot overwrite state after unmount or dependency change.",
        docsUrl: DOCS_URL,
      });
    },
  });

  return violations;
}

export const perfUnabortedUseEffectRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "warn",
  title: "Require cleanup/abort on async `useEffect` state updates",
  description:
    "Flags React `useEffect` callbacks that perform an async operation (`fetch`, `axios`, `await`, or `.then(...)`) and call a state setter or `dispatch` after the async boundary without returning a cleanup function.",
  remediation: PERF_007_REMEDIATION,
  configKeys: ["tiers.static", "rules.PERF-007", "ignore"],
  examples: {
    lang: "tsx",
    bad: [
      'import { useEffect, useState } from "react";',
      "",
      "export function UserProfile({ id }: { id: string }) {",
      "  const [user, setUser] = useState(null);",
      "  useEffect(() => {",
      "    fetch(`/api/users/${id}`)",
      "      .then((res) => res.json())",
      "      .then((data) => setUser(data));",
      "  }, [id]);",
      "  return <div>{String(user)}</div>;",
      "}",
    ].join("\n"),
    good: [
      'import { useEffect, useState } from "react";',
      "",
      "export function UserProfile({ id }: { id: string }) {",
      "  const [user, setUser] = useState(null);",
      "  useEffect(() => {",
      "    const controller = new AbortController();",
      "    fetch(`/api/users/${id}`, { signal: controller.signal })",
      "      .then((res) => res.json())",
      "      .then((data) => setUser(data));",
      "    return () => controller.abort();",
      "  }, [id]);",
      "  return <div>{String(user)}</div>;",
      "}",
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
    });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(
        path.resolve(context.cwd, relPath),
        relPath,
      );
      if (parsed === null) {
        continue;
      }
      violations.push(...checkParsedFile(parsed, relPath, context.severity));
    }

    return violations;
  },
};
