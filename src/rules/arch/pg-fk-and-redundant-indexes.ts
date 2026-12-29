import path from "node:path";
import { discoverSqlMigrations, readTextFileSafe } from "../../core/files.ts";
import {
  replayPostgresMigrations,
  type PgIndexState,
  type PgTableState,
  type SqlMigrationFile,
} from "../../core/sql.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const PG_003_CODE = "PG-003";
const PG_003_DOCS_URL = formatRuleDocsUrl(PG_003_CODE);

export const PG_003_REMEDIATION =
  "Create a non-partial index whose leading columns cover each foreign key, and drop non-unique non-partial btree indexes that are a strict left-prefix of another non-partial btree index or constraint.";

function isLeadingPrefixOrSetMatch(
  fkCols: readonly string[],
  candidateCols: readonly string[],
): boolean {
  if (fkCols.length === 0 || candidateCols.length < fkCols.length) {
    return false;
  }
  if (fkCols.length === 1) {
    return candidateCols[0] === fkCols[0];
  }
  // For multi-column equality FK checks, any permutation of the leading N columns supports index lookup.
  const leadingCounts = new Map<string, number>();
  for (let i = 0; i < fkCols.length; i += 1) {
    const col = candidateCols[i];
    if (col === undefined) {
      return false;
    }
    leadingCounts.set(col, (leadingCounts.get(col) ?? 0) + 1);
  }
  for (const col of fkCols) {
    const count = leadingCounts.get(col);
    if (count === undefined || count === 0) {
      return false;
    }
    leadingCounts.set(col, count - 1);
  }
  return true;
}

function isLeftPrefix(
  shorter: readonly string[],
  longer: readonly string[],
  strict: boolean,
): boolean {
  if (shorter.length === 0) {
    return false;
  }
  if (strict ? shorter.length >= longer.length : shorter.length > longer.length) {
    return false;
  }
  for (let i = 0; i < shorter.length; i += 1) {
    if (shorter[i] !== longer[i]) {
      return false;
    }
  }
  return true;
}

function hasSupportingIndexForFk(
  fkCols: readonly string[],
  table: PgTableState,
  tableIndexes: readonly PgIndexState[],
): boolean {
  if (isLeadingPrefixOrSetMatch(fkCols, table.primaryKeyColumns)) {
    return true;
  }
  for (const uq of table.uniqueConstraints) {
    if (isLeadingPrefixOrSetMatch(fkCols, uq.columns)) {
      return true;
    }
  }
  for (const idx of tableIndexes) {
    if (idx.isPartial || idx.hasExpression) {
      continue;
    }
    const methodSupportsFk =
      idx.method === "btree" || (fkCols.length === 1 && idx.method === "hash");
    if (!methodSupportsFk) {
      continue;
    }
    if (isLeadingPrefixOrSetMatch(fkCols, idx.columns)) {
      return true;
    }
  }
  return false;
}

function compareIndexes(a: PgIndexState, b: PgIndexState): number {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.name.localeCompare(b.name)
  );
}

function formatColList(cols: readonly string[]): string {
  return `(${cols.join(", ")})`;
}

export const pgFkAndRedundantIndexesRule: Rule = {
  code: PG_003_CODE,
  tier: "arch",
  defaultSeverity: "warn",
  title: "Index PostgreSQL foreign keys and remove redundant prefix indexes",
  description:
    "Replays forward PostgreSQL migrations per migration root and flags foreign keys lacking a supporting non-partial leading-prefix index/PK/UNIQUE, as well as non-unique non-partial btree indexes that are a left-prefix of another non-partial btree index or constraint on the same table.",
  remediation: PG_003_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "database.migrationsDir",
    "database.dialect",
    "rules.PG-003",
    "ignore",
  ],
  examples: {
    lang: "sql",
    bad: [
      "CREATE TABLE orders (",
      "  id uuid PRIMARY KEY,",
      "  user_id uuid NOT NULL REFERENCES users(id),",
      "  tenant_id uuid NOT NULL,",
      "  created_at timestamptz NOT NULL",
      ");",
      "",
      "CREATE INDEX idx_orders_tenant ON orders (tenant_id);",
      "CREATE INDEX idx_orders_tenant_created ON orders (tenant_id, created_at);",
    ].join("\n"),
    good: [
      "CREATE TABLE orders (",
      "  id uuid PRIMARY KEY,",
      "  user_id uuid NOT NULL REFERENCES users(id),",
      "  tenant_id uuid NOT NULL,",
      "  created_at timestamptz NOT NULL",
      ");",
      "",
      "CREATE INDEX idx_orders_user_id ON orders (user_id);",
      "CREATE INDEX idx_orders_tenant_created ON orders (tenant_id, created_at);",
    ].join("\n"),
  },
  docsUrl: PG_003_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const dialect = context.config.database.dialect;
    if (dialect !== undefined && dialect !== "postgres") {
      return [];
    }

    const groups = discoverSqlMigrations(context, { respectChangedOnly: false });
    if (groups.length === 0) {
      return [];
    }

    const violations: Violation[] = [];

    for (const group of groups) {
      const migrations: SqlMigrationFile[] = [];
      for (const file of group.files) {
        const content = readTextFileSafe(path.resolve(context.cwd, file));
        if (content !== undefined) {
          migrations.push({ file, content });
        }
      }

      const state = replayPostgresMigrations(migrations);

      const indexesByTable = new Map<string, PgIndexState[]>();
      for (const idx of state.indexes.values()) {
        const list = indexesByTable.get(idx.table);
        if (list !== undefined) {
          list.push(idx);
        } else {
          indexesByTable.set(idx.table, [idx]);
        }
      }

      const liveTables = [...state.tables.values()].sort(
        (a, b) =>
          a.file.localeCompare(b.file) ||
          a.line - b.line ||
          a.qualified.localeCompare(b.qualified),
      );

      for (const table of liveTables) {
        if (table.isTemp) {
          continue;
        }

        const tableIndexes = (indexesByTable.get(table.qualified) ?? []).sort(
          compareIndexes,
        );

        // 1. Foreign key index coverage
        for (const fk of table.foreignKeys) {
          if (!hasSupportingIndexForFk(fk.columns, table, tableIndexes)) {
            const colsStr = formatColList(fk.columns);
            violations.push({
              code: PG_003_CODE,
              severity: context.severity,
              file: fk.file,
              line: fk.line,
              message: `Foreign key \`${table.qualified} ${colsStr}\` referencing \`${fk.referencedTable}\` has no supporting non-partial leading-prefix index, primary key, or unique constraint.`,
              fix: `Add a non-partial index on \`${table.qualified} ${colsStr}\` (or a composite index with ${colsStr} as its leading columns).`,
              docsUrl: PG_003_DOCS_URL,
            });
          }
        }

        // 2. Redundant non-unique non-partial btree left-prefix indexes
        const plainBtreeIndexes = tableIndexes.filter(
          (idx) =>
            !idx.isPartial &&
            !idx.hasExpression &&
            idx.method === "btree" &&
            idx.columns.length > 0,
        );

        for (let i = 0; i < plainBtreeIndexes.length; i += 1) {
          const candidate = plainBtreeIndexes[i];
          if (candidate === undefined || candidate.unique) {
            continue;
          }

          let coveringLabel: string | undefined;

          if (isLeftPrefix(candidate.columns, table.primaryKeyColumns, false)) {
            coveringLabel = `PRIMARY KEY ${formatColList(table.primaryKeyColumns)}`;
          }

          if (coveringLabel === undefined) {
            for (const uq of table.uniqueConstraints) {
              if (isLeftPrefix(candidate.columns, uq.columns, false)) {
                coveringLabel = `UNIQUE constraint ${uq.name !== undefined ? `\`${uq.name}\` ` : ""}${formatColList(uq.columns)}`;
                break;
              }
            }
          }

          if (coveringLabel === undefined) {
            for (let j = 0; j < plainBtreeIndexes.length; j += 1) {
              if (i === j) {
                continue;
              }
              const other = plainBtreeIndexes[j];
              if (other === undefined) {
                continue;
              }
              if (isLeftPrefix(candidate.columns, other.columns, true)) {
                coveringLabel = `index \`${other.name}\` ${formatColList(other.columns)}`;
                break;
              }
              if (
                other.columns.length === candidate.columns.length &&
                isLeftPrefix(candidate.columns, other.columns, false)
              ) {
                // Exact duplicate: unique index always wins; otherwise flag the later index deterministically.
                if (other.unique || j < i) {
                  coveringLabel = `index \`${other.name}\` ${formatColList(other.columns)}`;
                  break;
                }
              }
            }
          }

          if (coveringLabel !== undefined) {
            violations.push({
              code: PG_003_CODE,
              severity: context.severity,
              file: candidate.file,
              line: candidate.line,
              message: `Redundant non-unique btree index \`${candidate.name}\` on \`${table.qualified} ${formatColList(candidate.columns)}\` is already covered by ${coveringLabel}.`,
              fix: `Drop redundant index \`${candidate.name}\` (e.g. \`DROP INDEX CONCURRENTLY IF EXISTS ${candidate.name};\`) since ${coveringLabel} satisfies leading-prefix lookups.`,
              docsUrl: PG_003_DOCS_URL,
            });
          }
        }
      }
    }

    return violations;
  },
};
