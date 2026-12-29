import path from "node:path";
import {
  type AstNode,
  getAstCache,
  getCalleeName,
  getMemberChain,
  getSourceSlice,
  getStringLiteralValue,
  isAstNode,
  lineNumberFromOffset,
  matchesPackageSpecifier,
  unwrapExpression,
  walkAst,
} from "../../core/ast.ts";
import { isIntegrationTestFile, resolveTargetFiles } from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const TEST_002_CODE = "TEST-002";
const TEST_002_DOCS_URL = formatRuleDocsUrl(TEST_002_CODE);

const DB_PACKAGES = [
  "@prisma/client",
  "prisma",
  "drizzle-orm",
  "pg",
  "pg-pool",
  "postgres",
  "typeorm",
  "@mikro-orm/core",
  "sequelize",
  "knex",
  "kysely",
  "mysql2",
  "better-sqlite3",
  "mongodb",
  "mongoose",
] as const;

const LOCAL_DB_SEGMENT_NAMES = new Set([
  "db",
  "database",
  "prisma",
  "drizzle",
  "pool",
  "knex",
  "kysely",
  "typeorm",
  "sequelize",
  "datasource",
  "data-source",
]);

const LOCAL_DB_BASENAME_PATTERN =
  /^(?:db|database|prisma|drizzle|pool|datasource|data-source)(?:[-_.](?:client|pool|service|instance|config|connection))?$/i;

const SPY_TARGET_NAMES = new Set([
  "prisma",
  "prismaclient",
  "db",
  "dbclient",
  "drizzle",
  "pool",
  "pgpool",
  "datasource",
  "knex",
  "kysely",
  "sequelize",
]);

const MOCK_DEEP_DB_TYPE_PATTERN =
  /\b(?:PrismaClient|TransactionClient|NodePgDatabase|PostgresJsDatabase|MySql2Database|BetterSQLite3Database|Kysely|Pool|PoolClient|DataSource|Sequelize)\b/;

const MOCK_MODULE_CALLEES = new Set([
  "vi.mock",
  "vi.doMock",
  "jest.mock",
  "jest.doMock",
  "jest.unstable_mockModule",
  "mock.module",
]);

const SPY_ON_CALLEES = new Set(["vi.spyOn", "jest.spyOn", "spyOn"]);

const REMEDIATION =
  "Run integration tests against a real isolated database instance (e.g. Testcontainers or ephemeral test schema) instead of mocking ORM/DB clients or modules.";

function isLocalDbModuleSpecifier(specifier: string): boolean {
  const normalized = specifier.replaceAll("\\", "/");
  const isRelativeOrAlias =
    normalized.startsWith(".") ||
    normalized.startsWith("/") ||
    normalized.startsWith("@/") ||
    normalized.startsWith("~/") ||
    normalized.startsWith("#");

  if (!isRelativeOrAlias) {
    return false;
  }

  const withoutExt = normalized.replace(/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i, "");
  const segments = withoutExt
    .split("/")
    .filter((s) => s.length > 0 && s !== "." && s !== ".." && s !== "@");

  if (segments.length === 0) {
    return false;
  }

  const last = segments[segments.length - 1] ?? "";
  if (LOCAL_DB_BASENAME_PATTERN.test(last)) {
    return true;
  }

  // Handle barrel files like "../db/index" or "../prisma/client"
  if (
    last === "index" ||
    last === "client" ||
    last === "instance" ||
    last === "connection"
  ) {
    const prev = segments[segments.length - 2] ?? "";
    if (LOCAL_DB_SEGMENT_NAMES.has(prev.toLowerCase())) {
      return true;
    }
  }

  return segments.some((seg) => LOCAL_DB_SEGMENT_NAMES.has(seg.toLowerCase()));
}

function isMockedDbSpecifier(specifier: string): boolean {
  if (DB_PACKAGES.some((pkg) => matchesPackageSpecifier(specifier, pkg))) {
    return true;
  }
  return isLocalDbModuleSpecifier(specifier);
}

function isDbSpyTarget(targetNode: unknown): boolean {
  const chain = getMemberChain(targetNode);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  const first = (chain[0] ?? "").toLowerCase();
  if (SPY_TARGET_NAMES.has(first)) {
    return true;
  }
  if (first === "this" || first === "ctx" || first === "context") {
    const second = (chain[1] ?? "").toLowerCase();
    if (SPY_TARGET_NAMES.has(second)) {
      return true;
    }
  }
  const last = (chain[chain.length - 1] ?? "").toLowerCase();
  return last === "prisma" || last === "prismaclient" || last === "dbclient";
}

function isMockDeepDbCall(node: AstNode, parsed: Parameters<typeof getSourceSlice>[0]): boolean {
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  if (chain[chain.length - 1] !== "mockDeep") {
    return false;
  }
  const typeArgs = node["typeArguments"] ?? node["typeParameters"];
  if (!isAstNode(typeArgs)) {
    return false;
  }
  const slice = getSourceSlice(parsed, typeArgs);
  return MOCK_DEEP_DB_TYPE_PATTERN.test(slice);
}

export function scanTestNoMockedDbFile(
  absPath: string,
  relPath: string,
  context: RuleContext,
  severity: Severity,
): readonly Violation[] {
  const parsed = getAstCache(context).parseFile(absPath, relPath);
  if (parsed === null) {
    return [];
  }

  const violations: Violation[] = [];
  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "CallExpression") {
        return undefined;
      }

      const calleeName = getCalleeName(node);
      const args = node["arguments"];
      const offset = typeof node.start === "number" ? node.start : 0;

      if (calleeName !== undefined && MOCK_MODULE_CALLEES.has(calleeName)) {
        const specifier = Array.isArray(args) ? getStringLiteralValue(args[0]) : undefined;
        if (specifier !== undefined && isMockedDbSpecifier(specifier)) {
          violations.push({
            code: TEST_002_CODE,
            severity,
            file: relPath,
            line: lineNumberFromOffset(parsed.lineStarts, offset),
            message: `Disallowed database/ORM mock \`${calleeName}("${specifier}")\` in integration test.`,
            fix: REMEDIATION,
            docsUrl: TEST_002_DOCS_URL,
          });
        }
        return undefined;
      }

      if (calleeName !== undefined && SPY_ON_CALLEES.has(calleeName)) {
        if (Array.isArray(args) && args.length > 0 && isDbSpyTarget(args[0])) {
          const unwrapped = unwrapExpression(args[0]);
          const targetName =
            unwrapped !== undefined ? getSourceSlice(parsed, unwrapped) : "db";
          violations.push({
            code: TEST_002_CODE,
            severity,
            file: relPath,
            line: lineNumberFromOffset(parsed.lineStarts, offset),
            message: `Disallowed \`${calleeName}(${targetName}, ...)\` spying on a database/ORM client in integration test.`,
            fix: REMEDIATION,
            docsUrl: TEST_002_DOCS_URL,
          });
        }
        return undefined;
      }

      if (isMockDeepDbCall(node, parsed)) {
        violations.push({
          code: TEST_002_CODE,
          severity,
          file: relPath,
          line: lineNumberFromOffset(parsed.lineStarts, offset),
          message: "Disallowed `mockDeep<...>()` of a database/ORM client in integration test.",
          fix: REMEDIATION,
          docsUrl: TEST_002_DOCS_URL,
        });
      }

      return undefined;
    },
  });

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const testNoMockedDbIntegrationRule: Rule = {
  code: TEST_002_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow mocked databases in integration tests",
  description:
    "Flags `vi.mock`/`jest.mock`/`mock.module` of ORM/DB packages or local DB modules, `spyOn` on DB/ORM clients, and `mockDeep<PrismaClient>()` inside integration test files.",
  remediation: REMEDIATION,
  configKeys: ["tiers.static", "rules.TEST-002", "ignore"],
  examples: {
    bad: [
      'vi.mock("@prisma/client");',
      'vi.mock("../src/db");',
      'vi.spyOn(prisma.user, "findMany");',
      "const client = mockDeep<PrismaClient>();",
    ].join("\n"),
    good: [
      "const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });",
      'const { rows } = await pool.query("SELECT 1 AS ok");',
      "expect(rows[0]?.ok).toBe(1);",
    ].join("\n"),
  },
  docsUrl: TEST_002_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isIntegrationTestFile });
    const violations: Violation[] = [];
    for (const relPath of files) {
      const absPath = path.resolve(context.cwd, relPath);
      violations.push(
        ...scanTestNoMockedDbFile(absPath, relPath, context, context.severity),
      );
    }
    return violations;
  },
};
