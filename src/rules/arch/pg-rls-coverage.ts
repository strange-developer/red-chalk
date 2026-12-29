import path from "node:path";
import { DEFAULT_TENANT_COLUMNS } from "../../core/config-loader.ts";
import { discoverSqlMigrations, readTextFileSafe } from "../../core/files.ts";
import {
  normalizeQualifiedName,
  normalizeSqlIdentifier,
  replayPostgresMigrations,
  type PgTableState,
  type SqlMigrationFile,
} from "../../core/sql.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const PG_004_CODE = "PG-004";
const PG_004_DOCS_URL = formatRuleDocsUrl(PG_004_CODE);

export const PG_004_REMEDIATION =
  "Enable Row Level Security (`ALTER TABLE <table_name> ENABLE ROW LEVEL SECURITY;`) and define at least one `CREATE POLICY` on every multi-tenant table. Configure `database.rlsForcePolicy` (`\"force\"` or `\"no-force\"`) to enforce `FORCE ROW LEVEL SECURITY` policy consistently, and exempt non-tenant tables explicitly via `database.rlsExemptTables`.";

function isTableExempt(
  table: PgTableState,
  exemptEntries: readonly string[],
): boolean {
  for (const rawEntry of exemptEntries) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const dotIndex = trimmed.indexOf(".");
    if (dotIndex !== -1) {
      const schemaPart = trimmed.slice(0, dotIndex);
      const namePart = trimmed.slice(dotIndex + 1);
      const qualified = normalizeQualifiedName(schemaPart, namePart).qualified;
      if (table.qualified === qualified) {
        return true;
      }
    } else {
      const name = normalizeSqlIdentifier(trimmed);
      if (table.name === name || table.qualified === `public.${name}`) {
        return true;
      }
    }
  }
  return false;
}

export const pgRlsCoverageRule: Rule = {
  code: PG_004_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title: "Require PostgreSQL Row Level Security and policies on tenant tables",
  description:
    "Replays forward PostgreSQL migrations per migration root and flags live tables containing a configured tenant column (not in `database.rlsExemptTables`) that are missing `ENABLE ROW LEVEL SECURITY`, have zero active `CREATE POLICY` definitions, or violate `database.rlsForcePolicy` (`\"force\"` or `\"no-force\"`).",
  remediation: PG_004_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "database.migrationsDir",
    "database.dialect",
    "database.tenantColumns",
    "database.rlsExemptTables",
    "database.rlsForcePolicy",
    "rules.PG-004",
    "ignore",
  ],
  examples: {
    lang: "sql",
    bad: [
      "CREATE TABLE invoices (",
      "  id uuid PRIMARY KEY,",
      "  tenant_id uuid NOT NULL,",
      "  total_cents bigint NOT NULL",
      ");",
    ].join("\n"),
    good: [
      "CREATE TABLE invoices (",
      "  id uuid PRIMARY KEY,",
      "  tenant_id uuid NOT NULL,",
      "  total_cents bigint NOT NULL",
      ");",
      "",
      "ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;",
      "",
      "CREATE POLICY invoices_tenant_isolation ON invoices",
      "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
    ].join("\n"),
  },
  docsUrl: PG_004_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const dialect = context.config.database.dialect;
    if (dialect !== undefined && dialect !== "postgres") {
      return [];
    }

    const groups = discoverSqlMigrations(context, { respectChangedOnly: false });
    if (groups.length === 0) {
      return [];
    }

    const configuredTenantColumns =
      context.config.database.tenantColumns ?? DEFAULT_TENANT_COLUMNS;
    const tenantColumnSet = new Set(
      configuredTenantColumns.map((col) => normalizeSqlIdentifier(col)),
    );
    const exemptTables = context.config.database.rlsExemptTables ?? [];
    const rlsForcePolicy = context.config.database.rlsForcePolicy;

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
      const liveTables = [...state.tables.values()].sort(
        (a, b) =>
          a.file.localeCompare(b.file) ||
          a.line - b.line ||
          a.qualified.localeCompare(b.qualified),
      );

      for (const table of liveTables) {
        if (table.isTemp || isTableExempt(table, exemptTables)) {
          continue;
        }

        const matchedTenantCols: string[] = [];
        for (const colName of table.columns.keys()) {
          if (tenantColumnSet.has(colName)) {
            matchedTenantCols.push(colName);
          }
        }

        if (matchedTenantCols.length === 0) {
          continue;
        }

        const colList = matchedTenantCols.join(", ");

        if (!table.rlsEnabled) {
          violations.push({
            code: PG_004_CODE,
            severity: context.severity,
            file: table.file,
            line: table.line,
            message: `Multi-tenant table \`${table.qualified}\` (tenant column: \`${colList}\`) does not have Row Level Security enabled.`,
            fix: `Add \`ALTER TABLE ${table.qualified} ENABLE ROW LEVEL SECURITY;\` and define tenant isolation policies (or add \`${table.qualified}\` to \`database.rlsExemptTables\` if intentionally shared).`,
            docsUrl: PG_004_DOCS_URL,
          });
        }

        if (table.policies.size === 0) {
          violations.push({
            code: PG_004_CODE,
            severity: context.severity,
            file: table.file,
            line: table.line,
            message: `Multi-tenant table \`${table.qualified}\` (tenant column: \`${colList}\`) has no active RLS policy.`,
            fix: `Add at least one \`CREATE POLICY ... ON ${table.qualified} USING (...);\` isolating rows by \`${matchedTenantCols[0] ?? "tenant_id"}\`.`,
            docsUrl: PG_004_DOCS_URL,
          });
        }

        if (rlsForcePolicy === "no-force" && table.rlsForced) {
          violations.push({
            code: PG_004_CODE,
            severity: context.severity,
            file: table.file,
            line: table.line,
            message: `Multi-tenant table \`${table.qualified}\` (tenant column: \`${colList}\`) has \`FORCE ROW LEVEL SECURITY\` enabled, violating \`database.rlsForcePolicy: "no-force"\`.`,
            fix: `Remove \`FORCE ROW LEVEL SECURITY\` or add \`ALTER TABLE ${table.qualified} NO FORCE ROW LEVEL SECURITY;\` (or set \`database.rlsForcePolicy\` to \`"force"\` if owner-role RLS enforcement is intended).`,
            docsUrl: PG_004_DOCS_URL,
          });
        } else if (rlsForcePolicy === "force" && !table.rlsForced) {
          violations.push({
            code: PG_004_CODE,
            severity: context.severity,
            file: table.file,
            line: table.line,
            message: `Multi-tenant table \`${table.qualified}\` (tenant column: \`${colList}\`) does not have \`FORCE ROW LEVEL SECURITY\` enabled (\`database.rlsForcePolicy: "force"\`).`,
            fix: `Add \`ALTER TABLE ${table.qualified} FORCE ROW LEVEL SECURITY;\` so RLS is also enforced for table-owner connections (or set \`database.rlsForcePolicy\` to \`"no-force"\` for non-owner app-role setups).`,
            docsUrl: PG_004_DOCS_URL,
          });
        }
      }
    }

    return violations;
  },
};
