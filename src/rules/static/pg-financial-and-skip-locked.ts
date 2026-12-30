import path from "node:path";
import {
  type AstNode,
  getAstCache,
  isAstNode,
  lineNumberFromOffset,
  walkAst,
} from "../../core/ast.ts";
import { compileSafeRegex } from "../../core/config-loader.ts";
import {
  discoverSqlMigrations,
  flattenMigrationGroups,
  isNonTestCodeFile,
  readTextFileSafe,
  resolveTargetFiles,
} from "../../core/files.ts";
import {
  DEFAULT_FINANCIAL_COLUMN_PATTERN,
  extractDoBlockStatements,
  normalizeSqlIdentifier,
  parseQualifiedName,
  splitSqlStatements,
  tokenizeSql,
  type NormalizedSqlName,
  type SqlStatement,
  type SqlToken,
} from "../../core/sql.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const PG_005_CODE = "PG-005";
const PG_005_DOCS_URL = formatRuleDocsUrl(PG_005_CODE);

const FLOATING_POINT_TYPES = new Set([
  "float",
  "float4",
  "float8",
  "real",
  "double",
  "double precision",
  "pg_catalog.float4",
  "pg_catalog.float8",
]);

const COLUMN_CONSTRAINT_STOP_WORDS = new Set([
  "not",
  "null",
  "default",
  "primary",
  "unique",
  "references",
  "check",
  "constraint",
  "generated",
  "collate",
  "deferrable",
  "initially",
]);

const TABLE_CONSTRAINT_START_WORDS = new Set([
  "constraint",
  "primary",
  "unique",
  "foreign",
  "check",
  "exclude",
  "like",
]);

const MONOTONIC_CURSOR_COLUMN_PATTERN =
  /^(?:id|seq|cursor|sequence|event_id|job_id|row_id|message_id|msg_id|last_id|.*_(?:seq|cursor))$/i;

const REMEDIATION_FINANCIAL =
  "Use exact fixed-point `NUMERIC(precision, scale)` / `DECIMAL(precision, scale)` or integer minor units (`BIGINT` cents) instead of floating-point types for monetary columns.";
const REMEDIATION_SKIP_LOCKED =
  "Remove the monotonic `id`/`seq`/`cursor > $...` cursor predicate when polling with `FOR UPDATE SKIP LOCKED` (or use explicit state/claim columns so skipped rows are not permanently skipped).";

function isKw(token: SqlToken | undefined, keyword: string): boolean {
  return token !== undefined && token.kind === "word" && token.value === keyword;
}

function isSym(token: SqlToken | undefined, symbol: string): boolean {
  return token !== undefined && token.kind === "symbol" && token.value === symbol;
}

function tokenIdentValue(token: SqlToken | undefined): string | undefined {
  if (token === undefined) {
    return undefined;
  }
  if (token.kind === "word" || token.kind === "quoted_ident") {
    return token.value;
  }
  return undefined;
}

function findMatchingParen(tokens: readonly SqlToken[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (isSym(tokens[i], "(")) {
      depth += 1;
    } else if (isSym(tokens[i], ")")) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevelCommas(tokens: readonly SqlToken[]): readonly (readonly SqlToken[])[] {
  const parts: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let depth = 0;
  for (const tok of tokens) {
    if (isSym(tok, "(")) {
      depth += 1;
      current.push(tok);
    } else if (isSym(tok, ")")) {
      depth = Math.max(0, depth - 1);
      current.push(tok);
    } else if (depth === 0 && isSym(tok, ",")) {
      parts.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
}

function parseColumnType(
  tokens: readonly SqlToken[],
  startIndex: number,
): { readonly typeName: string; readonly rawType: string } {
  const collected: string[] = [];
  const rawParts: string[] = [];
  let i = startIndex;
  let parenDepth = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (isSym(tok, "(")) {
      parenDepth += 1;
      rawParts.push(tok.raw);
      i += 1;
      continue;
    }
    if (isSym(tok, ")")) {
      parenDepth = Math.max(0, parenDepth - 1);
      rawParts.push(tok.raw);
      i += 1;
      continue;
    }
    if (parenDepth > 0) {
      rawParts.push(tok.raw);
      i += 1;
      continue;
    }
    if (tok.kind === "word" && COLUMN_CONSTRAINT_STOP_WORDS.has(tok.value)) {
      break;
    }
    if (isSym(tok, "[") || isSym(tok, "]")) {
      rawParts.push(tok.raw);
      i += 1;
      continue;
    }
    if (tok.kind === "word" || tok.kind === "quoted_ident" || isSym(tok, ".")) {
      collected.push(tok.value);
      rawParts.push(tok.raw);
      i += 1;
      continue;
    }
    break;
  }

  return {
    typeName: collected.join(" ").replace(/\s*\.\s*/g, ".").toLowerCase(),
    rawType: rawParts.join(" ").replace(/\s*\(\s*/g, "(").replace(/\s*\)/g, ")"),
  };
}

function isFloatingPointType(typeName: string): boolean {
  return FLOATING_POINT_TYPES.has(typeName.trim().toLowerCase());
}

function compileFinancialRegex(pattern: string | undefined): RegExp {
  const raw = pattern ?? DEFAULT_FINANCIAL_COLUMN_PATTERN;
  return compileSafeRegex(raw, "database.financialColumnPattern", "i");
}

interface FinancialColumnIgnoreMatcher {
  readonly bareColumns: ReadonlySet<string>;
  readonly tableColumns: ReadonlySet<string>;
  readonly qualifiedColumns: ReadonlySet<string>;
}

function splitIgnoreEntryParts(entry: string): readonly string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < entry.length; i += 1) {
    const ch = entry[i];
    if (ch === '"') {
      if (inQuotes && entry[i + 1] === '"') {
        current += '""';
        i += 1;
        continue;
      }
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === "." && !inQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch ?? "";
  }
  parts.push(current);
  return parts;
}

function compileFinancialColumnIgnore(
  entries: readonly string[] | undefined,
): FinancialColumnIgnoreMatcher {
  const bareColumns = new Set<string>();
  const tableColumns = new Set<string>();
  const qualifiedColumns = new Set<string>();

  if (entries === undefined) {
    return { bareColumns, tableColumns, qualifiedColumns };
  }

  for (const rawEntry of entries) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const parts = splitIgnoreEntryParts(trimmed)
      .map((part) => normalizeSqlIdentifier(part).toLowerCase())
      .filter((part) => part.length > 0);
    if (parts.length === 1 && parts[0] !== undefined) {
      bareColumns.add(parts[0]);
    } else if (parts.length === 2 && parts[0] !== undefined && parts[1] !== undefined) {
      tableColumns.add(`${parts[0]}.${parts[1]}`);
    } else if (
      parts.length === 3 &&
      parts[0] !== undefined &&
      parts[1] !== undefined &&
      parts[2] !== undefined
    ) {
      qualifiedColumns.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
    }
  }

  return { bareColumns, tableColumns, qualifiedColumns };
}

function isFinancialColumnIgnored(
  matcher: FinancialColumnIgnoreMatcher,
  table: NormalizedSqlName | undefined,
  colName: string,
): boolean {
  const normCol = normalizeSqlIdentifier(colName).toLowerCase();
  if (matcher.bareColumns.has(normCol)) {
    return true;
  }
  if (table !== undefined) {
    const normSchema = table.schema.toLowerCase();
    const normTable = table.name.toLowerCase();
    if (matcher.tableColumns.has(`${normTable}.${normCol}`)) {
      return true;
    }
    if (matcher.qualifiedColumns.has(`${normSchema}.${normTable}.${normCol}`)) {
      return true;
    }
  }
  return false;
}

function checkColumnDefinition(
  itemTokens: readonly SqlToken[],
  financialRegex: RegExp,
  ignoreMatcher: FinancialColumnIgnoreMatcher,
  table: NormalizedSqlName | undefined,
  relPath: string,
  severity: Severity,
  out: Violation[],
): void {
  const first = itemTokens[0];
  if (first === undefined) {
    return;
  }
  if (first.kind === "word" && TABLE_CONSTRAINT_START_WORDS.has(first.value)) {
    return;
  }
  const colName = tokenIdentValue(first);
  if (
    colName === undefined ||
    !financialRegex.test(colName) ||
    isFinancialColumnIgnored(ignoreMatcher, table, colName)
  ) {
    return;
  }
  const { typeName, rawType } = parseColumnType(itemTokens, 1);
  if (isFloatingPointType(typeName)) {
    out.push({
      code: PG_005_CODE,
      severity,
      file: relPath,
      line: first.line,
      message: `Monetary column \`${colName}\` uses floating-point type \`${rawType || typeName}\`.`,
      fix: REMEDIATION_FINANCIAL,
      docsUrl: PG_005_DOCS_URL,
    });
  }
}

function findForUpdateSkipLockedLine(tokens: readonly SqlToken[]): number | undefined {
  const codeTokens = tokens.filter((t) => t.kind !== "comment");
  let forUpdateLine: number | undefined;

  for (let i = 0; i < codeTokens.length; i += 1) {
    if (!isKw(codeTokens[i], "for")) {
      continue;
    }
    let j = i + 1;
    if (isKw(codeTokens[j], "no") && isKw(codeTokens[j + 1], "key")) {
      j += 2;
    }
    if (isKw(codeTokens[j], "update")) {
      forUpdateLine = codeTokens[i]?.line;
      for (let k = j + 1; k < codeTokens.length - 1; k += 1) {
        if (isKw(codeTokens[k], "skip") && isKw(codeTokens[k + 1], "locked")) {
          return forUpdateLine;
        }
      }
    }
  }
  return undefined;
}

function findMonotonicCursorPredicate(tokens: readonly SqlToken[]): string | undefined {
  const codeTokens = tokens.filter((t) => t.kind !== "comment");
  for (let i = 0; i < codeTokens.length - 2; i += 1) {
    const colTok = codeTokens[i];
    const opTok = codeTokens[i + 1];
    const rhsTok = codeTokens[i + 2];
    const rhsNext = codeTokens[i + 3];

    const colName = tokenIdentValue(colTok);
    if (colName === undefined || !MONOTONIC_CURSOR_COLUMN_PATTERN.test(colName)) {
      continue;
    }
    if (opTok === undefined || opTok.kind !== "symbol" || (opTok.value !== ">" && opTok.value !== ">=")) {
      continue;
    }
    // Match `$1`, `$2`, ... or template interpolation sentinel `$0`
    if (
      rhsTok !== undefined &&
      rhsTok.kind === "symbol" &&
      rhsTok.value === "$" &&
      rhsNext !== undefined &&
      rhsNext.kind === "number"
    ) {
      return `${colName} ${opTok.value} $${rhsNext.raw}`;
    }
  }
  return undefined;
}

function inspectSqlStatementForFinancialAndSkipLocked(
  stmt: SqlStatement,
  financialRegex: RegExp,
  ignoreMatcher: FinancialColumnIgnoreMatcher,
  relPath: string,
  severity: Severity,
  out: Violation[],
): void {
  const tokens = stmt.tokens;
  if (tokens.length === 0) {
    return;
  }

  if (isKw(tokens[0], "do")) {
    for (const innerStmt of extractDoBlockStatements(stmt)) {
      inspectSqlStatementForFinancialAndSkipLocked(
        innerStmt,
        financialRegex,
        ignoreMatcher,
        relPath,
        severity,
        out,
      );
    }
    return;
  }

  // 1. CREATE TABLE (...)
  if (isKw(tokens[0], "create")) {
    let i = 1;
    while (
      isKw(tokens[i], "temp") ||
      isKw(tokens[i], "temporary") ||
      isKw(tokens[i], "unlogged") ||
      isKw(tokens[i], "global") ||
      isKw(tokens[i], "local")
    ) {
      i += 1;
    }
    if (isKw(tokens[i], "table")) {
      i += 1;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "not") && isKw(tokens[i + 2], "exists")) {
        i += 3;
      }
      const parsedTable = parseQualifiedName(tokens, i);
      if (parsedTable === undefined) {
        return;
      }
      i = parsedTable.nextIndex;
      if (isSym(tokens[i], "(")) {
        const close = findMatchingParen(tokens, i);
        if (close !== -1) {
          for (const item of splitTopLevelCommas(tokens.slice(i + 1, close))) {
            checkColumnDefinition(
              item,
              financialRegex,
              ignoreMatcher,
              parsedTable,
              relPath,
              severity,
              out,
            );
          }
        }
      }
      return;
    }
  }

  // 2. ALTER TABLE ... ADD [COLUMN] / ALTER [COLUMN] ... TYPE
  if (isKw(tokens[0], "alter") && isKw(tokens[1], "table")) {
    let i = 2;
    if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
      i += 2;
    }
    if (isKw(tokens[i], "only")) {
      i += 1;
    }
    const parsedTable = parseQualifiedName(tokens, i);
    if (parsedTable === undefined) {
      return;
    }
    i = parsedTable.nextIndex;
    for (const action of splitTopLevelCommas(tokens.slice(i))) {
      if (isKw(action[0], "add")) {
        let k = 1;
        if (isKw(action[k], "column")) {
          k += 1;
        }
        if (isKw(action[k], "if") && isKw(action[k + 1], "not") && isKw(action[k + 2], "exists")) {
          k += 3;
        }
        checkColumnDefinition(
          action.slice(k),
          financialRegex,
          ignoreMatcher,
          parsedTable,
          relPath,
          severity,
          out,
        );
      } else if (isKw(action[0], "alter")) {
        let k = isKw(action[1], "column") ? 2 : 1;
        const colTok = action[k];
        const colName = tokenIdentValue(colTok);
        if (
          colName !== undefined &&
          financialRegex.test(colName) &&
          !isFinancialColumnIgnored(ignoreMatcher, parsedTable, colName)
        ) {
          k += 1;
          if (isKw(action[k], "set") && isKw(action[k + 1], "data")) {
            k += 2;
          }
          if (isKw(action[k], "type")) {
            const { typeName, rawType } = parseColumnType(action, k + 1);
            if (isFloatingPointType(typeName)) {
              out.push({
                code: PG_005_CODE,
                severity,
                file: relPath,
                line: colTok?.line ?? stmt.line,
                message: `Monetary column \`${colName}\` altered to floating-point type \`${rawType || typeName}\`.`,
                fix: REMEDIATION_FINANCIAL,
                docsUrl: PG_005_DOCS_URL,
              });
            }
          }
        }
      }
    }
    return;
  }

  // 3. FOR [NO KEY] UPDATE ... SKIP LOCKED + monotonic id/seq/cursor > $...
  const skipLockedLine = findForUpdateSkipLockedLine(tokens);
  if (skipLockedLine !== undefined) {
    const cursorExpr = findMonotonicCursorPredicate(tokens);
    if (cursorExpr !== undefined) {
      out.push({
        code: PG_005_CODE,
        severity,
        file: relPath,
        line: skipLockedLine,
        message: `Unsafe \`FOR UPDATE SKIP LOCKED\` combined with monotonic cursor predicate \`${cursorExpr}\` (concurrent lock contention can permanently skip uncommitted rows).`,
        fix: REMEDIATION_SKIP_LOCKED,
        docsUrl: PG_005_DOCS_URL,
      });
    }
  }
}

export function scanPgFinancialAndSkipLockedSql(
  content: string,
  relPath: string,
  severity: Severity,
  financialColumnPattern?: string,
  financialColumnIgnore?: readonly string[],
): readonly Violation[] {
  const financialRegex = compileFinancialRegex(financialColumnPattern);
  const ignoreMatcher = compileFinancialColumnIgnore(financialColumnIgnore);
  const violations: Violation[] = [];
  for (const stmt of splitSqlStatements(content)) {
    inspectSqlStatementForFinancialAndSkipLocked(
      stmt,
      financialRegex,
      ignoreMatcher,
      relPath,
      severity,
      violations,
    );
  }
  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

function reconstructTemplateSql(node: AstNode): string | undefined {
  const quasis = node["quasis"];
  const expressions = node["expressions"];
  if (!Array.isArray(quasis) || !Array.isArray(expressions)) {
    return undefined;
  }
  let result = "";
  for (let i = 0; i < quasis.length; i += 1) {
    const quasi = quasis[i];
    if (!isAstNode(quasi)) {
      return undefined;
    }
    const val = quasi["value"];
    if (typeof val === "object" && val !== null) {
      const raw = (val as Record<string, unknown>)["raw"];
      if (typeof raw === "string") {
        result += raw;
      }
    }
    if (i < expressions.length) {
      result += "$0";
    }
  }
  return result;
}

function scanCodeFileForSkipLocked(
  absPath: string,
  relPath: string,
  context: RuleContext,
  severity: Severity,
): readonly Violation[] {
  const parsed = getAstCache(context).parseFile(absPath, relPath);
  if (parsed === null) {
    return [];
  }
  if (!/skip\s+locked/i.test(parsed.source)) {
    return [];
  }

  const violations: Violation[] = [];
  const reportedLines = new Set<number>();

  const inspectSqlLiteral = (sqlText: string, startOffset: number): void => {
    if (!/skip/i.test(sqlText) || !/locked/i.test(sqlText)) {
      return;
    }
    const baseLine = lineNumberFromOffset(parsed.lineStarts, startOffset);
    const tokens = tokenizeSql(sqlText, baseLine);
    const skipLockedLine = findForUpdateSkipLockedLine(tokens);
    if (skipLockedLine === undefined) {
      return;
    }
    const cursorExpr = findMonotonicCursorPredicate(tokens);
    if (cursorExpr === undefined) {
      return;
    }
    if (reportedLines.has(skipLockedLine)) {
      return;
    }
    reportedLines.add(skipLockedLine);
    violations.push({
      code: PG_005_CODE,
      severity,
      file: relPath,
      line: skipLockedLine,
      message: `Unsafe \`FOR UPDATE SKIP LOCKED\` combined with monotonic cursor predicate \`${cursorExpr}\` (concurrent lock contention can permanently skip uncommitted rows).`,
      fix: REMEDIATION_SKIP_LOCKED,
      docsUrl: PG_005_DOCS_URL,
    });
  };

  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "Literal" && typeof node["value"] === "string") {
        inspectSqlLiteral(node["value"], typeof node.start === "number" ? node.start : 0);
        return undefined;
      }
      if (node.type === "TemplateLiteral") {
        const sqlText = reconstructTemplateSql(node);
        if (sqlText !== undefined) {
          inspectSqlLiteral(sqlText, typeof node.start === "number" ? node.start : 0);
        }
      }
      return undefined;
    },
  });

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const pgFinancialAndSkipLockedRule: Rule = {
  code: PG_005_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow float monetary columns and unsafe SKIP LOCKED cursors",
  description:
    "Flags (1) floating-point column types (`FLOAT`, `FLOAT4`, `FLOAT8`, `REAL`, `DOUBLE PRECISION`) on strictly monetary columns in forward PostgreSQL migrations, and (2) `FOR [NO KEY] UPDATE ... SKIP LOCKED` combined with monotonic `id`/`seq`/`cursor > $...` predicates in SQL migrations and non-test TS/JS SQL literals.",
  remediation: `${REMEDIATION_FINANCIAL} ${REMEDIATION_SKIP_LOCKED}`,
  configKeys: [
    "database.migrationsDir",
    "database.dialect",
    "database.financialColumnPattern",
    "database.financialColumnIgnore",
    "tiers.static",
    "rules.PG-005",
    "ignore",
  ],
  examples: {
    lang: "sql",
    bad: [
      "CREATE TABLE invoices (id bigint PRIMARY KEY, amount double precision NOT NULL);",
      "",
      // red-chalk-ignore PG-005: intentional bad SQL documentation example for PG-005
      "SELECT id, payload FROM outbox WHERE id > $1 ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED;",
    ].join("\n"),
    good: [
      "CREATE TABLE invoices (id bigint PRIMARY KEY, amount numeric(12, 2) NOT NULL, error_rate double precision);",
      "",
      "SELECT id, payload FROM outbox WHERE status = 'pending' ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED;",
    ].join("\n"),
  },
  docsUrl: PG_005_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const dialect = context.config.database.dialect;
    if (dialect === "mysql" || dialect === "sqlite") {
      return [];
    }

    const violations: Violation[] = [];

    const groups = discoverSqlMigrations(context, { respectChangedOnly: true });
    const sqlFiles = flattenMigrationGroups(groups);
    for (const relPath of sqlFiles) {
      const absPath = path.resolve(context.cwd, relPath);
      const content = readTextFileSafe(absPath);
      if (content === undefined) {
        continue;
      }
      violations.push(
        ...scanPgFinancialAndSkipLockedSql(
          content,
          relPath,
          context.severity,
          context.config.database.financialColumnPattern,
          context.config.database.financialColumnIgnore,
        ),
      );
    }

    const codeFiles = resolveTargetFiles(context, { predicate: isNonTestCodeFile });
    for (const relPath of codeFiles) {
      const absPath = path.resolve(context.cwd, relPath);
      violations.push(
        ...scanCodeFileForSkipLocked(absPath, relPath, context, context.severity),
      );
    }

    return violations;
  },
};
