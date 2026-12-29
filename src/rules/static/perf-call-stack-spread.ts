import path from "node:path";
import {
  getAstCache,
  getCalleeName,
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
          !isPureInlineArrayLiteral(arg["argument"]),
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
