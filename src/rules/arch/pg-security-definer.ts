import path from "node:path";
import { discoverSqlMigrations, readTextFileSafe } from "../../core/files.ts";
import {
  parseSearchPathEntries,
  replayPostgresMigrations,
  type PgFunctionState,
  type SqlMigrationFile,
} from "../../core/sql.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const PG_002_CODE = "PG-002";
const PG_002_DOCS_URL = formatRuleDocsUrl(PG_002_CODE);

export const PG_002_REMEDIATION =
  "Pin a safe search_path (e.g. `SET search_path = ''` or `SET search_path = pg_catalog, pg_temp`) on every `SECURITY DEFINER` function and revoke PUBLIC execution (`REVOKE ALL ON FUNCTION ... FROM PUBLIC` or `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`).";

interface SearchPathAssessment {
  readonly safe: boolean;
  readonly reason?: string;
}

export function assessSecurityDefinerSearchPath(
  searchPath: string | undefined,
): SearchPathAssessment {
  if (searchPath === undefined) {
    return {
      safe: false,
      reason: "missing `SET search_path` clause",
    };
  }

  const entries = parseSearchPathEntries(searchPath);
  if (entries.length === 0) {
    return { safe: true };
  }

  const lowerEntries = entries.map((entry) => entry.toLowerCase());

  if (lowerEntries.includes("default")) {
    return {
      safe: false,
      reason: `unsafe \`SET search_path = ${searchPath}\` resets to the mutable default search path`,
    };
  }

  if (lowerEntries.includes("$user")) {
    return {
      safe: false,
      reason: `unsafe \`SET search_path = ${searchPath}\` includes dynamic \`$user\``,
    };
  }

  const pgTempIndex = lowerEntries.indexOf("pg_temp");
  if (pgTempIndex !== -1) {
    if (lowerEntries.length === 1) {
      return {
        safe: false,
        reason: `unsafe \`SET search_path = ${searchPath}\` resolves only \`pg_temp\``,
      };
    }
    if (pgTempIndex !== lowerEntries.length - 1) {
      return {
        safe: false,
        reason: `unsafe \`SET search_path = ${searchPath}\` must place \`pg_temp\` last`,
      };
    }
  }

  const hasNonPgCatalogSchema = lowerEntries.some(
    (entry) => entry !== "pg_catalog" && entry !== "pg_temp",
  );
  if (hasNonPgCatalogSchema && pgTempIndex !== lowerEntries.length - 1) {
    return {
      safe: false,
      reason: `unsafe \`SET search_path = ${searchPath}\` omits trailing \`pg_temp\` (PostgreSQL implicitly prepends \`pg_temp\` first when omitted)`,
    };
  }

  return { safe: true };
}

function compareFunctions(a: PgFunctionState, b: PgFunctionState): number {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.signatureKey.localeCompare(b.signatureKey)
  );
}

export const pgSecurityDefinerRule: Rule = {
  code: PG_002_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title: "Harden PostgreSQL SECURITY DEFINER functions",
  description:
    "Replays forward PostgreSQL migrations per migration root and flags live `SECURITY DEFINER` functions that lack a safe pinned `SET search_path` or do not revoke `EXECUTE` privileges from `PUBLIC`.",
  remediation: PG_002_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "database.migrationsDir",
    "database.dialect",
    "rules.PG-002",
    "ignore",
  ],
  examples: {
    lang: "sql",
    bad: [
      "CREATE FUNCTION public.audit_write(p_id uuid) RETURNS void",
      "LANGUAGE plpgsql",
      "SECURITY DEFINER",
      "AS $$",
      "BEGIN",
      "  INSERT INTO audit_log(entity_id) VALUES (p_id);",
      "END;",
      "$$;",
    ].join("\n"),
    good: [
      "CREATE FUNCTION public.audit_write(p_id uuid) RETURNS void",
      "LANGUAGE plpgsql",
      "SECURITY DEFINER",
      "SET search_path = pg_catalog, pg_temp",
      "AS $$",
      "BEGIN",
      "  INSERT INTO public.audit_log(entity_id) VALUES (p_id);",
      "END;",
      "$$;",
      "",
      "REVOKE ALL ON FUNCTION public.audit_write(uuid) FROM PUBLIC;",
      "GRANT EXECUTE ON FUNCTION public.audit_write(uuid) TO app_user;",
    ].join("\n"),
  },
  docsUrl: PG_002_DOCS_URL,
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
      const liveFunctions = [...state.functions.values()].sort(compareFunctions);

      for (const fn of liveFunctions) {
        if (!fn.securityDefiner) {
          continue;
        }

        const searchPathCheck = assessSecurityDefinerSearchPath(fn.searchPath);
        if (!searchPathCheck.safe) {
          violations.push({
            code: PG_002_CODE,
            severity: context.severity,
            file: fn.file,
            line: fn.line,
            message: `SECURITY DEFINER function \`${fn.signatureKey}\` has ${searchPathCheck.reason ?? "an unsafe search_path"}.`,
            fix: `Pin a safe search_path on \`${fn.signatureKey}\`, e.g. \`SET search_path = ''\` or \`SET search_path = pg_catalog, pg_temp\`.`,
            docsUrl: PG_002_DOCS_URL,
          });
        }

        if (!fn.revokedFromPublic) {
          violations.push({
            code: PG_002_CODE,
            severity: context.severity,
            file: fn.file,
            line: fn.line,
            message: `SECURITY DEFINER function \`${fn.signatureKey}\` does not revoke EXECUTE privileges from PUBLIC.`,
            fix: `Add \`REVOKE ALL ON FUNCTION ${fn.signatureKey} FROM PUBLIC;\` (or revoke on \`ALL FUNCTIONS IN SCHEMA ${fn.schema}\`) and grant EXECUTE only to specific roles.`,
            docsUrl: PG_002_DOCS_URL,
          });
        }
      }
    }

    return violations;
  },
};
