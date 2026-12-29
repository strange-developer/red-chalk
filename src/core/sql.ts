export const DEFAULT_FINANCIAL_COLUMN_PATTERN =
  "(?:^|_)(?:price|amount|balance|cost|fee|salary|wage|revenue|profit|subtotal|tax|discount|payment|payout|refund|credit|debit|deposit|withdrawal|currency|cents|pennies|usd|eur|gbp|money|monetary)(?:$|_)";

export type SqlTokenKind =
  | "word"
  | "quoted_ident"
  | "string"
  | "dollar_string"
  | "number"
  | "symbol"
  | "comment"
  | "semicolon";

export interface SqlToken {
  readonly kind: SqlTokenKind;
  /** Lowercased for unquoted words, unquoted/unescaped for identifiers & strings, raw for symbols/comments. */
  readonly value: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  /** 1-based line number where token starts. */
  readonly line: number;
  /** For dollar_string tokens, the tag without surrounding `$` (empty string for `$$`). */
  readonly dollarTag?: string;
}

export interface SqlDollarBody {
  readonly tag: string;
  readonly body: string;
  readonly line: number;
}

export interface SqlStatement {
  readonly raw: string;
  readonly tokens: readonly SqlToken[];
  readonly comments: readonly SqlToken[];
  readonly line: number;
  readonly endLine: number;
  readonly dollarBodies: readonly SqlDollarBody[];
}

export interface NormalizedSqlName {
  readonly schema: string;
  readonly name: string;
  readonly qualified: string;
}

export interface SqlMigrationFile {
  readonly file: string;
  readonly content: string;
}

export interface PgColumnState {
  readonly name: string;
  readonly typeName: string;
  readonly rawType: string;
  readonly file: string;
  readonly line: number;
}

export interface PgConstraintColumns {
  readonly name?: string;
  readonly columns: readonly string[];
  readonly file: string;
  readonly line: number;
}

export interface PgForeignKeyState {
  readonly name?: string;
  readonly columns: readonly string[];
  readonly referencedTable: string;
  readonly file: string;
  readonly line: number;
}

export interface PgPolicyState {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly usingTokens?: readonly SqlToken[];
  readonly usingRaw?: string;
  readonly usingFile?: string;
  readonly usingLine?: number;
  readonly withCheckTokens?: readonly SqlToken[];
  readonly withCheckRaw?: string;
  readonly withCheckFile?: string;
  readonly withCheckLine?: number;
}

export interface PgTableState {
  readonly schema: string;
  name: string;
  qualified: string;
  readonly isTemp: boolean;
  readonly file: string;
  readonly line: number;
  readonly columns: Map<string, PgColumnState>;
  primaryKeyColumns: readonly string[];
  readonly uniqueConstraints: PgConstraintColumns[];
  readonly foreignKeys: PgForeignKeyState[];
  rlsEnabled: boolean;
  rlsForced: boolean;
  readonly policies: Map<string, PgPolicyState>;
}

export interface PgIndexState {
  readonly name: string;
  table: string;
  readonly columns: readonly string[];
  readonly hasExpression: boolean;
  readonly method: string;
  readonly unique: boolean;
  readonly isPartial: boolean;
  readonly file: string;
  readonly line: number;
}

export interface PgFunctionState {
  readonly schema: string;
  readonly name: string;
  readonly qualified: string;
  readonly argSignature: string;
  readonly signatureKey: string;
  securityDefiner: boolean;
  searchPath?: string;
  revokedFromPublic: boolean;
  readonly file: string;
  readonly line: number;
}

export interface PostgresReplayState {
  readonly tables: Map<string, PgTableState>;
  readonly indexes: Map<string, PgIndexState>;
  readonly functions: Map<string, PgFunctionState>;
}

function isIdentStart(ch: string | undefined): boolean {
  if (ch === undefined) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isIdentContinue(ch: string | undefined): boolean {
  if (ch === undefined) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return (
    isIdentStart(ch) ||
    (code >= 48 && code <= 57) ||
    code === 36
  );
}

function isDigit(ch: string | undefined): boolean {
  if (ch === undefined) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function matchDollarTag(source: string, index: number): string | undefined {
  if (source[index] !== "$") {
    return undefined;
  }
  let j = index + 1;
  if (source[j] === "$") {
    return "";
  }
  if (!isIdentStart(source[j])) {
    return undefined;
  }
  j += 1;
  while (j < source.length) {
    const ch = source[j];
    if (ch === "$") {
      return source.slice(index + 1, j);
    }
    if (!isIdentStart(ch) && !isDigit(ch)) {
      return undefined;
    }
    j += 1;
  }
  return undefined;
}

export function tokenizeSql(
  source: string,
  baseLine = 1,
): readonly SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  let line = baseLine;

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }

    // Line comment: -- ...
    if (ch === "-" && next === "-") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < source.length && source[i] !== "\n") {
        i += 1;
      }
      const raw = source.slice(start, i);
      tokens.push({
        kind: "comment",
        value: raw.slice(2).trim(),
        raw,
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Nested block comment: /* /* ... */ */
    if (ch === "/" && next === "*") {
      const start = i;
      const startLine = line;
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
          continue;
        }
        if (source[i] === "\n") {
          line += 1;
        }
        i += 1;
      }
      const raw = source.slice(start, i);
      tokens.push({
        kind: "comment",
        value: raw.slice(2, raw.endsWith("*/") ? -2 : undefined).trim(),
        raw,
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Escape string: E'...' / e'...'
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      !isIdentContinue(source[i - 1])
    ) {
      const start = i;
      const startLine = line;
      i += 2;
      let val = "";
      while (i < source.length) {
        const c = source[i] ?? "";
        if (c === "\\") {
          const escaped = source[i + 1] ?? "";
          if (escaped === "\n") {
            line += 1;
          }
          val += escaped;
          i += 2;
          continue;
        }
        if (c === "'") {
          if (source[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (c === "\n") {
          line += 1;
        }
        val += c;
        i += 1;
      }
      tokens.push({
        kind: "string",
        value: val,
        raw: source.slice(start, i),
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Single-quoted string: '...'
    if (ch === "'") {
      const start = i;
      const startLine = line;
      i += 1;
      let val = "";
      while (i < source.length) {
        const c = source[i] ?? "";
        if (c === "'") {
          if (source[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (c === "\n") {
          line += 1;
        }
        val += c;
        i += 1;
      }
      tokens.push({
        kind: "string",
        value: val,
        raw: source.slice(start, i),
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Double-quoted identifier: "..."
    if (ch === '"') {
      const start = i;
      const startLine = line;
      i += 1;
      let val = "";
      while (i < source.length) {
        const c = source[i] ?? "";
        if (c === '"') {
          if (source[i + 1] === '"') {
            val += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (c === "\n") {
          line += 1;
        }
        val += c;
        i += 1;
      }
      tokens.push({
        kind: "quoted_ident",
        value: val,
        raw: source.slice(start, i),
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Dollar-quoted string: $tag$...$tag$ or $$...$$
    if (ch === "$") {
      const tag = matchDollarTag(source, i);
      if (tag !== undefined) {
        const start = i;
        const startLine = line;
        const delimiter = `$${tag}$`;
        const bodyStart = i + delimiter.length;
        const closeIndex = source.indexOf(delimiter, bodyStart);
        const bodyEnd = closeIndex === -1 ? source.length : closeIndex;
        const body = source.slice(bodyStart, bodyEnd);
        for (let k = bodyStart; k < bodyEnd; k += 1) {
          if (source[k] === "\n") {
            line += 1;
          }
        }
        i = closeIndex === -1 ? source.length : closeIndex + delimiter.length;
        tokens.push({
          kind: "dollar_string",
          value: body,
          raw: source.slice(start, i),
          start,
          end: i,
          line: startLine,
          dollarTag: tag,
        });
        continue;
      }
    }

    // Semicolon
    if (ch === ";") {
      tokens.push({
        kind: "semicolon",
        value: ";",
        raw: ";",
        start: i,
        end: i + 1,
        line,
      });
      i += 1;
      continue;
    }

    // Number
    if (isDigit(ch)) {
      const start = i;
      const startLine = line;
      while (i < source.length && isDigit(source[i])) {
        i += 1;
      }
      if (source[i] === "." && isDigit(source[i + 1])) {
        i += 1;
        while (i < source.length && isDigit(source[i])) {
          i += 1;
        }
      }
      const raw = source.slice(start, i);
      tokens.push({
        kind: "number",
        value: raw,
        raw,
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Unquoted identifier / keyword
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      i += 1;
      while (i < source.length && isIdentContinue(source[i])) {
        i += 1;
      }
      const raw = source.slice(start, i);
      tokens.push({
        kind: "word",
        value: raw.toLowerCase(),
        raw,
        start,
        end: i,
        line: startLine,
      });
      continue;
    }

    // Multi-char SQL operators
    const twoChar = next !== undefined ? ch + next : "";
    if (
      twoChar === "::" ||
      twoChar === "<>" ||
      twoChar === "!=" ||
      twoChar === "<=" ||
      twoChar === ">=" ||
      twoChar === "||" ||
      twoChar === ":=" ||
      twoChar === "=>" ||
      twoChar === "->"
    ) {
      tokens.push({
        kind: "symbol",
        value: twoChar,
        raw: twoChar,
        start: i,
        end: i + 2,
        line,
      });
      i += 2;
      continue;
    }

    tokens.push({
      kind: "symbol",
      value: ch,
      raw: ch,
      start: i,
      end: i + 1,
      line,
    });
    i += 1;
  }

  return tokens;
}

export function splitSqlStatements(
  source: string,
  baseLine = 1,
): readonly SqlStatement[] {
  const allTokens = tokenizeSql(source, baseLine);
  const statements: SqlStatement[] = [];

  let currentTokens: SqlToken[] = [];
  let currentComments: SqlToken[] = [];
  let stmtStartOffset = -1;

  const flushStatement = (endOffset: number): void => {
    if (currentTokens.length === 0) {
      return;
    }
    const first = currentTokens[0];
    const last = currentTokens[currentTokens.length - 1];
    if (first === undefined || last === undefined) {
      return;
    }
    const rawStart = stmtStartOffset >= 0 ? stmtStartOffset : first.start;
    const dollarBodies: SqlDollarBody[] = [];
    for (const tok of currentTokens) {
      if (tok.kind === "dollar_string") {
        dollarBodies.push({
          tag: tok.dollarTag ?? "",
          body: tok.value,
          line: tok.line,
        });
      }
    }
    statements.push({
      raw: source.slice(rawStart, endOffset).trim(),
      tokens: currentTokens,
      comments: currentComments,
      line: first.line,
      endLine: last.line,
      dollarBodies,
    });
    currentTokens = [];
    currentComments = [];
    stmtStartOffset = -1;
  };

  for (let i = 0; i < allTokens.length; i += 1) {
    const token = allTokens[i];
    if (token === undefined) {
      continue;
    }
    if (token.kind === "comment") {
      currentComments.push(token);
      continue;
    }
    if (token.kind === "semicolon") {
      // Attach trailing inline comment on the exact same line after `;`
      const next = allTokens[i + 1];
      if (next !== undefined && next.kind === "comment" && next.line === token.line) {
        currentComments.push(next);
        i += 1;
      }
      flushStatement(token.end);
      continue;
    }
    if (stmtStartOffset === -1) {
      stmtStartOffset = token.start;
    }
    currentTokens.push(token);
  }

  if (currentTokens.length > 0) {
    flushStatement(source.length);
  }

  return statements;
}

const DO_BLOCK_DDL_START_KEYWORDS = new Set([
  "create",
  "alter",
  "drop",
  "truncate",
  "delete",
  "revoke",
  "grant",
]);

function stripPlpgsqlPreamble(stmt: SqlStatement): SqlStatement {
  const tokens = stmt.tokens;
  if (tokens.length === 0) {
    return stmt;
  }
  const first = tokens[0];
  if (first !== undefined && first.kind === "word" && DO_BLOCK_DDL_START_KEYWORDS.has(first.value)) {
    return stmt;
  }

  // Locate the first top-level DDL keyword after PL/pgSQL control tokens (BEGIN / THEN / ELSE / LOOP / DECLARE).
  let parenDepth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) {
      continue;
    }
    if (tok.kind === "symbol" && tok.value === "(") {
      parenDepth += 1;
      continue;
    }
    if (tok.kind === "symbol" && tok.value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth === 0 && tok.kind === "word" && DO_BLOCK_DDL_START_KEYWORDS.has(tok.value)) {
      const sliced = tokens.slice(i);
      const head = sliced[0];
      const tail = sliced[sliced.length - 1];
      if (head !== undefined && tail !== undefined) {
        return {
          ...stmt,
          tokens: sliced,
          line: head.line,
          endLine: tail.line,
        };
      }
    }
  }
  return stmt;
}

export function extractDoBlockStatements(
  stmt: SqlStatement,
): readonly SqlStatement[] {
  const first = stmt.tokens[0];
  if (first === undefined || first.kind !== "word" || first.value !== "do") {
    return [];
  }
  const out: SqlStatement[] = [];
  for (const tok of stmt.tokens) {
    if (tok.kind === "dollar_string" || tok.kind === "string") {
      const inner = splitSqlStatements(tok.value, tok.line);
      for (const innerStmt of inner) {
        const cleaned = stripPlpgsqlPreamble(innerStmt);
        out.push({
          ...cleaned,
          comments: [...stmt.comments, ...cleaned.comments],
        });
      }
    }
  }
  return out;
}

export function normalizeSqlIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll('""', '"');
  }
  return trimmed.toLowerCase();
}

export function normalizeQualifiedName(
  schema: string | undefined,
  name: string,
): NormalizedSqlName {
  const normalizedSchema =
    schema !== undefined && schema.trim().length > 0
      ? normalizeSqlIdentifier(schema)
      : "public";
  const normalizedName = normalizeSqlIdentifier(name);
  return {
    schema: normalizedSchema,
    name: normalizedName,
    qualified: `${normalizedSchema}.${normalizedName}`,
  };
}

function tokenIdentifierValue(token: SqlToken | undefined): string | undefined {
  if (token === undefined) {
    return undefined;
  }
  if (token.kind === "word" || token.kind === "quoted_ident") {
    return token.value;
  }
  return undefined;
}

export interface ParsedQualifiedName extends NormalizedSqlName {
  readonly nextIndex: number;
}

export function parseQualifiedName(
  tokens: readonly SqlToken[],
  startIndex: number,
): ParsedQualifiedName | undefined {
  const first = tokenIdentifierValue(tokens[startIndex]);
  if (first === undefined) {
    return undefined;
  }
  const dot = tokens[startIndex + 1];
  if (dot !== undefined && dot.kind === "symbol" && dot.value === ".") {
    const second = tokenIdentifierValue(tokens[startIndex + 2]);
    if (second !== undefined) {
      return {
        schema: first,
        name: second,
        qualified: `${first}.${second}`,
        nextIndex: startIndex + 3,
      };
    }
  }
  return {
    schema: "public",
    name: first,
    qualified: `public.${first}`,
    nextIndex: startIndex + 1,
  };
}

function isKw(token: SqlToken | undefined, keyword: string): boolean {
  return token !== undefined && token.kind === "word" && token.value === keyword;
}

function isSym(token: SqlToken | undefined, symbol: string): boolean {
  return token !== undefined && token.kind === "symbol" && token.value === symbol;
}

function findMatchingParen(
  tokens: readonly SqlToken[],
  openIndex: number,
): number {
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

function splitTopLevelCommas(
  tokens: readonly SqlToken[],
): readonly (readonly SqlToken[])[] {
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

function parseColumnNameList(tokens: readonly SqlToken[]): readonly string[] {
  const cols: string[] = [];
  for (const part of splitTopLevelCommas(tokens)) {
    const col = tokenIdentifierValue(part[0]);
    if (col !== undefined) {
      cols.push(col);
    }
  }
  return cols;
}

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

function parseColumnType(
  tokens: readonly SqlToken[],
  startIndex: number,
): { readonly typeName: string; readonly rawType: string; readonly nextIndex: number } {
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
    typeName: collected.join(" ").replace(/\s*\.\s*/g, "."),
    rawType: rawParts.join(" ").replace(/\s*\(\s*/g, "(").replace(/\s*\)/g, ")"),
    nextIndex: i,
  };
}

function parseColumnDefinitionIntoTable(
  table: PgTableState,
  itemTokens: readonly SqlToken[],
  file: string,
): void {
  const colName = tokenIdentifierValue(itemTokens[0]);
  const colToken = itemTokens[0];
  if (colName === undefined || colToken === undefined) {
    return;
  }
  const { typeName, rawType, nextIndex } = parseColumnType(itemTokens, 1);
  table.columns.set(colName, {
    name: colName,
    typeName,
    rawType,
    file,
    line: colToken.line,
  });

  // Scan inline column constraints (PRIMARY KEY, UNIQUE, REFERENCES)
  let constraintName: string | undefined;
  let i = nextIndex;
  while (i < itemTokens.length) {
    const tok = itemTokens[i];
    if (tok === undefined) {
      break;
    }
    if (isKw(tok, "constraint")) {
      constraintName = tokenIdentifierValue(itemTokens[i + 1]);
      i += 2;
      continue;
    }
    if (isKw(tok, "primary") && isKw(itemTokens[i + 1], "key")) {
      table.primaryKeyColumns = [colName];
      i += 2;
      continue;
    }
    if (isKw(tok, "unique")) {
      table.uniqueConstraints.push({
        ...(constraintName !== undefined ? { name: constraintName } : {}),
        columns: [colName],
        file,
        line: tok.line,
      });
      constraintName = undefined;
      i += 1;
      continue;
    }
    if (isKw(tok, "references")) {
      const ref = parseQualifiedName(itemTokens, i + 1);
      if (ref !== undefined) {
        table.foreignKeys.push({
          ...(constraintName !== undefined ? { name: constraintName } : {}),
          columns: [colName],
          referencedTable: ref.qualified,
          file,
          line: tok.line,
        });
        constraintName = undefined;
        i = ref.nextIndex;
        continue;
      }
    }
    i += 1;
  }
}

function parseTableConstraintIntoTable(
  table: PgTableState,
  itemTokens: readonly SqlToken[],
  file: string,
): boolean {
  let i = 0;
  let constraintName: string | undefined;
  if (isKw(itemTokens[i], "constraint")) {
    constraintName = tokenIdentifierValue(itemTokens[i + 1]);
    i += 2;
  }
  const kw = itemTokens[i];
  if (kw === undefined) {
    return false;
  }

  if (isKw(kw, "primary") && isKw(itemTokens[i + 1], "key")) {
    const open = i + 2;
    if (isSym(itemTokens[open], "(")) {
      const close = findMatchingParen(itemTokens, open);
      if (close !== -1) {
        table.primaryKeyColumns = parseColumnNameList(itemTokens.slice(open + 1, close));
      }
    }
    return true;
  }

  if (isKw(kw, "unique")) {
    let open = i + 1;
    // Handle UNIQUE NULLS [NOT] DISTINCT (...)
    while (open < itemTokens.length && !isSym(itemTokens[open], "(")) {
      open += 1;
    }
    if (isSym(itemTokens[open], "(")) {
      const close = findMatchingParen(itemTokens, open);
      if (close !== -1) {
        table.uniqueConstraints.push({
          ...(constraintName !== undefined ? { name: constraintName } : {}),
          columns: parseColumnNameList(itemTokens.slice(open + 1, close)),
          file,
          line: kw.line,
        });
      }
    }
    return true;
  }

  if (isKw(kw, "foreign") && isKw(itemTokens[i + 1], "key")) {
    const open = i + 2;
    if (isSym(itemTokens[open], "(")) {
      const close = findMatchingParen(itemTokens, open);
      if (close !== -1) {
        const cols = parseColumnNameList(itemTokens.slice(open + 1, close));
        let refIdx = close + 1;
        if (isKw(itemTokens[refIdx], "references")) {
          const ref = parseQualifiedName(itemTokens, refIdx + 1);
          if (ref !== undefined && cols.length > 0) {
            table.foreignKeys.push({
              ...(constraintName !== undefined ? { name: constraintName } : {}),
              columns: cols,
              referencedTable: ref.qualified,
              file,
              line: kw.line,
            });
          }
          refIdx = ref?.nextIndex ?? refIdx + 1;
        }
        void refIdx;
      }
    }
    return true;
  }

  if (isKw(kw, "check") || isKw(kw, "exclude") || isKw(kw, "like")) {
    return true;
  }

  return false;
}

const INDEX_MODIFIER_KEYWORDS = new Set([
  "asc",
  "desc",
  "nulls",
  "first",
  "last",
  "collate",
]);

function parseIndexColumns(
  tokens: readonly SqlToken[],
): { readonly columns: readonly string[]; readonly hasExpression: boolean } {
  const columns: string[] = [];
  let hasExpression = false;

  for (const part of splitTopLevelCommas(tokens)) {
    const first = part[0];
    if (first === undefined) {
      continue;
    }
    // Expressions start with '(' or call a function 'fn(...)' or contain operators
    const second = part[1];
    const isFuncCall =
      (first.kind === "word" || first.kind === "quoted_ident") &&
      isSym(second, "(");
    const startsWithParen = isSym(first, "(");
    const hasOperator = part.some(
      (tok) =>
        tok.kind === "symbol" &&
        tok.value !== "." &&
        tok.value !== "(" &&
        tok.value !== ")",
    );

    if (isFuncCall || startsWithParen || hasOperator) {
      hasExpression = true;
      columns.push(part.map((t) => t.value).join(" "));
      continue;
    }

    const colName = tokenIdentifierValue(first);
    if (colName !== undefined) {
      // Optional opclass or ASC/DESC/NULLS FIRST/LAST may follow; column name is still first
      const secondIsUnknownExpr =
        second !== undefined &&
        second.kind !== "word" &&
        second.kind !== "quoted_ident" &&
        !INDEX_MODIFIER_KEYWORDS.has(second.value);
      if (secondIsUnknownExpr) {
        hasExpression = true;
      }
      columns.push(colName);
    }
  }

  return { columns, hasExpression };
}

const FUNCTION_CLAUSE_STOP_WORDS = new Set([
  "as",
  "language",
  "security",
  "set",
  "immutable",
  "stable",
  "volatile",
  "strict",
  "called",
  "returns",
  "parallel",
  "cost",
  "rows",
  "leakproof",
  "not",
  "window",
  "transform",
  "support",
  "begin",
  "return",
]);

function normalizeFunctionArgSignature(tokens: readonly SqlToken[]): string {
  const parts = splitTopLevelCommas(tokens);
  const argTypes: string[] = [];
  for (const part of parts) {
    if (part.length === 0) {
      continue;
    }
    // Strip leading parameter mode (IN/OUT/INOUT/VARIADIC) and optional DEFAULT ...
    let i = 0;
    if (
      isKw(part[i], "in") ||
      isKw(part[i], "out") ||
      isKw(part[i], "inout") ||
      isKw(part[i], "variadic")
    ) {
      i += 1;
    }
    const end = part.findIndex(
      (tok, idx) => idx >= i && (isKw(tok, "default") || isSym(tok, "=")),
    );
    const slice = end === -1 ? part.slice(i) : part.slice(i, end);
    if (slice.length === 0) {
      continue;
    }
    // If more than 1 token and first isn't a multi-word type starter, treat first as param name
    const multiWordStarters = new Set([
      "double",
      "character",
      "bit",
      "time",
      "timestamp",
      "interval",
      "setof",
    ]);
    const typeTokens =
      slice.length >= 2 &&
      !(slice[0]?.kind === "word" && multiWordStarters.has(slice[0].value)) &&
      !isSym(slice[1], "(") &&
      !isSym(slice[1], "[") &&
      !isSym(slice[1], ".")
        ? slice.slice(1)
        : slice;
    argTypes.push(typeTokens.map((t) => t.value).join(" "));
  }
  return argTypes.join(",");
}

function parseSearchPathClause(
  tokens: readonly SqlToken[],
  startIndex: number,
): { readonly value: string; readonly nextIndex: number } {
  let i = startIndex;
  if (isSym(tokens[i], "=") || isKw(tokens[i], "to")) {
    i += 1;
  }
  const parts: string[] = [];
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined) {
      break;
    }
    if (tok.kind === "word" && FUNCTION_CLAUSE_STOP_WORDS.has(tok.value)) {
      break;
    }
    if (tok.kind === "dollar_string") {
      break;
    }
    if (tok.kind === "string") {
      parts.push(`'${tok.value}'`);
    } else if (tok.kind === "quoted_ident") {
      parts.push(`"${tok.value}"`);
    } else {
      parts.push(tok.value);
    }
    i += 1;
  }
  return {
    value: parts.join(" ").replace(/\s*,\s*/g, ", ").trim(),
    nextIndex: i,
  };
}

export function parseSearchPathEntries(searchPath: string): readonly string[] {
  const trimmed = searchPath.trim();
  if (trimmed === "''" || trimmed === '""') {
    return [];
  }
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== "''" && entry !== '""')
    .map((entry) => {
      if (
        (entry.startsWith("'") && entry.endsWith("'")) ||
        (entry.startsWith('"') && entry.endsWith('"'))
      ) {
        return entry.slice(1, -1);
      }
      return entry.toLowerCase();
    });
}

function formatTokensAsSql(tokens: readonly SqlToken[]): string {
  let out = "";
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) {
      continue;
    }
    const prev = tokens[i - 1];
    if (prev !== undefined && tok.start > prev.end) {
      out += " ";
    }
    out += tok.raw;
  }
  return out;
}

interface ParsedPolicyClauses {
  readonly usingTokens?: readonly SqlToken[];
  readonly usingRaw?: string;
  readonly usingLine?: number;
  readonly withCheckTokens?: readonly SqlToken[];
  readonly withCheckRaw?: string;
  readonly withCheckLine?: number;
}

function parsePolicyClauses(
  tokens: readonly SqlToken[],
  startIndex: number,
): ParsedPolicyClauses {
  let usingTokens: readonly SqlToken[] | undefined;
  let usingRaw: string | undefined;
  let usingLine: number | undefined;
  let withCheckTokens: readonly SqlToken[] | undefined;
  let withCheckRaw: string | undefined;
  let withCheckLine: number | undefined;

  let j = startIndex;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (tok === undefined) {
      break;
    }
    if (
      isKw(tok, "as") &&
      (isKw(tokens[j + 1], "permissive") || isKw(tokens[j + 1], "restrictive"))
    ) {
      j += 2;
      continue;
    }
    if (
      isKw(tok, "for") &&
      (isKw(tokens[j + 1], "all") ||
        isKw(tokens[j + 1], "select") ||
        isKw(tokens[j + 1], "insert") ||
        isKw(tokens[j + 1], "update") ||
        isKw(tokens[j + 1], "delete"))
    ) {
      j += 2;
      continue;
    }
    if (isKw(tok, "to")) {
      j += 1;
      while (
        j < tokens.length &&
        !isKw(tokens[j], "using") &&
        !(isKw(tokens[j], "with") && isKw(tokens[j + 1], "check"))
      ) {
        j += 1;
      }
      continue;
    }
    if (isKw(tok, "using") && isSym(tokens[j + 1], "(")) {
      const close = findMatchingParen(tokens, j + 1);
      if (close !== -1) {
        const inner = tokens.slice(j + 2, close);
        usingTokens = inner;
        usingRaw = formatTokensAsSql(inner);
        usingLine = inner[0]?.line ?? tok.line;
        j = close + 1;
        continue;
      }
    }
    if (
      isKw(tok, "with") &&
      isKw(tokens[j + 1], "check") &&
      isSym(tokens[j + 2], "(")
    ) {
      const close = findMatchingParen(tokens, j + 2);
      if (close !== -1) {
        const inner = tokens.slice(j + 3, close);
        withCheckTokens = inner;
        withCheckRaw = formatTokensAsSql(inner);
        withCheckLine = inner[0]?.line ?? tok.line;
        j = close + 1;
        continue;
      }
    }
    j += 1;
  }

  return {
    ...(usingTokens !== undefined ? { usingTokens } : {}),
    ...(usingRaw !== undefined ? { usingRaw } : {}),
    ...(usingLine !== undefined ? { usingLine } : {}),
    ...(withCheckTokens !== undefined ? { withCheckTokens } : {}),
    ...(withCheckRaw !== undefined ? { withCheckRaw } : {}),
    ...(withCheckLine !== undefined ? { withCheckLine } : {}),
  };
}

interface DoLoopRow {
  readonly value: string;
  readonly fields: Readonly<Record<string, string>>;
}

interface DoLoopFrame {
  readonly varName?: string;
  readonly rows?: readonly DoLoopRow[];
}

function findMatchingBracket(
  tokens: readonly SqlToken[],
  openIndex: number,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (isSym(tokens[i], "[")) {
      depth += 1;
    } else if (isSym(tokens[i], "]")) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findTopLevelKeyword(
  tokens: readonly SqlToken[],
  keyword: string,
  startIndex = 0,
): number {
  let parenDepth = 0;
  let bracketDepth = 0;
  let caseDepth = 0;
  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) {
      continue;
    }
    if (isSym(tok, "(")) {
      parenDepth += 1;
      continue;
    }
    if (isSym(tok, ")")) {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (isSym(tok, "[")) {
      bracketDepth += 1;
      continue;
    }
    if (isSym(tok, "]")) {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0) {
      if (keyword !== "case" && isKw(tok, "case")) {
        caseDepth += 1;
        continue;
      }
      if (caseDepth > 0 && isKw(tok, "end")) {
        caseDepth -= 1;
        continue;
      }
      if (caseDepth === 0 && isKw(tok, keyword)) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevelBySymbol(
  tokens: readonly SqlToken[],
  symbol: string,
): readonly (readonly SqlToken[])[] {
  const parts: SqlToken[][] = [];
  let current: SqlToken[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  for (const tok of tokens) {
    if (isSym(tok, "(")) {
      parenDepth += 1;
      current.push(tok);
    } else if (isSym(tok, ")")) {
      parenDepth = Math.max(0, parenDepth - 1);
      current.push(tok);
    } else if (isSym(tok, "[")) {
      bracketDepth += 1;
      current.push(tok);
    } else if (isSym(tok, "]")) {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current.push(tok);
    } else if (parenDepth === 0 && bracketDepth === 0 && isSym(tok, symbol)) {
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

function stripOuterParens(tokens: readonly SqlToken[]): readonly SqlToken[] {
  let current = tokens;
  while (
    current.length >= 2 &&
    isSym(current[0], "(") &&
    findMatchingParen(current, 0) === current.length - 1
  ) {
    current = current.slice(1, -1);
  }
  return current;
}

function parseSqlStringArrayExpr(
  rawTokens: readonly SqlToken[],
  arrayVars: ReadonlyMap<string, readonly string[]>,
): readonly string[] | undefined {
  const tokens = stripOuterParens(rawTokens);
  if (tokens.length === 0) {
    return undefined;
  }

  // ARRAY['a', 'b', ...]
  if (isKw(tokens[0], "array") && isSym(tokens[1], "[")) {
    const close = findMatchingBracket(tokens, 1);
    if (close !== -1) {
      const items: string[] = [];
      for (const part of splitTopLevelCommas(tokens.slice(2, close))) {
        const first = part[0];
        if (first !== undefined && (first.kind === "string" || first.kind === "dollar_string")) {
          items.push(first.value);
        }
      }
      return items;
    }
  }

  // string_to_array('a,b', ',')
  if (isKw(tokens[0], "string_to_array") && isSym(tokens[1], "(")) {
    const close = findMatchingParen(tokens, 1);
    if (close !== -1) {
      const args = splitTopLevelCommas(tokens.slice(2, close));
      const strTok = args[0]?.[0];
      const sepTok = args[1]?.[0];
      if (
        strTok !== undefined &&
        strTok.kind === "string" &&
        sepTok !== undefined &&
        sepTok.kind === "string" &&
        sepTok.value.length > 0
      ) {
        return strTok.value
          .split(sepTok.value)
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
      }
    }
  }

  // '{a,b,c}'[::text[]]
  const first = tokens[0];
  if (first !== undefined && first.kind === "string") {
    const trimmed = first.value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      if (inner.length === 0) {
        return [];
      }
      return inner
        .split(",")
        .map((part) => {
          const item = part.trim();
          if (item.startsWith('"') && item.endsWith('"') && item.length >= 2) {
            return item.slice(1, -1).replaceAll('""', '"');
          }
          return item;
        })
        .filter((s) => s.length > 0);
    }
  }

  // Variable reference: tables[::text[]]
  const ident = tokenIdentifierValue(first);
  if (ident !== undefined) {
    return arrayVars.get(ident);
  }

  return undefined;
}

function parseValuesTuples(
  tokens: readonly SqlToken[],
  startIndex: number,
): { readonly tuples: readonly (readonly string[])[]; readonly nextIndex: number } {
  const tuples: string[][] = [];
  let i = startIndex;
  while (i < tokens.length && isSym(tokens[i], "(")) {
    const close = findMatchingParen(tokens, i);
    if (close === -1) {
      break;
    }
    const vals: string[] = [];
    for (const part of splitTopLevelCommas(tokens.slice(i + 1, close))) {
      const tok = part[0];
      if (tok !== undefined && (tok.kind === "string" || tok.kind === "dollar_string")) {
        vals.push(tok.value);
      } else if (tok !== undefined) {
        vals.push(tok.value);
      }
    }
    if (vals.length > 0) {
      tuples.push(vals);
    }
    i = close + 1;
    if (isSym(tokens[i], ",")) {
      i += 1;
    } else {
      break;
    }
  }
  return { tuples, nextIndex: i };
}

function resolveForQueryRows(
  rawQueryTokens: readonly SqlToken[],
  arrayVars: ReadonlyMap<string, readonly string[]>,
  state: PostgresReplayState,
): readonly DoLoopRow[] | undefined {
  const queryTokens = stripOuterParens(rawQueryTokens);
  if (queryTokens.length === 0) {
    return undefined;
  }

  // 1. SELECT unnest(ARRAY[...]) [AS alias]
  for (let i = 0; i < queryTokens.length; i += 1) {
    if (isKw(queryTokens[i], "unnest") && isSym(queryTokens[i + 1], "(")) {
      const close = findMatchingParen(queryTokens, i + 1);
      if (close !== -1) {
        const items = parseSqlStringArrayExpr(
          queryTokens.slice(i + 2, close),
          arrayVars,
        );
        if (items !== undefined) {
          let alias: string | undefined;
          if (isKw(queryTokens[close + 1], "as")) {
            alias = tokenIdentifierValue(queryTokens[close + 2]);
          } else {
            const candidate = tokenIdentifierValue(queryTokens[close + 1]);
            if (
              candidate !== undefined &&
              candidate !== "from" &&
              candidate !== "where" &&
              candidate !== "order"
            ) {
              alias = candidate;
            }
          }
          return items.map((item) => ({
            value: item,
            fields: {
              unnest: item,
              ...(alias !== undefined ? { [alias]: item } : {}),
            },
          }));
        }
      }
    }
  }

  // 2. VALUES ('t1'), ('t2') or SELECT ... FROM (VALUES (...)) AS v(c1, c2)
  for (let i = 0; i < queryTokens.length; i += 1) {
    if (isKw(queryTokens[i], "values")) {
      const { tuples, nextIndex } = parseValuesTuples(queryTokens, i + 1);
      if (tuples.length === 0) {
        continue;
      }
      // Look for optional alias column list after closing paren: ) [AS] v(col1, col2)
      let aliasCols: readonly string[] = [];
      let scanIdx = nextIndex;
      if (isSym(queryTokens[scanIdx], ")")) {
        scanIdx += 1;
      }
      if (isKw(queryTokens[scanIdx], "as")) {
        scanIdx += 1;
      }
      if (tokenIdentifierValue(queryTokens[scanIdx]) !== undefined) {
        scanIdx += 1;
        if (isSym(queryTokens[scanIdx], "(")) {
          const closeCols = findMatchingParen(queryTokens, scanIdx);
          if (closeCols !== -1) {
            aliasCols = parseColumnNameList(queryTokens.slice(scanIdx + 1, closeCols));
          }
        }
      }
      const tableColNames = new Set([
        "table_name",
        "tablename",
        "tbl",
        "table",
        "relname",
        "name",
      ]);
      return tuples.map((vals) => {
        const fields: Record<string, string> = {};
        for (let idx = 0; idx < vals.length; idx += 1) {
          const val = vals[idx];
          if (val === undefined) {
            continue;
          }
          fields[`column${idx + 1}`] = val;
          const colName = aliasCols[idx];
          if (colName !== undefined) {
            fields[colName] = val;
          }
        }
        let primary = vals[vals.length - 1] ?? "";
        for (let idx = 0; idx < aliasCols.length; idx += 1) {
          const colName = aliasCols[idx];
          if (colName !== undefined && tableColNames.has(colName)) {
            primary = vals[idx] ?? primary;
            break;
          }
        }
        return { value: primary, fields };
      });
    }
  }

  // 3. Catalog queries (pg_tables, information_schema.tables/columns, pg_class)
  const referencesCatalog = queryTokens.some(
    (tok, idx) =>
      isKw(tok, "pg_tables") ||
      isKw(tok, "pg_class") ||
      (isKw(tok, "information_schema") &&
        isSym(queryTokens[idx + 1], ".") &&
        (isKw(queryTokens[idx + 2], "tables") ||
          isKw(queryTokens[idx + 2], "columns"))),
  );

  if (referencesCatalog) {
    let schemaFilter: string | undefined;
    let explicitTables: readonly string[] | undefined;
    const excludedTables = new Set<string>();
    const requiredColumns = new Set<string>();

    const tableFieldNames = new Set(["tablename", "table_name", "relname"]);
    const schemaFieldNames = new Set(["schemaname", "table_schema", "nspname"]);

    for (let i = 0; i < queryTokens.length; i += 1) {
      const ident = tokenIdentifierValue(queryTokens[i]);
      if (ident === undefined) {
        continue;
      }
      // Handle optional table alias prefix like t.tablename
      const isField =
        tableFieldNames.has(ident) ||
        schemaFieldNames.has(ident) ||
        ident === "column_name";
      if (!isField) {
        continue;
      }
      if (schemaFieldNames.has(ident) && isSym(queryTokens[i + 1], "=")) {
        const rhs = queryTokens[i + 2];
        if (rhs !== undefined && rhs.kind === "string") {
          schemaFilter = normalizeSqlIdentifier(rhs.value);
        }
      } else if (ident === "column_name") {
        if (isSym(queryTokens[i + 1], "=")) {
          const rhs = queryTokens[i + 2];
          if (rhs !== undefined && rhs.kind === "string") {
            requiredColumns.add(normalizeSqlIdentifier(rhs.value));
          }
        } else if (isKw(queryTokens[i + 1], "in") && isSym(queryTokens[i + 2], "(")) {
          const close = findMatchingParen(queryTokens, i + 2);
          if (close !== -1) {
            for (const part of splitTopLevelCommas(queryTokens.slice(i + 3, close))) {
              const tok = part[0];
              if (tok !== undefined && tok.kind === "string") {
                requiredColumns.add(normalizeSqlIdentifier(tok.value));
              }
            }
          }
        }
      } else if (tableFieldNames.has(ident)) {
        if (isKw(queryTokens[i + 1], "not") && isKw(queryTokens[i + 2], "in") && isSym(queryTokens[i + 3], "(")) {
          const close = findMatchingParen(queryTokens, i + 3);
          if (close !== -1) {
            for (const part of splitTopLevelCommas(queryTokens.slice(i + 4, close))) {
              const tok = part[0];
              if (tok !== undefined && tok.kind === "string") {
                excludedTables.add(normalizeSqlIdentifier(tok.value));
              }
            }
          }
        } else if (isKw(queryTokens[i + 1], "in") && isSym(queryTokens[i + 2], "(")) {
          const close = findMatchingParen(queryTokens, i + 2);
          if (close !== -1) {
            const names: string[] = [];
            for (const part of splitTopLevelCommas(queryTokens.slice(i + 3, close))) {
              const tok = part[0];
              if (tok !== undefined && tok.kind === "string") {
                names.push(tok.value);
              }
            }
            if (names.length > 0) {
              explicitTables = names;
            }
          }
        } else if (
          isSym(queryTokens[i + 1], "=") &&
          isKw(queryTokens[i + 2], "any") &&
          isSym(queryTokens[i + 3], "(")
        ) {
          const close = findMatchingParen(queryTokens, i + 3);
          if (close !== -1) {
            const items = parseSqlStringArrayExpr(
              queryTokens.slice(i + 4, close),
              arrayVars,
            );
            if (items !== undefined) {
              explicitTables = items;
            }
          }
        } else if (
          (isSym(queryTokens[i + 1], "<>") || isSym(queryTokens[i + 1], "!=")) &&
          queryTokens[i + 2]?.kind === "string"
        ) {
          excludedTables.add(normalizeSqlIdentifier(queryTokens[i + 2]?.value ?? ""));
        }
      }
    }

    if (explicitTables !== undefined) {
      const schema = schemaFilter ?? "public";
      return explicitTables
        .filter((name) => !excludedTables.has(normalizeSqlIdentifier(name)))
        .map((name) => ({
          value: name,
          fields: {
            tablename: name,
            table_name: name,
            relname: name,
            schemaname: schema,
            table_schema: schema,
            nspname: schema,
          },
        }));
    }

    const matched: DoLoopRow[] = [];
    for (const table of state.tables.values()) {
      if (table.isTemp) {
        continue;
      }
      if (schemaFilter !== undefined && table.schema !== schemaFilter) {
        continue;
      }
      if (excludedTables.has(table.name)) {
        continue;
      }
      if (requiredColumns.size > 0) {
        let hasCol = false;
        for (const col of requiredColumns) {
          if (table.columns.has(col)) {
            hasCol = true;
            break;
          }
        }
        if (!hasCol) {
          continue;
        }
      }
      matched.push({
        value: table.name,
        fields: {
          tablename: table.name,
          table_name: table.name,
          relname: table.name,
          schemaname: table.schema,
          table_schema: table.schema,
          nspname: table.schema,
        },
      });
    }
    return matched;
  }

  return undefined;
}

function formatPgIdent(ident: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(ident)) {
    return ident;
  }
  return `"${ident.replaceAll('"', '""')}"`;
}

function applyPgFormat(
  template: string,
  args: readonly (string | undefined)[],
): string {
  let nextArg = 0;
  return template.replace(
    /%(?:%|(?:(\d+)\$)?-?(?:\d+)?([sIL]))/g,
    (match, posStr: string | undefined, spec: string | undefined) => {
      if (match === "%%") {
        return "%";
      }
      if (spec === undefined) {
        return match;
      }
      const idx = posStr !== undefined ? Number(posStr) - 1 : nextArg++;
      const val = args[idx];
      if (val === undefined) {
        return match;
      }
      if (spec === "I") {
        return formatPgIdent(val);
      }
      if (spec === "L") {
        return `'${val.replaceAll("'", "''")}'`;
      }
      return val;
    },
  );
}

function stripTrailingTypeCast(tokens: readonly SqlToken[]): readonly SqlToken[] {
  let end = tokens.length;
  while (end >= 3) {
    let castIdx = -1;
    let depth = 0;
    for (let i = 0; i < end; i += 1) {
      if (isSym(tokens[i], "(")) {
        depth += 1;
      } else if (isSym(tokens[i], ")")) {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && isSym(tokens[i], "::")) {
        castIdx = i;
      }
    }
    if (castIdx > 0) {
      end = castIdx;
    } else {
      break;
    }
  }
  return tokens.slice(0, end);
}

function evaluatePlpgsqlStringAtom(
  rawTokens: readonly SqlToken[],
  env: ReadonlyMap<string, DoLoopRow>,
): string | undefined {
  const tokens = stripTrailingTypeCast(stripOuterParens(rawTokens));
  if (tokens.length === 0) {
    return undefined;
  }

  // String or dollar-string literal
  if (
    tokens.length === 1 &&
    tokens[0] !== undefined &&
    (tokens[0].kind === "string" || tokens[0].kind === "dollar_string")
  ) {
    return tokens[0].value;
  }

  // format(...) or pg_catalog.format(...)
  let formatOpenIdx = -1;
  if (isKw(tokens[0], "format") && isSym(tokens[1], "(")) {
    formatOpenIdx = 1;
  } else if (
    isKw(tokens[0], "pg_catalog") &&
    isSym(tokens[1], ".") &&
    isKw(tokens[2], "format") &&
    isSym(tokens[3], "(")
  ) {
    formatOpenIdx = 3;
  }
  if (formatOpenIdx !== -1) {
    const close = findMatchingParen(tokens, formatOpenIdx);
    if (close !== -1) {
      const argSlices = splitTopLevelCommas(tokens.slice(formatOpenIdx + 1, close));
      const templateArg = argSlices[0];
      if (templateArg === undefined) {
        return undefined;
      }
      const template = evaluatePlpgsqlStringExpr(templateArg, env);
      if (template === undefined) {
        return undefined;
      }
      const evaluatedArgs = argSlices
        .slice(1)
        .map((slice) => evaluatePlpgsqlStringExpr(slice, env));
      return applyPgFormat(template, evaluatedArgs);
    }
  }

  // quote_ident(...) / quote_literal(...)
  if (
    (isKw(tokens[0], "quote_ident") || isKw(tokens[0], "quote_literal")) &&
    isSym(tokens[1], "(")
  ) {
    const close = findMatchingParen(tokens, 1);
    if (close !== -1) {
      const inner = evaluatePlpgsqlStringExpr(tokens.slice(2, close), env);
      if (inner === undefined) {
        return undefined;
      }
      return isKw(tokens[0], "quote_ident")
        ? formatPgIdent(inner)
        : `'${inner.replaceAll("'", "''")}'`;
    }
  }

  // Loop variable: varName or varName.fieldName
  const firstIdent = tokenIdentifierValue(tokens[0]);
  if (firstIdent !== undefined) {
    const binding = env.get(firstIdent);
    if (binding !== undefined) {
      if (tokens.length === 1) {
        return binding.value;
      }
      if (tokens.length === 3 && isSym(tokens[1], ".")) {
        const field = tokenIdentifierValue(tokens[2]);
        if (field !== undefined) {
          return binding.fields[field] ?? binding.value;
        }
      }
    }
  }

  return undefined;
}

function evaluatePlpgsqlStringExpr(
  rawTokens: readonly SqlToken[],
  env: ReadonlyMap<string, DoLoopRow>,
): string | undefined {
  const tokens = stripOuterParens(rawTokens);
  if (tokens.length === 0) {
    return undefined;
  }
  const parts = splitTopLevelBySymbol(tokens, "||");
  if (parts.length === 1) {
    return evaluatePlpgsqlStringAtom(parts[0] ?? [], env);
  }
  let combined = "";
  for (const part of parts) {
    const evaluated = evaluatePlpgsqlStringAtom(part, env);
    if (evaluated === undefined) {
      return undefined;
    }
    combined += evaluated;
  }
  return combined;
}

function expandLoopCombinations(
  loopStack: readonly DoLoopFrame[],
): readonly ReadonlyMap<string, DoLoopRow>[] {
  let envs: Map<string, DoLoopRow>[] = [new Map()];
  for (const frame of loopStack) {
    if (frame.varName === undefined || frame.rows === undefined) {
      continue;
    }
    if (frame.rows.length === 0) {
      return [];
    }
    const nextEnvs: Map<string, DoLoopRow>[] = [];
    for (const env of envs) {
      for (const row of frame.rows) {
        const copy = new Map(env);
        copy.set(frame.varName, row);
        nextEnvs.push(copy);
        if (nextEnvs.length >= 2000) {
          return nextEnvs;
        }
      }
    }
    envs = nextEnvs;
  }
  return envs;
}

function findExecuteTemplateLine(
  exprTokens: readonly SqlToken[],
  fallbackLine: number,
): number {
  let formatOpenIdx = -1;
  if (isKw(exprTokens[0], "format") && isSym(exprTokens[1], "(")) {
    formatOpenIdx = 1;
  } else if (
    isKw(exprTokens[0], "pg_catalog") &&
    isSym(exprTokens[1], ".") &&
    isKw(exprTokens[2], "format") &&
    isSym(exprTokens[3], "(")
  ) {
    formatOpenIdx = 3;
  }
  if (formatOpenIdx !== -1) {
    const firstArg = exprTokens[formatOpenIdx + 1];
    if (
      firstArg !== undefined &&
      (firstArg.kind === "string" || firstArg.kind === "dollar_string")
    ) {
      return firstArg.line;
    }
  }
  return exprTokens[0]?.line ?? fallbackLine;
}

function applyDoBlockToState(
  stmt: SqlStatement,
  file: string,
  state: PostgresReplayState,
  defaultRevokedSchemas: Set<string>,
  autoIndexCounter: { value: number },
): void {
  for (const tok of stmt.tokens) {
    if (tok.kind !== "dollar_string" && tok.kind !== "string") {
      continue;
    }
    const innerStatements = splitSqlStatements(tok.value, tok.line);
    const arrayVars = new Map<string, readonly string[]>();
    const loopStack: DoLoopFrame[] = [];

    for (const innerStmt of innerStatements) {
      let rem = innerStmt.tokens;
      if (rem.length === 0) {
        continue;
      }

      // END LOOP;
      if (isKw(rem[0], "end") && isKw(rem[1], "loop")) {
        loopStack.pop();
        continue;
      }

      // DECLARE / variable array assignment: [DECLARE] name [type] := ARRAY[...]
      const declTokens = isKw(rem[0], "declare") || isKw(rem[0], "begin") ? rem.slice(1) : rem;
      const declHead = declTokens[0];
      const canBeVarDecl =
        declHead !== undefined &&
        (declHead.kind === "word" || declHead.kind === "quoted_ident") &&
        !DO_BLOCK_DDL_START_KEYWORDS.has(declHead.value) &&
        declHead.value !== "if" &&
        declHead.value !== "elsif" &&
        declHead.value !== "for" &&
        declHead.value !== "foreach" &&
        declHead.value !== "while" &&
        declHead.value !== "execute" &&
        declHead.value !== "select";
      const assignIdx = canBeVarDecl
        ? declTokens.findIndex(
            (t) => isSym(t, ":=") || isKw(t, "default") || isSym(t, "="),
          )
        : -1;
      if (assignIdx > 0) {
        const varName = tokenIdentifierValue(declTokens[0]);
        const rhsArray = parseSqlStringArrayExpr(
          declTokens.slice(assignIdx + 1),
          arrayVars,
        );
        if (varName !== undefined && rhsArray !== undefined) {
          arrayVars.set(varName, rhsArray);
          continue;
        }
      }

      // Strip PL/pgSQL control headers and open any FOREACH / FOR loops
      let progressed = true;
      while (progressed && rem.length > 0) {
        progressed = false;

        // Optional <<label>>
        if (
          isSym(rem[0], "<") &&
          isSym(rem[1], "<") &&
          tokenIdentifierValue(rem[2]) !== undefined &&
          isSym(rem[3], ">") &&
          isSym(rem[4], ">")
        ) {
          rem = rem.slice(5);
          progressed = true;
          continue;
        }

        if (
          isKw(rem[0], "begin") ||
          isKw(rem[0], "else") ||
          isKw(rem[0], "declare") ||
          isKw(rem[0], "exception")
        ) {
          rem = rem.slice(1);
          progressed = true;
          continue;
        }

        if (isKw(rem[0], "if") || isKw(rem[0], "elsif") || isKw(rem[0], "when")) {
          const thenIdx = findTopLevelKeyword(rem, "then", 1);
          if (thenIdx !== -1) {
            rem = rem.slice(thenIdx + 1);
            progressed = true;
            continue;
          }
        }

        if (isKw(rem[0], "foreach")) {
          const loopIdx = findTopLevelKeyword(rem, "loop", 1);
          if (loopIdx !== -1) {
            const varName = tokenIdentifierValue(rem[1]);
            const inIdx = findTopLevelKeyword(rem, "in", 2);
            let rows: readonly DoLoopRow[] | undefined;
            if (
              varName !== undefined &&
              inIdx !== -1 &&
              inIdx < loopIdx &&
              isKw(rem[inIdx + 1], "array")
            ) {
              const items = parseSqlStringArrayExpr(
                rem.slice(inIdx + 2, loopIdx),
                arrayVars,
              );
              if (items !== undefined) {
                rows = items.map((value) => ({ value, fields: {} }));
              }
            }
            loopStack.push({
              ...(varName !== undefined ? { varName } : {}),
              ...(rows !== undefined ? { rows } : {}),
            });
            rem = rem.slice(loopIdx + 1);
            progressed = true;
            continue;
          }
        }

        if (isKw(rem[0], "for")) {
          const loopIdx = findTopLevelKeyword(rem, "loop", 1);
          if (loopIdx !== -1) {
            const varName = tokenIdentifierValue(rem[1]);
            const inIdx = findTopLevelKeyword(rem, "in", 2);
            let rows: readonly DoLoopRow[] | undefined;
            if (varName !== undefined && inIdx !== -1 && inIdx < loopIdx) {
              rows = resolveForQueryRows(
                rem.slice(inIdx + 1, loopIdx),
                arrayVars,
                state,
              );
            }
            loopStack.push({
              ...(varName !== undefined ? { varName } : {}),
              ...(rows !== undefined ? { rows } : {}),
            });
            rem = rem.slice(loopIdx + 1);
            progressed = true;
            continue;
          }
        }

        if (isKw(rem[0], "while") || isKw(rem[0], "loop")) {
          const loopIdx = isKw(rem[0], "loop")
            ? 0
            : findTopLevelKeyword(rem, "loop", 1);
          if (loopIdx !== -1) {
            loopStack.push({});
            rem = rem.slice(loopIdx + 1);
            progressed = true;
            continue;
          }
        }
      }

      if (rem.length === 0) {
        continue;
      }

      // Dynamic SQL: EXECUTE <expr> [INTO ...] [USING ...]
      if (isKw(rem[0], "execute")) {
        let exprEnd = rem.length;
        const intoIdx = findTopLevelKeyword(rem, "into", 1);
        const usingIdx = findTopLevelKeyword(rem, "using", 1);
        if (intoIdx !== -1 && intoIdx < exprEnd) {
          exprEnd = intoIdx;
        }
        if (usingIdx !== -1 && usingIdx < exprEnd) {
          exprEnd = usingIdx;
        }
        const exprTokens = rem.slice(1, exprEnd);
        const baseLine = findExecuteTemplateLine(exprTokens, rem[0]?.line ?? stmt.line);

        for (const env of expandLoopCombinations(loopStack)) {
          const expandedSql = evaluatePlpgsqlStringExpr(exprTokens, env);
          if (expandedSql === undefined || expandedSql.trim().length === 0) {
            continue;
          }
          for (const dynamicStmt of splitSqlStatements(expandedSql, baseLine)) {
            applyStatementToState(
              dynamicStmt,
              file,
              state,
              defaultRevokedSchemas,
              autoIndexCounter,
            );
          }
        }
        continue;
      }

      // Static DDL inside DO block
      const head = rem[0];
      const tail = rem[rem.length - 1];
      if (
        head !== undefined &&
        tail !== undefined &&
        head.kind === "word" &&
        DO_BLOCK_DDL_START_KEYWORDS.has(head.value)
      ) {
        applyStatementToState(
          {
            ...innerStmt,
            tokens: rem,
            line: head.line,
            endLine: tail.line,
            comments: [...stmt.comments, ...innerStmt.comments],
          },
          file,
          state,
          defaultRevokedSchemas,
          autoIndexCounter,
        );
      }
    }
  }
}

function applyStatementToState(
  stmt: SqlStatement,
  file: string,
  state: PostgresReplayState,
  defaultRevokedSchemas: Set<string>,
  autoIndexCounter: { value: number },
): void {
  const tokens = stmt.tokens;
  if (tokens.length === 0) {
    return;
  }

  // Replay statements inside DO $$ ... $$ blocks (including dynamic EXECUTE format() loops).
  if (isKw(tokens[0], "do")) {
    applyDoBlockToState(
      stmt,
      file,
      state,
      defaultRevokedSchemas,
      autoIndexCounter,
    );
    return;
  }

  // CREATE ...
  if (isKw(tokens[0], "create")) {
    let i = 1;
    let orReplace = false;
    let isTemp = false;
    let isUnique = false;

    while (i < tokens.length) {
      if (isKw(tokens[i], "or") && isKw(tokens[i + 1], "replace")) {
        orReplace = true;
        i += 2;
      } else if (isKw(tokens[i], "temp") || isKw(tokens[i], "temporary")) {
        isTemp = true;
        i += 1;
      } else if (isKw(tokens[i], "unlogged") || isKw(tokens[i], "local") || isKw(tokens[i], "global")) {
        i += 1;
      } else if (isKw(tokens[i], "unique")) {
        isUnique = true;
        i += 1;
      } else {
        break;
      }
    }

    // CREATE TABLE
    if (isKw(tokens[i], "table")) {
      i += 1;
      let ifNotExists = false;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "not") && isKw(tokens[i + 2], "exists")) {
        ifNotExists = true;
        i += 3;
      }
      const parsedName = parseQualifiedName(tokens, i);
      if (parsedName === undefined) {
        return;
      }
      if (ifNotExists && state.tables.has(parsedName.qualified)) {
        return;
      }
      i = parsedName.nextIndex;
      const table: PgTableState = {
        schema: parsedName.schema,
        name: parsedName.name,
        qualified: parsedName.qualified,
        isTemp,
        file,
        line: stmt.line,
        columns: new Map(),
        primaryKeyColumns: [],
        uniqueConstraints: [],
        foreignKeys: [],
        rlsEnabled: false,
        rlsForced: false,
        policies: new Map(),
      };

      if (isSym(tokens[i], "(")) {
        const close = findMatchingParen(tokens, i);
        if (close !== -1) {
          const bodyTokens = tokens.slice(i + 1, close);
          for (const item of splitTopLevelCommas(bodyTokens)) {
            if (item.length === 0) {
              continue;
            }
            if (!parseTableConstraintIntoTable(table, item, file)) {
              parseColumnDefinitionIntoTable(table, item, file);
            }
          }
        }
      }

      state.tables.set(table.qualified, table);
      return;
    }

    // CREATE [UNIQUE] INDEX
    if (isKw(tokens[i], "index")) {
      i += 1;
      if (isKw(tokens[i], "concurrently")) {
        i += 1;
      }
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "not") && isKw(tokens[i + 2], "exists")) {
        i += 3;
      }
      let rawIndexName: string | undefined;
      if (!isKw(tokens[i], "on")) {
        const parsedIdx = parseQualifiedName(tokens, i);
        if (parsedIdx !== undefined) {
          rawIndexName = parsedIdx.name;
          i = parsedIdx.nextIndex;
        }
      }

      if (!isKw(tokens[i], "on")) {
        return;
      }
      i += 1;
      if (isKw(tokens[i], "only")) {
        i += 1;
      }
      const tableName = parseQualifiedName(tokens, i);
      if (tableName === undefined) {
        return;
      }
      i = tableName.nextIndex;

      let indexName: string;
      if (rawIndexName !== undefined) {
        indexName = `${tableName.schema}.${rawIndexName}`;
      } else {
        autoIndexCounter.value += 1;
        indexName = `${tableName.schema}.__unnamed_idx_${autoIndexCounter.value}`;
      }

      let method = "btree";
      if (isKw(tokens[i], "using")) {
        const m = tokenIdentifierValue(tokens[i + 1]);
        if (m !== undefined) {
          method = m.toLowerCase();
        }
        i += 2;
      }

      if (!isSym(tokens[i], "(")) {
        return;
      }
      const close = findMatchingParen(tokens, i);
      if (close === -1) {
        return;
      }
      const { columns, hasExpression } = parseIndexColumns(tokens.slice(i + 1, close));
      const trailing = tokens.slice(close + 1);
      const isPartial = trailing.some((tok) => isKw(tok, "where"));

      state.indexes.set(indexName, {
        name: indexName,
        table: tableName.qualified,
        columns,
        hasExpression,
        method,
        unique: isUnique,
        isPartial,
        file,
        line: stmt.line,
      });
      return;
    }

    // CREATE POLICY name ON table ...
    if (isKw(tokens[i], "policy")) {
      const policyName = tokenIdentifierValue(tokens[i + 1]);
      if (policyName === undefined || !isKw(tokens[i + 2], "on")) {
        return;
      }
      const tableName = parseQualifiedName(tokens, i + 3);
      if (tableName === undefined) {
        return;
      }
      const table = state.tables.get(tableName.qualified);
      if (table !== undefined) {
        const clauses = parsePolicyClauses(tokens, tableName.nextIndex);
        table.policies.set(policyName, {
          name: policyName,
          file,
          line: stmt.line,
          ...(clauses.usingTokens !== undefined
            ? {
                usingTokens: clauses.usingTokens,
                ...(clauses.usingRaw !== undefined ? { usingRaw: clauses.usingRaw } : {}),
                usingFile: file,
                usingLine: clauses.usingLine ?? stmt.line,
              }
            : {}),
          ...(clauses.withCheckTokens !== undefined
            ? {
                withCheckTokens: clauses.withCheckTokens,
                ...(clauses.withCheckRaw !== undefined ? { withCheckRaw: clauses.withCheckRaw } : {}),
                withCheckFile: file,
                withCheckLine: clauses.withCheckLine ?? stmt.line,
              }
            : {}),
        });
      }
      return;
    }

    // CREATE [OR REPLACE] FUNCTION
    if (isKw(tokens[i], "function")) {
      i += 1;
      const fnName = parseQualifiedName(tokens, i);
      if (fnName === undefined) {
        return;
      }
      i = fnName.nextIndex;
      let argSignature = "";
      if (isSym(tokens[i], "(")) {
        const close = findMatchingParen(tokens, i);
        if (close !== -1) {
          argSignature = normalizeFunctionArgSignature(tokens.slice(i + 1, close));
          i = close + 1;
        }
      }
      const signatureKey = `${fnName.qualified}(${argSignature})`;
      const previous = orReplace ? state.functions.get(signatureKey) : undefined;

      let securityDefiner = false;
      let searchPath: string | undefined;

      for (let j = i; j < tokens.length; j += 1) {
        if (isKw(tokens[j], "security") && isKw(tokens[j + 1], "definer")) {
          securityDefiner = true;
          j += 1;
          continue;
        }
        if (isKw(tokens[j], "security") && isKw(tokens[j + 1], "invoker")) {
          securityDefiner = false;
          j += 1;
          continue;
        }
        if (isKw(tokens[j], "set") && isKw(tokens[j + 1], "search_path")) {
          const parsed = parseSearchPathClause(tokens, j + 2);
          searchPath = parsed.value;
          j = parsed.nextIndex - 1;
          continue;
        }
      }

      const defaultRevoked =
        defaultRevokedSchemas.has("*") ||
        defaultRevokedSchemas.has(fnName.schema);

      state.functions.set(signatureKey, {
        schema: fnName.schema,
        name: fnName.name,
        qualified: fnName.qualified,
        argSignature,
        signatureKey,
        securityDefiner,
        ...(searchPath !== undefined ? { searchPath } : {}),
        revokedFromPublic: previous?.revokedFromPublic ?? defaultRevoked,
        file,
        line: stmt.line,
      });
      return;
    }
    return;
  }

  // ALTER ...
  if (isKw(tokens[0], "alter")) {
    // ALTER TABLE
    if (isKw(tokens[1], "table")) {
      let i = 2;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      if (isKw(tokens[i], "only")) {
        i += 1;
      }
      const tableName = parseQualifiedName(tokens, i);
      if (tableName === undefined) {
        return;
      }
      const table = state.tables.get(tableName.qualified);
      if (table === undefined) {
        return;
      }
      const actions = splitTopLevelCommas(tokens.slice(tableName.nextIndex));
      for (const action of actions) {
        if (action.length === 0) {
          continue;
        }
        // ENABLE / DISABLE / FORCE / NO FORCE ROW LEVEL SECURITY
        if (
          isKw(action[0], "enable") &&
          isKw(action[1], "row") &&
          isKw(action[2], "level") &&
          isKw(action[3], "security")
        ) {
          table.rlsEnabled = true;
          continue;
        }
        if (
          isKw(action[0], "disable") &&
          isKw(action[1], "row") &&
          isKw(action[2], "level") &&
          isKw(action[3], "security")
        ) {
          table.rlsEnabled = false;
          continue;
        }
        if (
          isKw(action[0], "force") &&
          isKw(action[1], "row") &&
          isKw(action[2], "level") &&
          isKw(action[3], "security")
        ) {
          table.rlsForced = true;
          continue;
        }
        if (
          isKw(action[0], "no") &&
          isKw(action[1], "force") &&
          isKw(action[2], "row") &&
          isKw(action[3], "level") &&
          isKw(action[4], "security")
        ) {
          table.rlsForced = false;
          continue;
        }

        // ADD [COLUMN | CONSTRAINT | PRIMARY KEY | UNIQUE | FOREIGN KEY]
        if (isKw(action[0], "add")) {
          let k = 1;
          if (isKw(action[k], "column")) {
            k += 1;
            if (
              isKw(action[k], "if") &&
              isKw(action[k + 1], "not") &&
              isKw(action[k + 2], "exists")
            ) {
              k += 3;
            }
            parseColumnDefinitionIntoTable(table, action.slice(k), file);
            continue;
          }
          if (parseTableConstraintIntoTable(table, action.slice(k), file)) {
            continue;
          }
          if (
            isKw(action[k], "if") &&
            isKw(action[k + 1], "not") &&
            isKw(action[k + 2], "exists")
          ) {
            k += 3;
          }
          parseColumnDefinitionIntoTable(table, action.slice(k), file);
          continue;
        }

        // DROP [COLUMN | CONSTRAINT]
        if (isKw(action[0], "drop")) {
          if (isKw(action[1], "constraint")) {
            let k = 2;
            if (isKw(action[k], "if") && isKw(action[k + 1], "exists")) {
              k += 2;
            }
            const cname = tokenIdentifierValue(action[k]);
            if (cname !== undefined) {
              for (let idx = table.foreignKeys.length - 1; idx >= 0; idx -= 1) {
                if (table.foreignKeys[idx]?.name === cname) {
                  table.foreignKeys.splice(idx, 1);
                }
              }
              for (let idx = table.uniqueConstraints.length - 1; idx >= 0; idx -= 1) {
                if (table.uniqueConstraints[idx]?.name === cname) {
                  table.uniqueConstraints.splice(idx, 1);
                }
              }
            }
            continue;
          }
          let k = isKw(action[1], "column") ? 2 : 1;
          if (isKw(action[k], "if") && isKw(action[k + 1], "exists")) {
            k += 2;
          }
          const colName = tokenIdentifierValue(action[k]);
          if (colName !== undefined) {
            table.columns.delete(colName);
          }
          continue;
        }

        // ALTER [COLUMN] col [SET DATA] TYPE new_type
        if (isKw(action[0], "alter")) {
          let k = isKw(action[1], "column") ? 2 : 1;
          const colName = tokenIdentifierValue(action[k]);
          if (colName !== undefined) {
            k += 1;
            if (isKw(action[k], "set") && isKw(action[k + 1], "data")) {
              k += 2;
            }
            if (isKw(action[k], "type")) {
              const parsedType = parseColumnType(action, k + 1);
              const existing = table.columns.get(colName);
              table.columns.set(colName, {
                name: colName,
                typeName: parsedType.typeName,
                rawType: parsedType.rawType,
                file,
                line: existing?.line ?? stmt.line,
              });
            }
          }
          continue;
        }

        // RENAME [COLUMN old TO new | TO new_table]
        if (isKw(action[0], "rename")) {
          if (isKw(action[1], "to")) {
            const newName = tokenIdentifierValue(action[2]);
            if (newName !== undefined) {
              const oldQualified = table.qualified;
              const nextQualified = `${table.schema}.${newName}`;
              state.tables.delete(oldQualified);
              table.name = newName;
              table.qualified = nextQualified;
              state.tables.set(nextQualified, table);
              for (const index of state.indexes.values()) {
                if (index.table === oldQualified) {
                  index.table = nextQualified;
                }
              }
            }
          } else {
            let k = isKw(action[1], "column") ? 2 : 1;
            const oldCol = tokenIdentifierValue(action[k]);
            if (oldCol !== undefined && isKw(action[k + 1], "to")) {
              const newCol = tokenIdentifierValue(action[k + 2]);
              const existing = table.columns.get(oldCol);
              if (newCol !== undefined && existing !== undefined) {
                table.columns.delete(oldCol);
                table.columns.set(newCol, { ...existing, name: newCol });
              }
            }
          }
        }
      }
      return;
    }

    // ALTER POLICY name ON table [RENAME TO new_name | [TO ...] [USING (...)] [WITH CHECK (...)]]
    if (isKw(tokens[1], "policy")) {
      const policyName = tokenIdentifierValue(tokens[2]);
      if (policyName === undefined || !isKw(tokens[3], "on")) {
        return;
      }
      const tableName = parseQualifiedName(tokens, 4);
      if (tableName === undefined) {
        return;
      }
      const table = state.tables.get(tableName.qualified);
      if (table === undefined) {
        return;
      }
      const existing = table.policies.get(policyName);
      if (existing === undefined) {
        return;
      }
      const nextIdx = tableName.nextIndex;
      if (isKw(tokens[nextIdx], "rename") && isKw(tokens[nextIdx + 1], "to")) {
        const newName = tokenIdentifierValue(tokens[nextIdx + 2]);
        if (newName !== undefined) {
          table.policies.delete(policyName);
          table.policies.set(newName, {
            ...existing,
            name: newName,
          });
        }
        return;
      }
      const clauses = parsePolicyClauses(tokens, nextIdx);
      if (clauses.usingTokens !== undefined || clauses.withCheckTokens !== undefined) {
        table.policies.set(policyName, {
          ...existing,
          file,
          line: stmt.line,
          ...(clauses.usingTokens !== undefined
            ? {
                usingTokens: clauses.usingTokens,
                ...(clauses.usingRaw !== undefined ? { usingRaw: clauses.usingRaw } : {}),
                usingFile: file,
                usingLine: clauses.usingLine ?? stmt.line,
              }
            : {}),
          ...(clauses.withCheckTokens !== undefined
            ? {
                withCheckTokens: clauses.withCheckTokens,
                ...(clauses.withCheckRaw !== undefined ? { withCheckRaw: clauses.withCheckRaw } : {}),
                withCheckFile: file,
                withCheckLine: clauses.withCheckLine ?? stmt.line,
              }
            : {}),
        });
      }
      return;
    }

    // ALTER FUNCTION [schema.]name[(args)] ...
    if (isKw(tokens[1], "function")) {
      const fnName = parseQualifiedName(tokens, 2);
      if (fnName === undefined) {
        return;
      }
      let i = fnName.nextIndex;
      let argSignature: string | undefined;
      if (isSym(tokens[i], "(")) {
        const close = findMatchingParen(tokens, i);
        if (close !== -1) {
          argSignature = normalizeFunctionArgSignature(tokens.slice(i + 1, close));
          i = close + 1;
        }
      }

      const targets: PgFunctionState[] = [];
      for (const fn of state.functions.values()) {
        if (fn.qualified !== fnName.qualified) {
          continue;
        }
        if (argSignature !== undefined && fn.argSignature !== argSignature) {
          continue;
        }
        targets.push(fn);
      }

      for (let j = i; j < tokens.length; j += 1) {
        if (isKw(tokens[j], "security") && isKw(tokens[j + 1], "definer")) {
          for (const fn of targets) {
            fn.securityDefiner = true;
          }
          j += 1;
          continue;
        }
        if (isKw(tokens[j], "security") && isKw(tokens[j + 1], "invoker")) {
          for (const fn of targets) {
            fn.securityDefiner = false;
          }
          j += 1;
          continue;
        }
        if (isKw(tokens[j], "set") && isKw(tokens[j + 1], "search_path")) {
          const parsed = parseSearchPathClause(tokens, j + 2);
          for (const fn of targets) {
            fn.searchPath = parsed.value;
          }
          j = parsed.nextIndex - 1;
          continue;
        }
        if (isKw(tokens[j], "reset") && isKw(tokens[j + 1], "search_path")) {
          for (const fn of targets) {
            delete fn.searchPath;
          }
          j += 1;
        }
      }
      return;
    }

    // ALTER DEFAULT PRIVILEGES [FOR ...] [IN SCHEMA s1, ...] REVOKE [ALL|EXECUTE] ON FUNCTIONS FROM PUBLIC
    if (isKw(tokens[1], "default") && isKw(tokens[2], "privileges")) {
      const revokeIdx = tokens.findIndex((t) => isKw(t, "revoke"));
      const onIdx = tokens.findIndex((t, idx) => idx > revokeIdx && isKw(t, "on"));
      const fromIdx = tokens.findIndex((t, idx) => idx > onIdx && isKw(t, "from"));
      if (
        revokeIdx !== -1 &&
        onIdx !== -1 &&
        fromIdx !== -1 &&
        (isKw(tokens[onIdx + 1], "functions") || isKw(tokens[onIdx + 1], "routines"))
      ) {
        const grantees = tokens.slice(fromIdx + 1);
        const targetsPublic = grantees.some((t) => isKw(t, "public"));
        const privs = tokens.slice(revokeIdx + 1, onIdx);
        const revokesExec = privs.some((t) => isKw(t, "all") || isKw(t, "execute"));
        if (targetsPublic && revokesExec) {
          const inSchemaIdx = tokens.findIndex(
            (t, idx) => idx < revokeIdx && isKw(t, "in") && isKw(tokens[idx + 1], "schema"),
          );
          if (inSchemaIdx === -1) {
            defaultRevokedSchemas.add("*");
          } else {
            for (const part of splitTopLevelCommas(tokens.slice(inSchemaIdx + 2, revokeIdx))) {
              const s = tokenIdentifierValue(part[0]);
              if (s !== undefined) {
                defaultRevokedSchemas.add(s);
              }
            }
          }
        }
      }
      return;
    }
    return;
  }

  // DROP ...
  if (isKw(tokens[0], "drop")) {
    if (isKw(tokens[1], "table")) {
      let i = 2;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      for (const part of splitTopLevelCommas(tokens.slice(i))) {
        const tbl = parseQualifiedName(part, 0);
        if (tbl !== undefined) {
          state.tables.delete(tbl.qualified);
          for (const [idxKey, idxVal] of state.indexes.entries()) {
            if (idxVal.table === tbl.qualified) {
              state.indexes.delete(idxKey);
            }
          }
        }
      }
      return;
    }

    if (isKw(tokens[1], "index")) {
      let i = 2;
      if (isKw(tokens[i], "concurrently")) {
        i += 1;
      }
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      for (const part of splitTopLevelCommas(tokens.slice(i))) {
        const idxName = parseQualifiedName(part, 0);
        if (idxName !== undefined) {
          state.indexes.delete(idxName.qualified);
        }
      }
      return;
    }

    if (isKw(tokens[1], "policy")) {
      let i = 2;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      const policyName = tokenIdentifierValue(tokens[i]);
      if (policyName !== undefined && isKw(tokens[i + 1], "on")) {
        const tbl = parseQualifiedName(tokens, i + 2);
        if (tbl !== undefined) {
          state.tables.get(tbl.qualified)?.policies.delete(policyName);
        }
      }
      return;
    }

    if (isKw(tokens[1], "function")) {
      let i = 2;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      const fnName = parseQualifiedName(tokens, i);
      if (fnName === undefined) {
        return;
      }
      i = fnName.nextIndex;
      let argSignature: string | undefined;
      if (isSym(tokens[i], "(")) {
        const close = findMatchingParen(tokens, i);
        if (close !== -1) {
          argSignature = normalizeFunctionArgSignature(tokens.slice(i + 1, close));
        }
      }
      for (const [key, fn] of state.functions.entries()) {
        if (fn.qualified !== fnName.qualified) {
          continue;
        }
        if (argSignature !== undefined && fn.argSignature !== argSignature) {
          continue;
        }
        state.functions.delete(key);
      }
      return;
    }
    return;
  }

  // REVOKE ... ON [FUNCTION | ALL FUNCTIONS IN SCHEMA] ... FROM ... PUBLIC
  if (isKw(tokens[0], "revoke")) {
    const onIdx = tokens.findIndex((t) => isKw(t, "on"));
    const fromIdx = tokens.findIndex((t, idx) => idx > onIdx && isKw(t, "from"));
    if (onIdx === -1 || fromIdx === -1) {
      return;
    }
    const privs = tokens.slice(1, onIdx);
    const revokesExec = privs.some((t) => isKw(t, "all") || isKw(t, "execute"));
    const targetsPublic = tokens.slice(fromIdx + 1).some((t) => isKw(t, "public"));
    if (!revokesExec || !targetsPublic) {
      return;
    }

    // REVOKE ... ON ALL FUNCTIONS IN SCHEMA s1 [, s2] FROM PUBLIC
    if (
      isKw(tokens[onIdx + 1], "all") &&
      (isKw(tokens[onIdx + 2], "functions") || isKw(tokens[onIdx + 2], "routines")) &&
      isKw(tokens[onIdx + 3], "in") &&
      isKw(tokens[onIdx + 4], "schema")
    ) {
      const schemaParts = splitTopLevelCommas(tokens.slice(onIdx + 5, fromIdx));
      for (const part of schemaParts) {
        const schemaName = tokenIdentifierValue(part[0]);
        if (schemaName === undefined) {
          continue;
        }
        for (const fn of state.functions.values()) {
          if (fn.schema === schemaName) {
            fn.revokedFromPublic = true;
          }
        }
      }
      return;
    }

    // REVOKE ... ON FUNCTION f1[(args)], f2[(args)] FROM PUBLIC
    if (isKw(tokens[onIdx + 1], "function") || isKw(tokens[onIdx + 1], "routine")) {
      const fnParts = splitTopLevelCommas(tokens.slice(onIdx + 2, fromIdx));
      for (const part of fnParts) {
        const fnName = parseQualifiedName(part, 0);
        if (fnName === undefined) {
          continue;
        }
        let argSignature: string | undefined;
        if (isSym(part[fnName.nextIndex], "(")) {
          const close = findMatchingParen(part, fnName.nextIndex);
          if (close !== -1) {
            argSignature = normalizeFunctionArgSignature(
              part.slice(fnName.nextIndex + 1, close),
            );
          }
        }
        for (const fn of state.functions.values()) {
          if (fn.qualified !== fnName.qualified) {
            continue;
          }
          if (argSignature !== undefined && fn.argSignature !== argSignature) {
            continue;
          }
          fn.revokedFromPublic = true;
        }
      }
    }
    return;
  }

  // GRANT ... ON [FUNCTION | ALL FUNCTIONS IN SCHEMA] ... TO ... PUBLIC
  if (isKw(tokens[0], "grant")) {
    const onIdx = tokens.findIndex((t) => isKw(t, "on"));
    const toIdx = tokens.findIndex((t, idx) => idx > onIdx && isKw(t, "to"));
    if (onIdx === -1 || toIdx === -1) {
      return;
    }
    const privs = tokens.slice(1, onIdx);
    const grantsExec = privs.some((t) => isKw(t, "all") || isKw(t, "execute"));
    const targetsPublic = tokens.slice(toIdx + 1).some((t) => isKw(t, "public"));
    if (!grantsExec || !targetsPublic) {
      return;
    }

    if (
      isKw(tokens[onIdx + 1], "all") &&
      (isKw(tokens[onIdx + 2], "functions") || isKw(tokens[onIdx + 2], "routines")) &&
      isKw(tokens[onIdx + 3], "in") &&
      isKw(tokens[onIdx + 4], "schema")
    ) {
      const schemaParts = splitTopLevelCommas(tokens.slice(onIdx + 5, toIdx));
      for (const part of schemaParts) {
        const schemaName = tokenIdentifierValue(part[0]);
        if (schemaName === undefined) {
          continue;
        }
        for (const fn of state.functions.values()) {
          if (fn.schema === schemaName) {
            fn.revokedFromPublic = false;
          }
        }
      }
      return;
    }

    if (isKw(tokens[onIdx + 1], "function") || isKw(tokens[onIdx + 1], "routine")) {
      const fnParts = splitTopLevelCommas(tokens.slice(onIdx + 2, toIdx));
      for (const part of fnParts) {
        const fnName = parseQualifiedName(part, 0);
        if (fnName === undefined) {
          continue;
        }
        let argSignature: string | undefined;
        if (isSym(part[fnName.nextIndex], "(")) {
          const close = findMatchingParen(part, fnName.nextIndex);
          if (close !== -1) {
            argSignature = normalizeFunctionArgSignature(
              part.slice(fnName.nextIndex + 1, close),
            );
          }
        }
        for (const fn of state.functions.values()) {
          if (fn.qualified !== fnName.qualified) {
            continue;
          }
          if (argSignature !== undefined && fn.argSignature !== argSignature) {
            continue;
          }
          fn.revokedFromPublic = false;
        }
      }
    }
  }
}

export function replayPostgresMigrations(
  migrations: readonly SqlMigrationFile[],
): PostgresReplayState {
  const state: PostgresReplayState = {
    tables: new Map(),
    indexes: new Map(),
    functions: new Map(),
  };
  const defaultRevokedSchemas = new Set<string>();
  const autoIndexCounter = { value: 0 };

  for (const migration of migrations) {
    const statements = splitSqlStatements(migration.content);
    for (const stmt of statements) {
      applyStatementToState(
        stmt,
        migration.file,
        state,
        defaultRevokedSchemas,
        autoIndexCounter,
      );
    }
  }

  return state;
}
