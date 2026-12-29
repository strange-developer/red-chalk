import path from "node:path";
import {
  getAstCache,
  isAstNode,
  lineNumberFromOffset,
  parseSource,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import {
  isTestFile,
  isTypeScriptFile,
  resolveTargetFiles,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const TS_001_CODE = "TS-001";
const TS_001_DOCS_URL = formatRuleDocsUrl(TS_001_CODE);

const REMEDIATION_AS_ANY =
  "Replace `as any` with `unknown` and narrow with a type guard.";
const REMEDIATION_DOUBLE_CAST =
  "Avoid double-casting through `unknown`; validate and narrow the value with a type guard or schema parser.";
const REMEDIATION_ANGLE_ANY =
  "Replace `<any>` with `unknown` and narrow with a type guard.";
const REMEDIATION_TS_IGNORE =
  "Remove `@ts-ignore`; fix the underlying type error or use `@ts-expect-error -- <reason>`.";
const REMEDIATION_TS_EXPECT_ERROR =
  "Add a concise justification comment after `@ts-expect-error`, e.g. `// @ts-expect-error -- <reason>`.";

const TS_IGNORE_DIRECTIVE = /^[\s/*]*@ts-ignore(?=$|\s|:)/;
const TS_EXPECT_ERROR_DIRECTIVE = /^[\s/*]*@ts-expect-error(?:$|([\s:].*))/;

export const TS_001_REMEDIATION =
  "Replace `as any`, `as unknown as T`, and `<any>x` assertions with `unknown` and narrow with a type guard or schema parser. Replace `@ts-ignore` with a proper type fix or a justified `@ts-expect-error -- <reason>`.";

export interface RawFinding {
  readonly line: number;
  readonly message: string;
  readonly fix: string;
}

interface PositionedFinding extends RawFinding {
  readonly offset: number;
}

function hasJustification(text: string): boolean {
  const cleaned = text.replace(/^[\s\-:–—*]+/, "").replace(/[\s*]+$/, "");
  return /[A-Za-z0-9]/.test(cleaned);
}

function unwrapParens(node: unknown): AstNode | undefined {
  let current = isAstNode(node) ? node : undefined;
  while (current !== undefined && current.type === "ParenthesizedExpression") {
    const inner = current["expression"];
    current = isAstNode(inner) ? inner : undefined;
  }
  return current;
}

function isUnknownCastNode(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type !== "TSAsExpression" && node.type !== "TSTypeAssertion") {
    return false;
  }
  const typeAnnotation = node["typeAnnotation"];
  return (
    isAstNode(typeAnnotation) && typeAnnotation.type === "TSUnknownKeyword"
  );
}

function inspectDirectiveComment(
  commentText: string,
  startLine: number,
  commentStartOffset: number,
): PositionedFinding[] {
  const findings: PositionedFinding[] = [];
  const lines = commentText.split(/\r?\n/);

  for (let offset = 0; offset < lines.length; offset += 1) {
    const lineText = lines[offset] ?? "";
    const lineNumber = startLine + offset;

    if (TS_IGNORE_DIRECTIVE.test(lineText)) {
      findings.push({
        line: lineNumber,
        offset: commentStartOffset + offset,
        message: "Disallowed TypeScript directive `@ts-ignore`.",
        fix: REMEDIATION_TS_IGNORE,
      });
    }

    const expectErrorMatch = TS_EXPECT_ERROR_DIRECTIVE.exec(lineText);
    if (expectErrorMatch !== null) {
      const reason = expectErrorMatch[1] ?? "";
      if (!hasJustification(reason)) {
        findings.push({
          line: lineNumber,
          offset: commentStartOffset + offset,
          message:
            "Disallowed `@ts-expect-error` directive without a justification comment.",
          fix: REMEDIATION_TS_EXPECT_ERROR,
        });
      }
    }
  }

  return findings;
}

function scanParsedTypeScriptEscapeHatches(
  parsed: ParsedFile,
): readonly RawFinding[] {
  const findings: PositionedFinding[] = [];

  for (const comment of parsed.comments) {
    const startLine = lineNumberFromOffset(parsed.lineStarts, comment.start);
    findings.push(
      ...inspectDirectiveComment(comment.value, startLine, comment.start),
    );
  }

  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "TSAsExpression") {
        const typeAnnotation = node["typeAnnotation"];
        if (!isAstNode(typeAnnotation)) {
          return;
        }
        const reportOffset =
          typeof typeAnnotation.start === "number"
            ? typeAnnotation.start
            : typeof node.start === "number"
              ? node.start
              : 0;
        const line = lineNumberFromOffset(parsed.lineStarts, reportOffset);

        if (typeAnnotation.type === "TSAnyKeyword") {
          findings.push({
            line,
            offset: reportOffset,
            message: "Disallowed type escape hatch `as any`.",
            fix: REMEDIATION_AS_ANY,
          });
          return;
        }

        const innerExpr = unwrapParens(node["expression"]);
        if (isUnknownCastNode(innerExpr)) {
          findings.push({
            line,
            offset: reportOffset,
            message: "Disallowed double-cast escape hatch `as unknown as T`.",
            fix: REMEDIATION_DOUBLE_CAST,
          });
        }
        return;
      }

      if (node.type === "TSTypeAssertion") {
        const typeAnnotation = node["typeAnnotation"];
        if (!isAstNode(typeAnnotation)) {
          return;
        }
        const reportOffset =
          typeof node.start === "number"
            ? node.start
            : typeof typeAnnotation.start === "number"
              ? typeAnnotation.start
              : 0;
        const line = lineNumberFromOffset(parsed.lineStarts, reportOffset);

        if (typeAnnotation.type === "TSAnyKeyword") {
          findings.push({
            line,
            offset: reportOffset,
            message: "Disallowed legacy angle-bracket type assertion `<any>`.",
            fix: REMEDIATION_ANGLE_ANY,
          });
          return;
        }

        const innerExpr = unwrapParens(node["expression"]);
        if (isUnknownCastNode(innerExpr)) {
          findings.push({
            line,
            offset: reportOffset,
            message:
              "Disallowed double-cast escape hatch `<T>(<unknown>x)`.",
            fix: REMEDIATION_DOUBLE_CAST,
          });
        }
      }
    },
  });

  findings.sort((a, b) => a.line - b.line || a.offset - b.offset);

  return findings.map(({ line, message, fix }) => ({ line, message, fix }));
}

export function scanTypeScriptEscapeHatches(
  source: string,
  filename = "file.ts",
): readonly RawFinding[] {
  let parsed = parseSource(filename, source);
  if (parsed === null && !filename.toLowerCase().endsWith(".tsx")) {
    const tsxName = /\.(?:m|c)?ts$/i.test(filename)
      ? filename.replace(/\.(?:m|c)?ts$/i, ".tsx")
      : `${filename}.tsx`;
    parsed = parseSource(tsxName, source);
  }
  if (parsed === null) {
    return [];
  }
  return scanParsedTypeScriptEscapeHatches(parsed);
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const findings = scanParsedTypeScriptEscapeHatches(parsed);
  return findings.map((finding) => ({
    code: TS_001_CODE,
    severity,
    file: relPath,
    line: finding.line,
    message: finding.message,
    fix: finding.fix,
    docsUrl: TS_001_DOCS_URL,
  }));
}

export const tsNoEscapeHatchesRule: Rule = {
  code: TS_001_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow TypeScript escape hatches",
  description:
    "Flags `@ts-ignore`, `@ts-expect-error` without a justification comment, `as any`, double-casts through `unknown` (`as unknown as T` / `<T>(<unknown>x)`), and legacy `<any>x` assertions outside `*.{spec,test}.{ts,tsx,mts,cts}`, `__tests__/**`, and `*.d.{ts,mts,cts}`.",
  remediation: TS_001_REMEDIATION,
  configKeys: ["tiers.static", "rules.TS-001", "ignore"],
  examples: {
    bad: [
      "// @ts-ignore",
      "const id = (input as any).id;",
      "const user = payload as unknown as { id: string };",
      "const legacy = <any>rawInput;",
      "",
      "// @ts-expect-error",
      'const count: number = "1";',
    ].join("\n"),
    good: [
      "function getId(input: unknown): string {",
      '  if (typeof input === "object" && input !== null && "id" in input && typeof input.id === "string") {',
      "    return input.id;",
      "  }",
      '  throw new Error("Missing string id");',
      "}",
      "",
      "// @ts-expect-error -- Intentional type assertion test fixture for external contract",
      'const legacyValue: number = "1";',
    ].join("\n"),
  },
  docsUrl: TS_001_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, {
      predicate: (relPath) => isTypeScriptFile(relPath) && !isTestFile(relPath),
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
