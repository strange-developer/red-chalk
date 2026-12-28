import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const TEST_FILE_PATTERN = /\.(spec|test)\.(ts|tsx|mts|cts)$/;
const DECLARATION_FILE_PATTERN = /\.d\.(ts|mts|cts)$/;

const TS_001_CODE = "TS-001";
const TS_001_DOCS_URL = formatRuleDocsUrl(TS_001_CODE);

const REMEDIATION_AS_ANY =
  "Replace `as any` with `unknown` and narrow with a type guard.";
const REMEDIATION_TS_IGNORE =
  "Remove `@ts-ignore`; fix the underlying type error or use `@ts-expect-error -- <reason>`.";
const REMEDIATION_TS_EXPECT_ERROR =
  "Add a concise justification comment after `@ts-expect-error`, e.g. `// @ts-expect-error -- <reason>`.";

const TS_IGNORE_DIRECTIVE = /^[\s/*]*@ts-ignore(?=$|\s|:)/;
const TS_EXPECT_ERROR_DIRECTIVE = /^[\s/*]*@ts-expect-error(?:$|([\s:].*))/;

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "new",
  "else",
  "do",
  "instanceof",
]);

const REGEX_PRECEDING_PUNCTUATION = new Set([
  "(",
  "[",
  "{",
  "}",
  ",",
  ";",
  ":",
  "=",
  "!",
  "?",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);

export const TS_001_REMEDIATION =
  "Replace `as any` with `unknown` and narrow with a type guard. Replace `@ts-ignore` with a proper type fix or a justified `@ts-expect-error -- <reason>`.";

export interface RawFinding {
  readonly line: number;
  readonly message: string;
  readonly fix: string;
}

function isIdentChar(char: string | undefined): boolean {
  if (char === undefined) {
    return false;
  }
  const code = char.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function hasJustification(text: string): boolean {
  const cleaned = text.replace(/^[\s\-:–—*]+/, "").replace(/[\s*]+$/, "");
  return /[A-Za-z0-9]/.test(cleaned);
}

function inspectDirectiveComment(commentText: string, startLine: number): RawFinding[] {
  const findings: RawFinding[] = [];
  const lines = commentText.split(/\r?\n/);

  for (let offset = 0; offset < lines.length; offset += 1) {
    const lineText = lines[offset] ?? "";
    const lineNumber = startLine + offset;

    if (TS_IGNORE_DIRECTIVE.test(lineText)) {
      findings.push({
        line: lineNumber,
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
          message:
            "Disallowed `@ts-expect-error` directive without a justification comment.",
          fix: REMEDIATION_TS_EXPECT_ERROR,
        });
      }
    }
  }

  return findings;
}

export function scanTypeScriptEscapeHatches(source: string): readonly RawFinding[] {
  const findings: RawFinding[] = [];
  type ScannerMode =
    | "code"
    | "line-comment"
    | "block-comment"
    | "single-string"
    | "double-string"
    | "template"
    | "regex";

  let mode: ScannerMode = "code";
  const templateBraceDepths: number[] = [];
  let inRegexCharClass = false;
  let canStartRegex = true;
  let lastWord = "";
  let line = 1;
  let commentStartLine = 1;
  let commentBuffer = "";
  let i = 0;

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1];

    if (mode === "code") {
      if (ch === "/" && next === "/") {
        mode = "line-comment";
        commentStartLine = line;
        commentBuffer = "";
        lastWord = "";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        mode = "block-comment";
        commentStartLine = line;
        commentBuffer = "";
        lastWord = "";
        i += 2;
        continue;
      }
      if (ch === "/" && canStartRegex) {
        mode = "regex";
        inRegexCharClass = false;
        lastWord = "";
        i += 1;
        continue;
      }
      if (ch === "'") {
        mode = "single-string";
        lastWord = "";
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (ch === '"') {
        mode = "double-string";
        lastWord = "";
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (ch === "`") {
        mode = "template";
        lastWord = "";
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (ch === "{" && templateBraceDepths.length > 0) {
        const lastIdx = templateBraceDepths.length - 1;
        const depth = templateBraceDepths[lastIdx];
        if (depth !== undefined) {
          templateBraceDepths[lastIdx] = depth + 1;
        }
        lastWord = "";
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === "}" && templateBraceDepths.length > 0) {
        const lastIdx = templateBraceDepths.length - 1;
        const depth = templateBraceDepths[lastIdx];
        if (depth === 0) {
          templateBraceDepths.pop();
          mode = "template";
          lastWord = "";
          canStartRegex = false;
          i += 1;
          continue;
        }
        if (depth !== undefined) {
          templateBraceDepths[lastIdx] = depth - 1;
        }
        lastWord = "";
        canStartRegex = true;
        i += 1;
        continue;
      }
      if (ch === "\n") {
        line += 1;
        lastWord = "";
        i += 1;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\r") {
        i += 1;
        continue;
      }

      // Check for `\bas\s+any\b` in code (not preceded by `.` or identifier char).
      if (
        ch === "a" &&
        next === "s" &&
        !isIdentChar(source[i - 1]) &&
        source[i - 1] !== "." &&
        !isIdentChar(source[i + 2])
      ) {
        let j = i + 2;
        let sawWhitespace = false;
        let asLine = line;
        while (j < source.length) {
          const ws = source[j] ?? "";
          if (ws === " " || ws === "\t" || ws === "\r" || ws === "\n") {
            sawWhitespace = true;
            if (ws === "\n") {
              asLine += 1;
            }
            j += 1;
          } else {
            break;
          }
        }
        if (
          sawWhitespace &&
          source.slice(j, j + 3) === "any" &&
          !isIdentChar(source[j + 3])
        ) {
          findings.push({
            line,
            message: "Disallowed type escape hatch `as any`.",
            fix: REMEDIATION_AS_ANY,
          });
          line = asLine;
          lastWord = "any";
          canStartRegex = false;
          i = j + 3;
          continue;
        }
      }

      if (isIdentChar(ch)) {
        let end = i + 1;
        while (end < source.length && isIdentChar(source[end])) {
          end += 1;
        }
        lastWord = source.slice(i, end);
        canStartRegex = REGEX_PRECEDING_KEYWORDS.has(lastWord);
        i = end;
        continue;
      }

      lastWord = "";
      if (REGEX_PRECEDING_PUNCTUATION.has(ch)) {
        canStartRegex = true;
      } else if (ch === ")" || ch === "]") {
        canStartRegex = false;
      } else if (ch === "/") {
        canStartRegex = true;
      }

      i += 1;
      continue;
    }

    if (mode === "line-comment") {
      if (ch === "\n") {
        findings.push(...inspectDirectiveComment(commentBuffer, commentStartLine));
        commentBuffer = "";
        mode = "code";
        line += 1;
      } else {
        commentBuffer += ch;
      }
      i += 1;
      continue;
    }

    if (mode === "block-comment") {
      if (ch === "*" && next === "/") {
        findings.push(...inspectDirectiveComment(commentBuffer, commentStartLine));
        commentBuffer = "";
        mode = "code";
        i += 2;
        continue;
      }
      if (ch === "\n") {
        line += 1;
      }
      commentBuffer += ch;
      i += 1;
      continue;
    }

    if (mode === "regex") {
      if (ch === "\\") {
        if (next === "\r" && source[i + 2] === "\n") {
          line += 1;
          i += 3;
          continue;
        }
        if (next === "\n") {
          line += 1;
        }
        i += 2;
        continue;
      }
      if (ch === "[") {
        inRegexCharClass = true;
        i += 1;
        continue;
      }
      if (ch === "]" && inRegexCharClass) {
        inRegexCharClass = false;
        i += 1;
        continue;
      }
      if (ch === "/" && !inRegexCharClass) {
        mode = "code";
        canStartRegex = false;
        i += 1;
        continue;
      }
      if (ch === "\n") {
        // Malformed regex or division heuristic fallback; recover on newline.
        mode = "code";
        canStartRegex = true;
        line += 1;
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }

    if (mode === "single-string" || mode === "double-string") {
      const quote = mode === "single-string" ? "'" : '"';
      if (ch === "\\") {
        if (next === "\r" && source[i + 2] === "\n") {
          line += 1;
          i += 3;
          continue;
        }
        if (next === "\n") {
          line += 1;
        }
        i += 2;
        continue;
      }
      if (ch === "\n") {
        // Single/double-quoted strings cannot span unescaped newlines (also protects JSX apostrophes).
        mode = "code";
        canStartRegex = true;
        line += 1;
      } else if (ch === quote) {
        mode = "code";
        canStartRegex = false;
      }
      i += 1;
      continue;
    }

    // template mode
    if (ch === "\\") {
      if (next === "\r" && source[i + 2] === "\n") {
        line += 1;
        i += 3;
        continue;
      }
      if (next === "\n") {
        line += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "$" && next === "{") {
      templateBraceDepths.push(0);
      mode = "code";
      canStartRegex = true;
      i += 2;
      continue;
    }
    if (ch === "\n") {
      line += 1;
    } else if (ch === "`") {
      mode = "code";
      canStartRegex = false;
    }
    i += 1;
  }

  if (mode === "line-comment" || mode === "block-comment") {
    findings.push(...inspectDirectiveComment(commentBuffer, commentStartLine));
  }

  return findings;
}

function toPosixRelative(cwd: string, filePath: string): string {
  return path.relative(cwd, filePath).replaceAll("\\", "/");
}

function isIgnored(relPath: string, ignorePatterns: readonly string[]): boolean {
  const segments = relPath.split("/");
  for (const pattern of ignorePatterns) {
    const normalized = pattern.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (normalized.length === 0) {
      continue;
    }
    if (
      relPath === normalized ||
      relPath.startsWith(`${normalized}/`) ||
      (!normalized.includes("/") && segments.includes(normalized))
    ) {
      return true;
    }
  }
  return false;
}

function isEligibleSourceFile(relPath: string): boolean {
  const ext = path.posix.extname(relPath);
  if (!TS_EXTENSIONS.has(ext)) {
    return false;
  }
  if (DECLARATION_FILE_PATTERN.test(relPath)) {
    return false;
  }
  if (TEST_FILE_PATTERN.test(relPath)) {
    return false;
  }
  return true;
}

function collectSourceFiles(
  dir: string,
  cwd: string,
  ignorePatterns: readonly string[],
  out: string[],
): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = toPosixRelative(cwd, fullPath);
    if (isIgnored(relPath, ignorePatterns)) {
      continue;
    }
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, cwd, ignorePatterns, out);
    } else if (entry.isFile() && isEligibleSourceFile(relPath)) {
      out.push(relPath);
    }
  }
}

function resolveCandidateFiles(context: RuleContext): readonly string[] {
  const { cwd, config, changedOnly, changedFiles } = context;

  if (changedOnly) {
    const files = changedFiles ?? [];
    return [...files]
      .filter((relPath) => {
        if (isIgnored(relPath, config.ignore)) {
          return false;
        }
        if (!isEligibleSourceFile(relPath)) {
          return false;
        }
        return existsSync(path.resolve(cwd, relPath));
      })
      .sort((a, b) => a.localeCompare(b));
  }

  const discovered: string[] = [];
  collectSourceFiles(cwd, cwd, config.ignore, discovered);
  return discovered.sort((a, b) => a.localeCompare(b));
}

function checkFile(
  absPath: string,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const source = readFileSync(absPath, "utf8");
  const findings = scanTypeScriptEscapeHatches(source);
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
    "Flags `@ts-ignore`, `@ts-expect-error` without a justification comment, and `as any` outside `*.{spec,test}.{ts,tsx,mts,cts}` and `*.d.{ts,mts,cts}`.",
  remediation: TS_001_REMEDIATION,
  configKeys: ["tiers.static", "rules.TS-001", "ignore"],
  examples: {
    bad: [
      "// @ts-ignore",
      "const id = (input as any).id;",
      "",
      "// @ts-expect-error",
      "const count: number = \"1\";",
    ].join("\n"),
    good: [
      "function getId(input: unknown): string {",
      "  if (typeof input === \"object\" && input !== null && \"id\" in input && typeof input.id === \"string\") {",
      "    return input.id;",
      "  }",
      "  throw new Error(\"Missing string id\");",
      "}",
      "",
      "// @ts-expect-error -- Intentional type assertion test fixture for external contract",
      "const legacyValue: number = \"1\";",
    ].join("\n"),
  },
  docsUrl: TS_001_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveCandidateFiles(context);
    const violations: Violation[] = [];
    for (const relPath of files) {
      const absPath = path.resolve(context.cwd, relPath);
      violations.push(...checkFile(absPath, relPath, context.severity));
    }
    return violations;
  },
};
