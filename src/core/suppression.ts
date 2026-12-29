import path from "node:path";
import {
  computeLineStarts,
  lineNumberFromOffset,
  parseSource,
  type AstCache,
  type ParsedFile,
} from "./ast.ts";
import { readTextFileSafe } from "./files.ts";
import { tokenizeSql } from "./sql.ts";
import type { Violation } from "./types.ts";

const CODE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

const RULE_CODE_PATTERN = /^[A-Z][A-Z0-9-]*-\d+$/i;
const SUPPRESSION_LINE_PATTERN =
  /^\s*(?:\*+\s*)?red-chalk-ignore(?:\s+([^\s:]+))?\s*:\s*(.*)$/i;
const MIN_REASON_LENGTH = 10;
const MIN_REASON_ALNUM_CHARS = 3;

export interface SuppressionDirective {
  readonly code: string;
  readonly reason: string;
  readonly line: number;
}

export interface FileSuppressionTable {
  readonly directives: readonly SuppressionDirective[];
  readonly commentOnlyLines: ReadonlySet<number>;
  isSuppressed(code: string, line: number): boolean;
}

interface CommentSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly startLine: number;
}

const EMPTY_DIRECTIVES: readonly SuppressionDirective[] = [];
const EMPTY_COMMENT_ONLY_LINES: ReadonlySet<number> = new Set();

export const EMPTY_SUPPRESSION_TABLE: FileSuppressionTable = {
  directives: EMPTY_DIRECTIVES,
  commentOnlyLines: EMPTY_COMMENT_ONLY_LINES,
  isSuppressed(): boolean {
    return false;
  },
};

function countAlphanumericChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 48 && code <= 57) || // 0-9
      (code >= 65 && code <= 90) || // A-Z
      (code >= 97 && code <= 122) // a-z
    ) {
      count += 1;
    }
  }
  return count;
}

function isWhitespaceCharCode(code: number): boolean {
  return (
    code === 32 || // space
    code === 9 || // \t
    code === 13 || // \r
    code === 12 || // \f
    code === 11 || // \v
    code === 0xfeff // BOM
  );
}

/**
 * Parses a single line of comment text for a justified `red-chalk-ignore` directive.
 *
 * Requires an explicit rule code matching `/^[A-Z][A-Z0-9-]*-\d+$/i`, a colon `:`,
 * and a non-trivial justification reason (trimmed length >= 10 with >= 3 alphanumeric chars).
 */
export function parseSuppressionDirective(
  lineText: string,
  lineNumber: number,
): SuppressionDirective | null {
  const match = SUPPRESSION_LINE_PATTERN.exec(lineText);
  if (match === null) {
    return null;
  }

  const rawCode = match[1];
  const rawReason = match[2] ?? "";
  if (rawCode === undefined || !RULE_CODE_PATTERN.test(rawCode)) {
    return null;
  }

  const reason = rawReason.trim();
  if (
    reason.length < MIN_REASON_LENGTH ||
    countAlphanumericChars(reason) < MIN_REASON_ALNUM_CHARS
  ) {
    return null;
  }

  return {
    code: rawCode.toUpperCase(),
    reason,
    line: lineNumber,
  };
}

function buildSuppressionTable(
  source: string,
  lineStarts: readonly number[],
  commentSpans: readonly CommentSpan[],
): FileSuppressionTable {
  if (commentSpans.length === 0) {
    return EMPTY_SUPPRESSION_TABLE;
  }

  const directives: SuppressionDirective[] = [];
  const codesByLine = new Map<number, Set<string>>();
  const spansByLine = new Map<number, CommentSpan[]>();

  for (const span of commentSpans) {
    const lines = span.text.split(/\r?\n/);
    for (let offset = 0; offset < lines.length; offset += 1) {
      const lineText = lines[offset] ?? "";
      const lineNumber = span.startLine + offset;
      const directive = parseSuppressionDirective(lineText, lineNumber);
      if (directive !== null) {
        directives.push(directive);
        let codes = codesByLine.get(lineNumber);
        if (codes === undefined) {
          codes = new Set<string>();
          codesByLine.set(lineNumber, codes);
        }
        codes.add(directive.code);
      }
    }

    const endOffset = span.end > span.start ? span.end - 1 : span.start;
    const endLine = lineNumberFromOffset(lineStarts, endOffset);
    for (let line = span.startLine; line <= endLine; line += 1) {
      let list = spansByLine.get(line);
      if (list === undefined) {
        list = [];
        spansByLine.set(line, list);
      }
      list.push(span);
    }
  }

  if (directives.length === 0) {
    return EMPTY_SUPPRESSION_TABLE;
  }

  const commentOnlyLines = new Set<number>();
  for (const [line, spans] of spansByLine.entries()) {
    const lineStart = lineStarts[line - 1] ?? 0;
    const nextLineStart = lineStarts[line];
    const lineEnd =
      nextLineStart !== undefined ? nextLineStart - 1 : source.length;

    let allCovered = true;
    for (let pos = lineStart; pos < lineEnd; pos += 1) {
      if (isWhitespaceCharCode(source.charCodeAt(pos))) {
        continue;
      }
      let covered = false;
      for (const span of spans) {
        if (span.start <= pos && pos < span.end) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        allCovered = false;
        break;
      }
    }

    if (allCovered) {
      commentOnlyLines.add(line);
    }
  }

  return {
    directives,
    commentOnlyLines,
    isSuppressed(code: string, line: number): boolean {
      const normalizedCode = code.toUpperCase();
      if (codesByLine.get(line)?.has(normalizedCode) === true) {
        return true;
      }
      let cursor = line - 1;
      while (cursor >= 1 && commentOnlyLines.has(cursor)) {
        if (codesByLine.get(cursor)?.has(normalizedCode) === true) {
          return true;
        }
        cursor -= 1;
      }
      return false;
    },
  };
}

/**
 * Fallback comment scanner used only when a TS/JS file cannot be parsed by `oxc-parser`.
 * Skips string literals and extracts `//` and `/* ... *\/` comment spans safely.
 */
function scanFallbackJsComments(
  source: string,
  lineStarts: readonly number[],
): readonly CommentSpan[] {
  const spans: CommentSpan[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      spans.push({
        start,
        end: i,
        text: source.slice(start + 2, i),
        startLine: lineNumberFromOffset(lineStarts, start),
      });
      continue;
    }

    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      const closed = source[i] === "*" && source[i + 1] === "/";
      const bodyEnd = i;
      if (closed) {
        i += 2;
      }
      spans.push({
        start,
        end: i,
        text: source.slice(start + 2, bodyEnd),
        startLine: lineNumberFromOffset(lineStarts, start),
      });
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i];
        if (cur === "\\") {
          i += 2;
          continue;
        }
        if (cur === quote) {
          i += 1;
          break;
        }
        if (quote !== "`" && cur === "\n") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    i += 1;
  }

  return spans;
}

export function extractCodeSuppressionsFromParsed(
  parsed: ParsedFile,
): FileSuppressionTable {
  if (parsed.comments.length === 0) {
    return EMPTY_SUPPRESSION_TABLE;
  }
  const spans: CommentSpan[] = parsed.comments.map((comment) => ({
    start: comment.start,
    end: comment.end,
    text: comment.value,
    startLine: lineNumberFromOffset(parsed.lineStarts, comment.start),
  }));
  return buildSuppressionTable(parsed.source, parsed.lineStarts, spans);
}

export function extractCodeSuppressions(
  source: string,
  filename = "file.ts",
): FileSuppressionTable {
  let parsed = parseSource(filename, source);
  if (parsed === null && !filename.toLowerCase().endsWith(".tsx")) {
    const tsxName = /\.(?:m|c)?ts$/i.test(filename)
      ? filename.replace(/\.(?:m|c)?ts$/i, ".tsx")
      : `${filename}.tsx`;
    parsed = parseSource(tsxName, source);
  }
  if (parsed !== null) {
    return extractCodeSuppressionsFromParsed(parsed);
  }
  const lineStarts = computeLineStarts(source);
  const spans = scanFallbackJsComments(source, lineStarts);
  return buildSuppressionTable(source, lineStarts, spans);
}

export function extractSqlSuppressions(source: string): FileSuppressionTable {
  const tokens = tokenizeSql(source);
  const commentSpans: CommentSpan[] = [];
  for (const token of tokens) {
    if (token.kind !== "comment") {
      continue;
    }
    const text = token.raw.startsWith("--")
      ? token.raw.slice(2)
      : token.raw.slice(2, token.raw.endsWith("*/") ? -2 : undefined);
    commentSpans.push({
      start: token.start,
      end: token.end,
      text,
      startLine: token.line,
    });
  }
  if (commentSpans.length === 0) {
    return EMPTY_SUPPRESSION_TABLE;
  }
  const lineStarts = computeLineStarts(source);
  return buildSuppressionTable(source, lineStarts, commentSpans);
}

export class SuppressionCache {
  readonly #cwd: string;
  readonly #astCache: AstCache;
  readonly #tables = new Map<string, FileSuppressionTable>();

  constructor(cwd: string, astCache: AstCache) {
    this.#cwd = cwd;
    this.#astCache = astCache;
  }

  getTable(file: string): FileSuppressionTable {
    const absPath = path.resolve(this.#cwd, file);
    const cached = this.#tables.get(absPath);
    if (cached !== undefined) {
      return cached;
    }

    const ext = path.extname(file).toLowerCase();
    let table: FileSuppressionTable = EMPTY_SUPPRESSION_TABLE;

    if (CODE_FILE_EXTENSIONS.has(ext)) {
      const parsed = this.#astCache.parseFile(absPath, file);
      if (parsed !== null) {
        table = extractCodeSuppressionsFromParsed(parsed);
      } else {
        const source = readTextFileSafe(absPath);
        if (source !== undefined) {
          const lineStarts = computeLineStarts(source);
          const spans = scanFallbackJsComments(source, lineStarts);
          table = buildSuppressionTable(source, lineStarts, spans);
        }
      }
    } else if (ext === ".sql") {
      const source = readTextFileSafe(absPath);
      if (source !== undefined) {
        table = extractSqlSuppressions(source);
      }
    }

    this.#tables.set(absPath, table);
    return table;
  }

  isViolationSuppressed(violation: Violation): boolean {
    if (violation.line === undefined) {
      return false;
    }
    return this.getTable(violation.file).isSuppressed(
      violation.code,
      violation.line,
    );
  }
}
