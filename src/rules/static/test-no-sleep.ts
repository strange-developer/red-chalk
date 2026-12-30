import path from "node:path";
import {
  type AstNode,
  getAstCache,
  getCalleeName,
  getImportedLocalNames,
  getMemberChain,
  getPropertyName,
  isAstNode,
  isFunctionNode,
  lineNumberFromOffset,
  unwrapExpression,
  walkAst,
} from "../../core/ast.ts";
import { isTestFile, resolveTargetFiles } from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const TEST_001_CODE = "TEST-001";
const TEST_001_DOCS_URL = formatRuleDocsUrl(TEST_001_CODE);

const TIMERS_PROMISES_PACKAGES = [
  "timers/promises",
  "node:timers/promises",
] as const;

const REMEDIATION_PROMISE_SLEEP =
  "Replace `new Promise((resolve) => setTimeout(resolve, ...))` with deterministic synchronization (event/promise await, `vi.useFakeTimers()`, or Playwright web-first assertions).";
const REMEDIATION_TIMERS_PROMISES =
  "Remove `timers/promises` `setTimeout(...)` sleeps from tests; await the actual condition, use `vi.useFakeTimers()`, or pass an explicit test harness signal.";
const REMEDIATION_WAIT_FOR_TIMEOUT =
  "Replace `waitForTimeout(...)` with a Playwright web-first assertion (e.g. `expect(locator).toBeVisible()`) or explicit network/state wait.";

function isSetTimeoutCallee(callee: unknown): boolean {
  const chain = getMemberChain(callee);
  if (chain === undefined) {
    return false;
  }
  if (chain.length === 1 && chain[0] === "setTimeout") {
    return true;
  }
  if (
    chain.length === 2 &&
    (chain[0] === "globalThis" || chain[0] === "window" || chain[0] === "timers") &&
    chain[1] === "setTimeout"
  ) {
    return true;
  }
  return false;
}

function isUseFakeTimersCall(node: AstNode): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined || chain.length !== 2) {
    return false;
  }
  return (
    (chain[0] === "vi" || chain[0] === "jest") &&
    chain[1] === "useFakeTimers"
  );
}

function containsUseFakeTimers(root: AstNode): boolean {
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (isUseFakeTimersCall(node)) {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function hasFakeTimersInScope(ancestors: readonly AstNode[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i];
    if (ancestor === undefined) {
      continue;
    }
    if (
      ancestor.type === "Program" ||
      ancestor.type === "BlockStatement"
    ) {
      const body = ancestor["body"];
      if (!Array.isArray(body)) {
        continue;
      }
      for (const stmt of body) {
        if (!isAstNode(stmt)) {
          continue;
        }
        if (stmt.type === "ExpressionStatement") {
          const expr = unwrapExpression(stmt["expression"]);
          if (expr !== undefined && isUseFakeTimersCall(expr)) {
            return true;
          }
          // Check beforeEach(() => vi.useFakeTimers()) / beforeAll(...)
          if (expr !== undefined && expr.type === "CallExpression") {
            const name = getCalleeName(expr);
            if (
              name === "beforeEach" ||
              name === "beforeAll" ||
              name === "vi.beforeEach"
            ) {
              const args = expr["arguments"];
              if (Array.isArray(args) && isAstNode(args[0]) && containsUseFakeTimers(args[0])) {
                return true;
              }
            }
          }
        }
      }
    }
  }
  return false;
}

function getIdentifierParamName(param: unknown): string | undefined {
  const unwrapped = unwrapExpression(param);
  if (
    unwrapped !== undefined &&
    unwrapped.type === "Identifier" &&
    typeof unwrapped["name"] === "string"
  ) {
    return unwrapped["name"];
  }
  return undefined;
}

function callsRejectOrAbort(node: AstNode, rejectName: string | undefined): boolean {
  let found = false;
  walkAst(node, {
    enter(child) {
      if (found) {
        return false;
      }
      if (child.type === "Identifier" && rejectName !== undefined && child["name"] === rejectName) {
        found = true;
        return false;
      }
      if (child.type === "CallExpression") {
        const chain = getMemberChain(child["callee"]);
        if (chain !== undefined) {
          const last = chain[chain.length - 1];
          if (last === "abort" || (rejectName !== undefined && last === rejectName)) {
            found = true;
            return false;
          }
        }
      }
      return undefined;
    },
  });
  return found;
}

function callsResolve(node: AstNode, resolveName: string | undefined): boolean {
  if (resolveName === undefined) {
    return false;
  }
  let found = false;
  walkAst(node, {
    enter(child) {
      if (found) {
        return false;
      }
      if (child.type === "Identifier" && child["name"] === resolveName) {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function isWaitForTimeoutCall(node: AstNode): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(node["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return false;
  }
  if (callee["computed"] === true) {
    return false;
  }
  return getPropertyName(callee["property"]) === "waitForTimeout";
}

const TRANSPARENT_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

function isTimersPromisesSleepCall(
  node: AstNode,
  timersSetTimeoutLocals: ReadonlySet<string>,
  timersNamespaceLocals: ReadonlySet<string>,
  timersDefaultLocals: ReadonlySet<string>,
): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  if (
    timersSetTimeoutLocals.size === 0 &&
    timersNamespaceLocals.size === 0 &&
    timersDefaultLocals.size === 0
  ) {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined) {
    return false;
  }
  return (
    (chain.length === 1 && timersSetTimeoutLocals.has(chain[0] ?? "")) ||
    (chain.length === 2 &&
      (timersNamespaceLocals.has(chain[0] ?? "") ||
        timersDefaultLocals.has(chain[0] ?? "")) &&
      chain[1] === "setTimeout")
  );
}

function isPromiseResolveTimeoutNode(node: AstNode): boolean {
  if (node.type !== "NewExpression" || getCalleeName(node) !== "Promise") {
    return false;
  }
  const args = node["arguments"];
  if (!Array.isArray(args) || !isAstNode(args[0])) {
    return false;
  }
  const executor = unwrapExpression(args[0]);
  if (executor === undefined || !isFunctionNode(executor)) {
    return false;
  }
  const params = executor["params"];
  if (!Array.isArray(params)) {
    return false;
  }
  const resolveName = getIdentifierParamName(params[0]);
  const rejectName = getIdentifierParamName(params[1]);
  if (resolveName === undefined) {
    return false;
  }
  let matched = false;
  walkAst(executor["body"], {
    enter(inner) {
      if (matched) {
        return false;
      }
      if (inner.type !== "CallExpression" || !isSetTimeoutCallee(inner["callee"])) {
        return undefined;
      }
      const timerArgs = inner["arguments"];
      if (!Array.isArray(timerArgs) || !isAstNode(timerArgs[0])) {
        return false;
      }
      const firstArg = unwrapExpression(timerArgs[0]);
      if (firstArg === undefined) {
        return false;
      }
      if (callsResolve(firstArg, resolveName) && !callsRejectOrAbort(firstArg, rejectName)) {
        matched = true;
      }
      return false;
    },
  });
  return matched;
}

function isInsidePromiseRaceTimeoutCap(
  targetNode: AstNode,
  ancestors: readonly AstNode[],
  timersSetTimeoutLocals: ReadonlySet<string>,
  timersNamespaceLocals: ReadonlySet<string>,
  timersDefaultLocals: ReadonlySet<string>,
): boolean {
  let child: AstNode = targetNode;
  let arrIdx = -1;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc === undefined) {
      break;
    }
    if (TRANSPARENT_WRAPPERS.has(anc.type)) {
      child = anc;
      continue;
    }
    if (anc.type === "ArrayExpression") {
      arrIdx = i;
    }
    break;
  }
  if (arrIdx < 1) {
    return false;
  }
  const arrNode = ancestors[arrIdx];
  if (arrNode === undefined) {
    return false;
  }
  let callNode: AstNode | undefined;
  let callArgChild: AstNode = arrNode;
  for (let i = arrIdx - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc === undefined) {
      break;
    }
    if (TRANSPARENT_WRAPPERS.has(anc.type)) {
      callArgChild = anc;
      continue;
    }
    if (anc.type === "CallExpression") {
      callNode = anc;
    }
    break;
  }
  if (callNode === undefined) {
    return false;
  }
  const chain = getMemberChain(callNode["callee"]);
  const isPromiseRace =
    chain !== undefined &&
    ((chain.length === 2 && chain[0] === "Promise" && chain[1] === "race") ||
      (chain.length === 3 &&
        chain[0] === "globalThis" &&
        chain[1] === "Promise" &&
        chain[2] === "race"));
  if (!isPromiseRace) {
    return false;
  }
  const callArgs = callNode["arguments"];
  if (!Array.isArray(callArgs) || callArgs[0] !== callArgChild) {
    return false;
  }
  const elements = arrNode["elements"];
  if (!Array.isArray(elements) || elements.length < 2) {
    return false;
  }
  return elements.some((el) => {
    if (el === null || el === child || !isAstNode(el)) {
      return false;
    }
    const unwrapped = unwrapExpression(el);
    if (unwrapped === undefined) {
      return false;
    }
    return (
      !isPromiseResolveTimeoutNode(unwrapped) &&
      !isTimersPromisesSleepCall(
        unwrapped,
        timersSetTimeoutLocals,
        timersNamespaceLocals,
        timersDefaultLocals,
      )
    );
  });
}

function containsDirectLoopExit(root: unknown): boolean {
  if (!isAstNode(root)) {
    return false;
  }
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (
        node !== root &&
        (isFunctionNode(node) ||
          node.type === "WhileStatement" ||
          node.type === "DoWhileStatement" ||
          node.type === "ForStatement" ||
          node.type === "ForInStatement" ||
          node.type === "ForOfStatement" ||
          node.type === "SwitchStatement")
      ) {
        return false;
      }
      if (node.type === "ReturnStatement" || node.type === "BreakStatement") {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function isStaticFalsyLiteral(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined || expr.type !== "Literal") {
    return false;
  }
  const value = expr["value"];
  return value === false || value === 0 || value === "" || value === null;
}

function loopBodyHasConditionalEarlyExit(body: unknown): boolean {
  if (!isAstNode(body)) {
    return false;
  }
  let found = false;
  walkAst(body, {
    enter(node) {
      if (found) {
        return false;
      }
      if (
        node !== body &&
        (isFunctionNode(node) ||
          node.type === "WhileStatement" ||
          node.type === "DoWhileStatement" ||
          node.type === "ForStatement" ||
          node.type === "ForInStatement" ||
          node.type === "ForOfStatement")
      ) {
        return false;
      }
      if (node.type === "IfStatement") {
        if (
          !isStaticFalsyLiteral(node["test"]) &&
          (containsDirectLoopExit(node["consequent"]) ||
            containsDirectLoopExit(node["alternate"]))
        ) {
          found = true;
          return false;
        }
      } else if (
        node.type === "TryStatement" &&
        node["handler"] !== null &&
        node["handler"] !== undefined &&
        containsDirectLoopExit(node["block"])
      ) {
        found = true;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

function isInsidePollingLoop(ancestors: readonly AstNode[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc === undefined) {
      continue;
    }
    if (isFunctionNode(anc)) {
      return false;
    }
    if (
      anc.type === "WhileStatement" ||
      anc.type === "DoWhileStatement" ||
      anc.type === "ForStatement"
    ) {
      if (loopBodyHasConditionalEarlyExit(anc["body"])) {
        return true;
      }
    }
  }
  return false;
}

function isInsideRejectOrAbortCallback(ancestors: readonly AstNode[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i];
    if (ancestor === undefined) {
      continue;
    }
    if (ancestor.type === "NewExpression" && getCalleeName(ancestor) === "Promise") {
      const args = ancestor["arguments"];
      if (!Array.isArray(args) || !isAstNode(args[0])) {
        continue;
      }
      const executor = unwrapExpression(args[0]);
      if (executor === undefined || !isFunctionNode(executor)) {
        continue;
      }
      const params = executor["params"];
      if (!Array.isArray(params)) {
        continue;
      }
      const resolveName = getIdentifierParamName(params[0]);
      const rejectName = getIdentifierParamName(params[1]);
      if (callsRejectOrAbort(executor, rejectName) && !callsResolve(executor, resolveName)) {
        return true;
      }
    }
  }
  return false;
}

export function scanTestNoSleepFile(
  absPath: string,
  relPath: string,
  context: RuleContext,
  severity: Severity,
): readonly Violation[] {
  const parsed = getAstCache(context).parseFile(absPath, relPath);
  if (parsed === null) {
    return [];
  }

  const timersSetTimeoutLocals = getImportedLocalNames(
    parsed,
    TIMERS_PROMISES_PACKAGES,
    "setTimeout",
  );
  const timersNamespaceLocals = getImportedLocalNames(
    parsed,
    TIMERS_PROMISES_PACKAGES,
    "*",
  );
  const timersDefaultLocals = getImportedLocalNames(
    parsed,
    TIMERS_PROMISES_PACKAGES,
    "default",
  );

  const violations: Violation[] = [];
  const reportedOffsets = new Set<number>();

  const addViolation = (offset: number, message: string, fix: string): void => {
    if (reportedOffsets.has(offset)) {
      return;
    }
    reportedOffsets.add(offset);
    violations.push({
      code: TEST_001_CODE,
      severity,
      file: relPath,
      line: lineNumberFromOffset(parsed.lineStarts, offset),
      message,
      fix,
      docsUrl: TEST_001_DOCS_URL,
    });
  };

  walkAst(parsed.program, {
    enter(node, ancestors) {
      // 1. new Promise((resolve, ...) => setTimeout(resolve, ...))
      if (node.type === "NewExpression" && getCalleeName(node) === "Promise") {
        if (
          hasFakeTimersInScope(ancestors) ||
          isInsidePollingLoop(ancestors) ||
          isInsidePromiseRaceTimeoutCap(
            node,
            ancestors,
            timersSetTimeoutLocals,
            timersNamespaceLocals,
            timersDefaultLocals,
          )
        ) {
          return undefined;
        }
        const args = node["arguments"];
        if (!Array.isArray(args) || !isAstNode(args[0])) {
          return undefined;
        }
        const executor = unwrapExpression(args[0]);
        if (executor === undefined || !isFunctionNode(executor)) {
          return undefined;
        }
        const params = executor["params"];
        if (!Array.isArray(params)) {
          return undefined;
        }
        const resolveName = getIdentifierParamName(params[0]);
        const rejectName = getIdentifierParamName(params[1]);
        if (resolveName === undefined) {
          return undefined;
        }

        walkAst(executor["body"], {
          enter(inner) {
            if (inner.type !== "CallExpression") {
              return undefined;
            }
            if (!isSetTimeoutCallee(inner["callee"])) {
              return undefined;
            }
            const timerArgs = inner["arguments"];
            if (!Array.isArray(timerArgs) || !isAstNode(timerArgs[0])) {
              return undefined;
            }
            const firstArg = unwrapExpression(timerArgs[0]);
            if (firstArg === undefined) {
              return undefined;
            }
            const isRejectOrAbort = callsRejectOrAbort(firstArg, rejectName);
            const isResolve = callsResolve(firstArg, resolveName);
            if (isResolve && !isRejectOrAbort) {
              const offset = typeof inner.start === "number" ? inner.start : (node.start ?? 0);
              addViolation(
                offset,
                "Disallowed fixed sleep `new Promise(... => setTimeout(resolve, ...))` in test file.",
                REMEDIATION_PROMISE_SLEEP,
              );
            }
            return false;
          },
        });
        return undefined;
      }

      // 2. timers/promises setTimeout(...)
      if (node.type === "CallExpression") {
        if (isWaitForTimeoutCall(node)) {
          if (!hasFakeTimersInScope(ancestors)) {
            addViolation(
              typeof node.start === "number" ? node.start : 0,
              "Disallowed Playwright `waitForTimeout(...)` call in test file.",
              REMEDIATION_WAIT_FOR_TIMEOUT,
            );
          }
          return undefined;
        }

        if (
          isTimersPromisesSleepCall(
            node,
            timersSetTimeoutLocals,
            timersNamespaceLocals,
            timersDefaultLocals,
          ) &&
          !hasFakeTimersInScope(ancestors) &&
          !isInsideRejectOrAbortCallback(ancestors) &&
          !isInsidePollingLoop(ancestors) &&
          !isInsidePromiseRaceTimeoutCap(
            node,
            ancestors,
            timersSetTimeoutLocals,
            timersNamespaceLocals,
            timersDefaultLocals,
          )
        ) {
          addViolation(
            typeof node.start === "number" ? node.start : 0,
            "Disallowed `timers/promises` `setTimeout(...)` sleep in test file.",
            REMEDIATION_TIMERS_PROMISES,
          );
        }
      }

      return undefined;
    },
  });

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const testNoSleepRule: Rule = {
  code: TEST_001_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow fixed sleeps in tests",
  description:
    "Flags `new Promise((resolve) => setTimeout(resolve, ...))`, `timers/promises` `setTimeout(...)`, and Playwright `waitForTimeout(...)` inside test files. Exempts `vi.useFakeTimers()`, reject/abort timeout harnesses, `Promise.race([...])` timeout caps, and condition-polling loops with conditional early exits.",
  remediation:
    "Replace fixed sleeps with deterministic awaits, fake timers (`vi.useFakeTimers()`), or Playwright web-first assertions.",
  configKeys: ["tiers.static", "rules.TEST-001", "ignore"],
  examples: {
    bad: [
      'import { setTimeout as sleep } from "node:timers/promises";',
      "",
      'it("waits for save", async () => {',
      "  await new Promise((r) => setTimeout(r, 200));",
      "  await sleep(100);",
      "  await page.waitForTimeout(500);",
      "});",
    ].join("\n"),
    good: [
      'it("waits deterministically", async () => {',
      "  await expect(page.getByText('Saved')).toBeVisible();",
      "});",
      "",
      'it("supports fake timers", () => {',
      "  vi.useFakeTimers();",
      "  const p = new Promise((r) => setTimeout(r, 500));",
      "  vi.advanceTimersByTime(500);",
      "  return p;",
      "});",
    ].join("\n"),
  },
  docsUrl: TEST_001_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isTestFile });
    const violations: Violation[] = [];
    for (const relPath of files) {
      const absPath = path.resolve(context.cwd, relPath);
      violations.push(...scanTestNoSleepFile(absPath, relPath, context, context.severity));
    }
    return violations;
  },
};
