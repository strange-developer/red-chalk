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
import { isNonTestCodeFile, resolveTargetFiles } from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const RULE_CODE = "REL-003";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const TX_METHOD_NAMES = new Set(["$transaction", "transaction"]);
const POST_COMMIT_METHOD_NAMES = new Set(["afterCommit", "onCommit"]);
const IMMEDIATE_CALLBACK_METHODS = new Set([
  "map",
  "forEach",
  "filter",
  "flatMap",
  "reduce",
  "reduceRight",
  "some",
  "every",
  "find",
  "findIndex",
  "then",
  "catch",
  "finally",
]);

const FETCH_CALLEES = new Set([
  "fetch",
  "globalThis.fetch",
  "window.fetch",
  "self.fetch",
]);
const SDK_ROOTS = new Set(["stripe", "openai", "anthropic"]);
const BEGIN_PATTERN = /^\s*(?:BEGIN(?:\s+(?:WORK|TRANSACTION))?|START\s+TRANSACTION)\s*;?\s*$/i;
const END_TX_PATTERN = /^\s*(?:COMMIT|ROLLBACK|END(?:\s+(?:WORK|TRANSACTION))?)\s*;?\s*$/i;

export const REL_003_REMEDIATION =
  "Move external network I/O (HTTP requests, email sending, third-party SDK calls) outside database transactions. Run it before the transaction, after commit, or inside an `afterCommit`/`onCommit` callback (or enqueue an outbox job inside the transaction).";

interface IoImports {
  readonly axiosNames: ReadonlySet<string>;
  readonly gotNames: ReadonlySet<string>;
  readonly kyNames: ReadonlySet<string>;
  readonly undiciObjs: ReadonlySet<string>;
  readonly undiciFns: ReadonlySet<string>;
  readonly sdkNames: ReadonlySet<string>;
}

function collectIoImports(parsed: ParsedFile): IoImports {
  return {
    axiosNames: hasRuntimeImport(parsed, ["axios"])
      ? getImportedLocalNames(parsed, ["axios"])
      : new Set(),
    gotNames: hasRuntimeImport(parsed, ["got"])
      ? getImportedLocalNames(parsed, ["got"])
      : new Set(),
    kyNames: hasRuntimeImport(parsed, ["ky"])
      ? getImportedLocalNames(parsed, ["ky"])
      : new Set(),
    undiciObjs: hasRuntimeImport(parsed, ["undici"])
      ? new Set([
          ...getImportedLocalNames(parsed, ["undici"], "*"),
          ...getImportedLocalNames(parsed, ["undici"], "default"),
        ])
      : new Set(),
    undiciFns: hasRuntimeImport(parsed, ["undici"])
      ? new Set([
          ...getImportedLocalNames(parsed, ["undici"], "request"),
          ...getImportedLocalNames(parsed, ["undici"], "fetch"),
          ...getImportedLocalNames(parsed, ["undici"], "stream"),
        ])
      : new Set(),
    sdkNames: new Set([
      ...(hasRuntimeImport(parsed, ["stripe"]) ? getImportedLocalNames(parsed, ["stripe"]) : []),
      ...(hasRuntimeImport(parsed, ["openai"]) ? getImportedLocalNames(parsed, ["openai"]) : []),
      ...(hasRuntimeImport(parsed, ["@anthropic-ai/sdk"])
        ? getImportedLocalNames(parsed, ["@anthropic-ai/sdk"])
        : []),
    ]),
  };
}

function getMemberPropertyName(callee: unknown): string | undefined {
  const expr = unwrapExpression(callee);
  if (expr === undefined || expr.type !== "MemberExpression") {
    return undefined;
  }
  return expr["computed"] === true
    ? getStringLiteralValue(expr["property"])
    : getPropertyName(expr["property"]);
}

function getNetworkIoLabel(node: AstNode, imports: IoImports): string | undefined {
  if (node.type !== "CallExpression") {
    return undefined;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined || chain.length === 0) {
    const lastProp = getMemberPropertyName(node["callee"]);
    return lastProp === "sendMail" ? "sendMail" : undefined;
  }
  const full = chain.join(".");
  const root = chain[0] ?? "";
  const second = chain[1];
  const last = chain[chain.length - 1] ?? "";

  if (FETCH_CALLEES.has(full)) {
    return full;
  }
  if (root === "axios" || imports.axiosNames.has(root)) {
    return full;
  }
  if (root === "got" || imports.gotNames.has(root)) {
    return full;
  }
  if (root === "ky" || imports.kyNames.has(root)) {
    return full;
  }
  if (
    (chain.length === 1 && imports.undiciFns.has(root)) ||
    (chain.length === 2 &&
      (root === "undici" || imports.undiciObjs.has(root)) &&
      (second === "request" || second === "fetch" || second === "stream"))
  ) {
    return full;
  }
  if (
    chain.length === 2 &&
    (root === "http" || root === "https") &&
    (second === "request" || second === "get")
  ) {
    return full;
  }
  if (last === "sendMail") {
    return full;
  }
  if (
    chain.length >= 2 &&
    (SDK_ROOTS.has(root) ||
      imports.sdkNames.has(root) ||
      (root === "this" && second !== undefined && SDK_ROOTS.has(second)))
  ) {
    return full;
  }
  return undefined;
}

function isPostCommitCall(node: AstNode): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const last = getMemberPropertyName(node["callee"]);
  return last !== undefined && POST_COMMIT_METHOD_NAMES.has(last);
}

function isImmediatelyInvokedNestedFunction(
  fnNode: AstNode,
  parent: AstNode | undefined,
): boolean {
  if (parent === undefined || parent.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(parent["callee"]);
  if (callee === fnNode) {
    return true;
  }
  const args = parent["arguments"];
  if (!Array.isArray(args) || args[0] !== fnNode) {
    return false;
  }
  const method = getMemberPropertyName(parent["callee"]);
  return method !== undefined && IMMEDIATE_CALLBACK_METHODS.has(method);
}

function extractSqlFromQueryCall(node: AstNode): string | undefined {
  if (node.type === "CallExpression") {
    const last = getMemberPropertyName(node["callee"]);
    if (last !== "query" && last !== "execute" && last !== "exec" && last !== "unsafe" && last !== "raw") {
      return undefined;
    }
    const args = node["arguments"];
    if (!Array.isArray(args) || args.length === 0) {
      return undefined;
    }
    return getStringLiteralValue(args[0]);
  }
  if (node.type === "TaggedTemplateExpression") {
    const tagChain = getMemberChain(node["tag"]);
    const last =
      tagChain !== undefined
        ? tagChain[tagChain.length - 1]
        : getMemberPropertyName(node["tag"]);
    if (last !== "sql" && last !== "raw" && last !== "query") {
      return undefined;
    }
    return getStringLiteralValue(node["quasi"]);
  }
  return undefined;
}

function getStatementSql(stmt: AstNode): string | undefined {
  if (stmt.type !== "ExpressionStatement") {
    return undefined;
  }
  let expr = unwrapExpression(stmt["expression"]);
  if (expr !== undefined && expr.type === "AwaitExpression") {
    expr = unwrapExpression(expr["argument"]);
  }
  if (expr === undefined) {
    return undefined;
  }
  return extractSqlFromQueryCall(expr);
}

function scanSubtreeForIo(
  root: AstNode,
  imports: IoImports,
  reported: Set<number>,
  report: (node: AstNode, ioLabel: string) => void,
): void {
  walkAst(root, {
    enter(node, ancestors) {
      if (node !== root) {
        if (isPostCommitCall(node)) {
          return false;
        }
        if (isFunctionNode(node)) {
          const parent = ancestors[ancestors.length - 1];
          if (!isImmediatelyInvokedNestedFunction(node, parent)) {
            return false;
          }
        }
      }
      const ioLabel = getNetworkIoLabel(node, imports);
      if (ioLabel !== undefined) {
        const key = typeof node.start === "number" ? node.start : -1;
        if (!reported.has(key)) {
          reported.add(key);
          report(node, ioLabel);
        }
      }
    },
  });
}

function scanBlockForSqlTransactions(
  block: AstNode,
  imports: IoImports,
  reported: Set<number>,
  report: (node: AstNode, ioLabel: string) => void,
): void {
  const body = block["body"];
  if (!Array.isArray(body)) {
    return;
  }
  let inTx = false;

  for (const rawStmt of body) {
    if (!isAstNode(rawStmt)) {
      continue;
    }
    const sqlText = getStatementSql(rawStmt);
    if (sqlText !== undefined) {
      if (BEGIN_PATTERN.test(sqlText)) {
        inTx = true;
        continue;
      }
      if (END_TX_PATTERN.test(sqlText)) {
        inTx = false;
        continue;
      }
    }

    if (!inTx) {
      continue;
    }

    if (rawStmt.type === "TryStatement") {
      const tryBlock = rawStmt["block"];
      if (isAstNode(tryBlock) && Array.isArray(tryBlock["body"])) {
        for (const innerStmt of tryBlock["body"]) {
          if (!isAstNode(innerStmt)) {
            continue;
          }
          const innerSql = getStatementSql(innerStmt);
          if (innerSql !== undefined && END_TX_PATTERN.test(innerSql)) {
            inTx = false;
            break;
          }
          scanSubtreeForIo(innerStmt, imports, reported, report);
        }
      }
      continue;
    }

    scanSubtreeForIo(rawStmt, imports, reported, report);
  }
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const imports = collectIoImports(parsed);
  const violations: Violation[] = [];
  const reported = new Set<number>();

  const report = (node: AstNode, ioLabel: string): void => {
    const offset = typeof node.start === "number" ? node.start : 0;
    violations.push({
      code: RULE_CODE,
      severity,
      file: relPath,
      line: lineNumberFromOffset(parsed.lineStarts, offset),
      message: `Network I/O call \`${ioLabel}()\` executed inside a database transaction.`,
      fix: "Move this call outside the transaction, into an `afterCommit`/`onCommit` hook, or behind a transactional outbox.",
      docsUrl: DOCS_URL,
    });
  };

  walkAst(parsed.program, {
    enter(node) {
      // 1. Callback transactions: prisma.$transaction(async (tx) => ...), db.transaction(async (tx) => ...)
      if (node.type === "CallExpression") {
        const method = getMemberPropertyName(node["callee"]);
        if (method !== undefined && TX_METHOD_NAMES.has(method)) {
            const args = node["arguments"];
            if (Array.isArray(args)) {
              for (const arg of args) {
                const unwrapped = unwrapExpression(arg);
                if (unwrapped !== undefined && isFunctionNode(unwrapped)) {
                  const body = unwrapped["body"];
                  if (isAstNode(body)) {
                    scanSubtreeForIo(body, imports, reported, report);
                  }
                  break;
                }
              }
            }
        }
      }

      // 2. Explicit SQL BEGIN..COMMIT blocks inside BlockStatements
      if (node.type === "BlockStatement") {
        scanBlockForSqlTransactions(node, imports, reported, report);
      }
    },
  });

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const relNoIoInTxRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow external network I/O inside database transactions",
  description:
    "Flags network I/O (`fetch`, `axios`, `got`, `ky`, `undici`, `http`/`https`, `sendMail`, `stripe`/`openai`/`anthropic` SDK calls) inside `.$transaction`/`.transaction` callbacks or SQL `BEGIN..COMMIT` blocks. Exempts non-invoked nested functions and `afterCommit`/`onCommit` callbacks.",
  remediation: REL_003_REMEDIATION,
  configKeys: ["tiers.static", "rules.REL-003", "ignore"],
  examples: {
    bad: [
      "await prisma.$transaction(async (tx) => {",
      "  await tx.order.create({ data: { status: 'paid' } });",
      '  await fetch("https://api.example.com/notify", { signal: AbortSignal.timeout(5000) });',
      "});",
    ].join("\n"),
    good: [
      "const order = await prisma.$transaction(async (tx) => {",
      "  return tx.order.create({ data: { status: 'paid' } });",
      "});",
      'await fetch("https://api.example.com/notify", { signal: AbortSignal.timeout(5000) });',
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
