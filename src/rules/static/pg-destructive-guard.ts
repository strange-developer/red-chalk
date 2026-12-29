import path from "node:path";
import {
  discoverSqlMigrations,
  flattenMigrationGroups,
  readTextFileSafe,
} from "../../core/files.ts";
import {
  extractDoBlockStatements,
  parseQualifiedName,
  splitSqlStatements,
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

const PG_001_CODE = "PG-001";
const PG_001_DOCS_URL = formatRuleDocsUrl(PG_001_CODE);

const ALLOW_DESTRUCTIVE_PATTERN = /red-chalk-allow-destructive\s*:\s*(.+)/i;

const NON_COLUMN_DROP_TARGETS = new Set([
  "constraint",
  "default",
  "not",
  "expression",
  "identity",
  "statistics",
  "trigger",
  "rule",
  "policy",
]);

const REMEDIATION =
  "Use an expand-and-contract migration, filter `DELETE FROM` with a `WHERE` clause, or document intentional destruction with `-- red-chalk-allow-destructive: <reason>` above the statement.";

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

function hasAllowDestructiveComment(stmt: SqlStatement): boolean {
  for (const comment of stmt.comments) {
    const match = ALLOW_DESTRUCTIVE_PATTERN.exec(comment.value);
    if (match !== null) {
      const reason = (match[1] ?? "").replace(/\*\/\s*$/, "").trim();
      if (/[A-Za-z0-9]/.test(reason)) {
        return true;
      }
    }
  }
  return false;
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

function isTempTableName(
  schema: string,
  name: string,
  tempTables: ReadonlySet<string>,
): boolean {
  return (schema === "public" || schema === "pg_temp") && tempTables.has(name);
}

function recordTempTableIfCreated(
  tokens: readonly SqlToken[],
  tempTables: Set<string>,
): void {
  if (!isKw(tokens[0], "create")) {
    return;
  }
  let i = 1;
  let isTemp = false;
  while (i < tokens.length) {
    if (isKw(tokens[i], "temp") || isKw(tokens[i], "temporary")) {
      isTemp = true;
      i += 1;
    } else if (isKw(tokens[i], "local") || isKw(tokens[i], "global")) {
      i += 1;
    } else {
      break;
    }
  }
  if (!isTemp || !isKw(tokens[i], "table")) {
    return;
  }
  i += 1;
  if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "not") && isKw(tokens[i + 2], "exists")) {
    i += 3;
  }
  const parsed = parseQualifiedName(tokens, i);
  if (parsed !== undefined && (parsed.schema === "public" || parsed.schema === "pg_temp")) {
    tempTables.add(parsed.name);
  }
}

function findTopLevelDeleteFrom(tokens: readonly SqlToken[]): number {
  let i = 0;
  // Skip optional WITH [RECURSIVE] cte AS (...), ...
  if (isKw(tokens[i], "with")) {
    let depth = 0;
    for (let j = i + 1; j < tokens.length; j += 1) {
      if (isSym(tokens[j], "(")) {
        depth += 1;
      } else if (isSym(tokens[j], ")")) {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && isKw(tokens[j], "delete") && isKw(tokens[j + 1], "from")) {
        i = j;
        break;
      }
    }
  }
  if (isKw(tokens[i], "delete") && isKw(tokens[i + 1], "from")) {
    return i;
  }
  return -1;
}

function hasTopLevelWhere(tokens: readonly SqlToken[], startIndex: number): boolean {
  let depth = 0;
  for (let i = startIndex; i < tokens.length; i += 1) {
    if (isSym(tokens[i], "(")) {
      depth += 1;
    } else if (isSym(tokens[i], ")")) {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && isKw(tokens[i], "where")) {
      return true;
    }
  }
  return false;
}

function inspectStatement(
  stmt: SqlStatement,
  relPath: string,
  severity: Severity,
  tempTables: Set<string>,
  out: Violation[],
): void {
  const tokens = stmt.tokens;
  if (tokens.length === 0) {
    return;
  }

  if (isKw(tokens[0], "do")) {
    for (const innerStmt of extractDoBlockStatements(stmt)) {
      inspectStatement(innerStmt, relPath, severity, tempTables, out);
    }
    return;
  }

  recordTempTableIfCreated(tokens, tempTables);

  if (hasAllowDestructiveComment(stmt)) {
    return;
  }

  const push = (line: number, message: string): void => {
    out.push({
      code: PG_001_CODE,
      severity,
      file: relPath,
      line,
      message,
      fix: REMEDIATION,
      docsUrl: PG_001_DOCS_URL,
    });
  };

  // DROP TABLE / DROP SCHEMA / DROP DATABASE
  if (isKw(tokens[0], "drop")) {
    const kind = tokens[1];
    if (isKw(kind, "table")) {
      let i = 2;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      const listTokens: SqlToken[] = [];
      for (let j = i; j < tokens.length; j += 1) {
        const tok = tokens[j];
        if (tok === undefined || isKw(tok, "cascade") || isKw(tok, "restrict")) {
          break;
        }
        listTokens.push(tok);
      }
      for (const part of splitTopLevelCommas(listTokens)) {
        const target = parseQualifiedName(part, 0);
        if (target !== undefined && !isTempTableName(target.schema, target.name, tempTables)) {
          push(
            part[0]?.line ?? stmt.line,
            `Destructive \`DROP TABLE ${target.qualified}\` statement in forward SQL migration.`,
          );
        }
      }
      return;
    }

    if (isKw(kind, "schema")) {
      let i = 2;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      const schemaName = tokenIdentValue(tokens[i]) ?? "<schema>";
      push(
        tokens[0]?.line ?? stmt.line,
        `Destructive \`DROP SCHEMA ${schemaName}\` statement in forward SQL migration.`,
      );
      return;
    }

    if (isKw(kind, "database")) {
      let i = 2;
      if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
        i += 2;
      }
      const dbName = tokenIdentValue(tokens[i]) ?? "<database>";
      push(
        tokens[0]?.line ?? stmt.line,
        `Destructive \`DROP DATABASE ${dbName}\` statement in forward SQL migration.`,
      );
      return;
    }
  }

  // TRUNCATE [TABLE] [ONLY] table1, table2 ...
  if (isKw(tokens[0], "truncate")) {
    let i = 1;
    if (isKw(tokens[i], "table")) {
      i += 1;
    }
    const listTokens: SqlToken[] = [];
    for (let j = i; j < tokens.length; j += 1) {
      const tok = tokens[j];
      if (
        tok === undefined ||
        isKw(tok, "restart") ||
        isKw(tok, "continue") ||
        isKw(tok, "cascade") ||
        isKw(tok, "restrict")
      ) {
        break;
      }
      listTokens.push(tok);
    }
    for (const part of splitTopLevelCommas(listTokens)) {
      let k = 0;
      if (isKw(part[k], "only")) {
        k += 1;
      }
      const target = parseQualifiedName(part, k);
      if (target !== undefined && !isTempTableName(target.schema, target.name, tempTables)) {
        push(
          part[k]?.line ?? stmt.line,
          `Destructive \`TRUNCATE ${target.qualified}\` statement in forward SQL migration.`,
        );
      }
    }
    return;
  }

  // ALTER TABLE ... DROP [COLUMN] <col>
  if (isKw(tokens[0], "alter") && isKw(tokens[1], "table")) {
    let i = 2;
    if (isKw(tokens[i], "if") && isKw(tokens[i + 1], "exists")) {
      i += 2;
    }
    if (isKw(tokens[i], "only")) {
      i += 1;
    }
    const tableName = parseQualifiedName(tokens, i);
    if (
      tableName === undefined ||
      isTempTableName(tableName.schema, tableName.name, tempTables)
    ) {
      return;
    }
    const actions = splitTopLevelCommas(tokens.slice(tableName.nextIndex));
    for (const action of actions) {
      if (!isKw(action[0], "drop")) {
        continue;
      }
      if (isKw(action[1], "column")) {
        let k = 2;
        if (isKw(action[k], "if") && isKw(action[k + 1], "exists")) {
          k += 2;
        }
        const colName = tokenIdentValue(action[k]) ?? "<column>";
        push(
          action[0]?.line ?? stmt.line,
          `Destructive \`ALTER TABLE ${tableName.qualified} DROP COLUMN ${colName}\` in forward SQL migration.`,
        );
        continue;
      }
      let k = 1;
      if (isKw(action[k], "if") && isKw(action[k + 1], "exists")) {
        k += 2;
      }
      const next = action[k];
      if (next !== undefined && next.kind === "word" && NON_COLUMN_DROP_TARGETS.has(next.value)) {
        continue;
      }
      const colName = tokenIdentValue(next);
      if (colName !== undefined) {
        push(
          action[0]?.line ?? stmt.line,
          `Destructive \`ALTER TABLE ${tableName.qualified} DROP COLUMN ${colName}\` in forward SQL migration.`,
        );
      }
    }
    return;
  }

  // Unfiltered DELETE FROM ...
  const deleteIdx = findTopLevelDeleteFrom(tokens);
  if (deleteIdx !== -1) {
    let i = deleteIdx + 2;
    if (isKw(tokens[i], "only")) {
      i += 1;
    }
    const target = parseQualifiedName(tokens, i);
    if (
      target !== undefined &&
      !isTempTableName(target.schema, target.name, tempTables) &&
      !hasTopLevelWhere(tokens, target.nextIndex)
    ) {
      push(
        tokens[deleteIdx]?.line ?? stmt.line,
        `Destructive unfiltered \`DELETE FROM ${target.qualified}\` without a \`WHERE\` clause in forward SQL migration.`,
      );
    }
  }
}

export function scanPgDestructiveSql(
  content: string,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const statements = splitSqlStatements(content);
  const tempTables = new Set<string>();
  const violations: Violation[] = [];

  for (const stmt of statements) {
    inspectStatement(stmt, relPath, severity, tempTables, violations);
  }

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const pgDestructiveGuardRule: Rule = {
  code: PG_001_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Guard destructive SQL operations in forward migrations",
  description:
    "Flags `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `DROP SCHEMA`, `DROP DATABASE`, and unfiltered `DELETE FROM` in forward PostgreSQL SQL migrations (including inside `DO $$ ... $$` blocks). Exempts rollback migrations (`*.down.sql`), `TEMP` tables created in the same migration, and statements annotated with `-- red-chalk-allow-destructive: <reason>`.",
  remediation: REMEDIATION,
  configKeys: ["database.migrationsDir", "database.dialect", "tiers.static", "rules.PG-001", "ignore"],
  examples: {
    lang: "sql",
    bad: [
      "DROP TABLE legacy_orders;",
      "ALTER TABLE users DROP COLUMN middle_name;",
      "TRUNCATE audit_logs;",
      "DELETE FROM sessions;",
    ].join("\n"),
    good: [
      "CREATE TEMP TABLE staging_ids (id uuid);",
      "TRUNCATE staging_ids;",
      "DROP TABLE staging_ids;",
      "",
      "-- red-chalk-allow-destructive: table deprecated and drained in 2026-01",
      "DROP TABLE legacy_orders;",
      "",
      "DELETE FROM sessions WHERE expires_at < now();",
    ].join("\n"),
  },
  docsUrl: PG_001_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const dialect = context.config.database.dialect;
    if (dialect === "mysql" || dialect === "sqlite") {
      return [];
    }

    const groups = discoverSqlMigrations(context, { respectChangedOnly: true });
    const files = flattenMigrationGroups(groups);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const absPath = path.resolve(context.cwd, relPath);
      const content = readTextFileSafe(absPath);
      if (content === undefined) {
        continue;
      }
      violations.push(...scanPgDestructiveSql(content, relPath, context.severity));
    }

    return violations;
  },
};
