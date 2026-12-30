import path from "node:path";
import {
  getAstCache,
  getCalleeName,
  getMemberChain,
  getNumericLiteralValue,
  getPropertyName,
  isAstNode,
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

const RULE_CODE = "PERF-004";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

// V8 comfortably handles up to 65,536 arguments (common 0x8000 / 8192 chunk sizes).
const MAX_SAFE_CHUNK_SIZE = 0x10000;

const TARGET_CALLEES = new Set([
  "Math.min",
  "Math.max",
  "String.fromCharCode",
  "String.fromCodePoint",
  "globalThis.Math.min",
  "globalThis.Math.max",
  "globalThis.String.fromCharCode",
  "globalThis.String.fromCodePoint",
]);

export const PERF_004_REMEDIATION =
  "Replace dynamic argument spreads in `Math.min`/`Math.max` with an iterative loop or `reduce`, and replace spreads in `String.fromCharCode`/`String.fromCodePoint` with a chunked loop or `TextDecoder` to avoid V8 `RangeError: Maximum call stack size exceeded` on large arrays.";

function isPureInlineArrayLiteral(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined || expr.type !== "ArrayExpression") {
    return false;
  }
  const elements = expr["elements"];
  if (!Array.isArray(elements)) {
    return true;
  }
  for (const el of elements) {
    if (isAstNode(el) && el.type === "SpreadElement") {
      if (!isPureInlineArrayLiteral(el["argument"])) {
        return false;
      }
    }
  }
  return true;
}

function collectNumericConstants(parsed: ParsedFile): ReadonlyMap<string, number> {
  const nums = new Map<string, number | null>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
        return;
      }
      const name = id["name"];
      const val = getNumericLiteralValue(node["init"]);
      if (nums.has(name)) {
        nums.set(name, null);
      } else if (val !== undefined && Number.isFinite(val)) {
        nums.set(name, val);
      } else {
        nums.set(name, null);
      }
    },
  });
  const result = new Map<string, number>();
  for (const [k, v] of nums) {
    if (v !== null) {
      result.set(k, v);
    }
  }
  return result;
}

function resolveNumericBound(
  node: unknown,
  numConsts: ReadonlyMap<string, number>,
): number | undefined {
  const direct = getNumericLiteralValue(node);
  if (direct !== undefined && Number.isFinite(direct)) {
    return direct;
  }
  const expr = unwrapExpression(node);
  if (expr !== undefined && expr.type === "Identifier" && typeof expr["name"] === "string") {
    return numConsts.get(expr["name"]);
  }
  return undefined;
}

function sameSimpleExpr(a: unknown, b: unknown): boolean {
  const ua = unwrapExpression(a);
  const ub = unwrapExpression(b);
  if (ua === undefined || ub === undefined) {
    return false;
  }
  const chainA = getMemberChain(ua);
  const chainB = getMemberChain(ub);
  if (chainA !== undefined && chainB !== undefined) {
    return chainA.join(".") === chainB.join(".");
  }
  return false;
}

function isBoundedEndRelativeToStart(
  startArg: unknown,
  endArg: unknown,
  numConsts: ReadonlyMap<string, number>,
): boolean {
  const endExpr = unwrapExpression(endArg);
  if (endExpr === undefined) {
    return false;
  }

  // Handle `Math.min(offset + chunkSize, bytes.length)`
  if (endExpr.type === "CallExpression") {
    const callee = getCalleeName(endExpr);
    if (callee === "Math.min" || callee === "globalThis.Math.min") {
      const args = endExpr["arguments"];
      if (Array.isArray(args)) {
        return args.some((a) => isBoundedEndRelativeToStart(startArg, a, numConsts));
      }
    }
    return false;
  }

  // Handle constant bounds: `.slice(0, 100)` or `.subarray(10, 500)`
  const startNum = resolveNumericBound(startArg, numConsts);
  const endNum = resolveNumericBound(endExpr, numConsts);
  if (startNum !== undefined && endNum !== undefined && startNum >= 0 && endNum >= startNum) {
    return endNum - startNum <= MAX_SAFE_CHUNK_SIZE;
  }

  // Handle `start + K` or `K + start` where `0 < K <= MAX_SAFE_CHUNK_SIZE`
  if (endExpr.type === "BinaryExpression" && endExpr["operator"] === "+") {
    if (sameSimpleExpr(startArg, endExpr["left"])) {
      const k = resolveNumericBound(endExpr["right"], numConsts);
      return k !== undefined && k > 0 && k <= MAX_SAFE_CHUNK_SIZE;
    }
    if (sameSimpleExpr(startArg, endExpr["right"])) {
      const k = resolveNumericBound(endExpr["left"], numConsts);
      return k !== undefined && k > 0 && k <= MAX_SAFE_CHUNK_SIZE;
    }
  }

  return false;
}

function isBoundedChunkExpr(
  node: unknown,
  numConsts: ReadonlyMap<string, number>,
): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined || expr.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(expr["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return false;
  }
  const prop = getPropertyName(callee["property"]);
  if (prop !== "subarray" && prop !== "slice") {
    return false;
  }
  const args = expr["arguments"];
  if (!Array.isArray(args) || args.length < 2) {
    return false;
  }
  return isBoundedEndRelativeToStart(args[0], args[1], numConsts);
}

function collectBoundedChunkVars(
  parsed: ParsedFile,
  numConsts: ReadonlyMap<string, number>,
): ReadonlySet<string> {
  const bounded = new Map<string, boolean>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
          return;
        }
        const name = id["name"];
        const isSafe = isBoundedChunkExpr(node["init"], numConsts);
        if (bounded.has(name)) {
          bounded.set(name, bounded.get(name) === true && isSafe);
        } else {
          bounded.set(name, isSafe);
        }
      }
    },
  });
  const result = new Set<string>();
  for (const [k, v] of bounded) {
    if (v) {
      result.add(k);
    }
  }
  return result;
}

function isSafeSpreadArgument(
  node: unknown,
  numConsts: ReadonlyMap<string, number>,
  boundedChunkVars: ReadonlySet<string>,
): boolean {
  if (isPureInlineArrayLiteral(node)) {
    return true;
  }
  if (isBoundedChunkExpr(node, numConsts)) {
    return true;
  }
  const expr = unwrapExpression(node);
  if (expr !== undefined && expr.type === "Identifier" && typeof expr["name"] === "string") {
    return boundedChunkVars.has(expr["name"]);
  }
  return false;
}

function getFixSuggestion(calleeName: string): string {
  if (calleeName.endsWith("Math.min") || calleeName.endsWith("Math.max")) {
    return `Iterate with a \`for...of\` loop (or \`reduce\`) instead of spreading a dynamic array into \`${calleeName}(...)\`.`;
  }
  return `Decode in bounded chunks (for example 8192 elements per chunk) or use \`TextDecoder\` instead of spreading a dynamic array into \`${calleeName}(...)\`.`;
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  const numConsts = collectNumericConstants(parsed);
  const boundedChunkVars = collectBoundedChunkVars(parsed, numConsts);

  walkAst(parsed.program, {
    enter(node: AstNode) {
      if (node.type !== "CallExpression") {
        return;
      }
      const calleeName = getCalleeName(node);
      if (calleeName === undefined || !TARGET_CALLEES.has(calleeName)) {
        return;
      }

      const args = node["arguments"];
      if (!Array.isArray(args)) {
        return;
      }

      const dynamicSpread = args.find(
        (arg): arg is AstNode =>
          isAstNode(arg) &&
          arg.type === "SpreadElement" &&
          !isSafeSpreadArgument(arg["argument"], numConsts, boundedChunkVars),
      );
      if (dynamicSpread === undefined) {
        return;
      }

      const offset = typeof node.start === "number" ? node.start : 0;
      const line = lineNumberFromOffset(parsed.lineStarts, offset);

      violations.push({
        code: RULE_CODE,
        severity,
        file: relPath,
        line,
        message: `Spreading a dynamic collection into \`${calleeName}(...)\` can throw \`RangeError: Maximum call stack size exceeded\` on large inputs.`,
        fix: getFixSuggestion(calleeName),
        docsUrl: DOCS_URL,
      });
    },
  });

  return violations;
}

export const perfCallStackSpreadRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Avoid dynamic argument spreads in stack-sensitive builtins",
  description:
    "Flags dynamic `SpreadElement` arguments passed to `Math.min`, `Math.max`, `String.fromCharCode`, and `String.fromCodePoint`, which pass every element on the V8 call stack and throw `RangeError: Maximum call stack size exceeded` for large arrays.",
  remediation: PERF_004_REMEDIATION,
  configKeys: ["tiers.static", "rules.PERF-004", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      "export function peak(values: number[]): number {",
      "  return Math.max(...values);",
      "}",
      "export function toText(bytes: Uint8Array): string {",
      "  return String.fromCharCode(...bytes);",
      "}",
    ].join("\n"),
    good: [
      "export function peak(values: number[]): number {",
      "  let max = -Infinity;",
      "  for (const v of values) {",
      "    if (v > max) max = v;",
      "  }",
      "  return max;",
      "}",
      "export function toText(bytes: Uint8Array): string {",
      '  return new TextDecoder("latin1").decode(bytes);',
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
