import path from "node:path";
import {
  getAstCache,
  getImportedLocalNames,
  getMemberChain,
  getNumericLiteralValue,
  getObjectProperty,
  hasRuntimeImport,
  hasSpreadElement,
  lineNumberFromOffset,
  unwrapExpression,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import { isNonTestCodeFile, resolveTargetFiles } from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const RULE_CODE = "REL-002";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const POOL_PACKAGES = [
  "pg",
  "pg-pool",
  "postgres",
  "knex",
  "mysql2",
  "ioredis",
  "redis",
] as const;

export const REL_002_REMEDIATION =
  "Configure finite, positive pool bounds and timeouts (e.g. `max`, `connectionTimeoutMillis`, `idleTimeoutMillis`, `connectTimeout`). Avoid `0`, `Infinity`, or unbounded retry settings (`maxRetriesPerRequest: null` is only exempt when `bullmq` is imported in the same file).";

function isUnboundedNumericValue(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "Literal" && node["value"] === null) {
    return true;
  }
  if (node.type === "Identifier" && node["name"] === "undefined") {
    return true;
  }
  if (node.type === "UnaryExpression" && node["operator"] === "void") {
    return true;
  }
  const num = getNumericLiteralValue(node);
  return num !== undefined && (num <= 0 || !Number.isFinite(num));
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  if (!hasRuntimeImport(parsed, POOL_PACKAGES)) {
    return [];
  }

  const hasBullmq = hasRuntimeImport(parsed, ["bullmq"]);

  const pgPoolNamed = getImportedLocalNames(parsed, ["pg"], "Pool");
  const pgPoolDefault = getImportedLocalNames(parsed, ["pg-pool"], "default");
  const pgDefault = getImportedLocalNames(parsed, ["pg"], "default");
  const pgNamespace = getImportedLocalNames(parsed, ["pg"], "*");
  const pgPoolClasses = new Set([...pgPoolNamed, ...pgPoolDefault]);
  const pgObjects = new Set([...pgDefault, ...pgNamespace]);

  const postgresNames = new Set([
    ...getImportedLocalNames(parsed, ["postgres"], "default"),
    ...getImportedLocalNames(parsed, ["postgres"], "*"),
  ]);

  const knexNames = new Set([
    ...getImportedLocalNames(parsed, ["knex"], "default"),
    ...getImportedLocalNames(parsed, ["knex"], "*"),
    ...getImportedLocalNames(parsed, ["knex"], "knex"),
  ]);

  const mysql2Objs = new Set([
    ...getImportedLocalNames(parsed, ["mysql2"], "default"),
    ...getImportedLocalNames(parsed, ["mysql2"], "*"),
  ]);
  const mysql2CreatePool = getImportedLocalNames(parsed, ["mysql2"], "createPool");

  const ioredisClasses = new Set([
    ...getImportedLocalNames(parsed, ["ioredis"], "default"),
    ...getImportedLocalNames(parsed, ["ioredis"], "Redis"),
  ]);
  const ioredisNamespaces = getImportedLocalNames(parsed, ["ioredis"], "*");

  const redisObjs = new Set([
    ...getImportedLocalNames(parsed, ["redis"], "default"),
    ...getImportedLocalNames(parsed, ["redis"], "*"),
  ]);
  const redisCreators = new Set([
    ...getImportedLocalNames(parsed, ["redis"], "createClient"),
    ...getImportedLocalNames(parsed, ["redis"], "createCluster"),
  ]);

  const violations: Violation[] = [];

  const report = (node: AstNode, message: string, fix: string): void => {
    const offset = typeof node.start === "number" ? node.start : 0;
    violations.push({
      code: RULE_CODE,
      severity,
      file: relPath,
      line: lineNumberFromOffset(parsed.lineStarts, offset),
      message,
      fix,
      docsUrl: DOCS_URL,
    });
  };

  const checkUnboundedProps = (
    obj: AstNode,
    keys: readonly string[],
    label: string,
  ): void => {
    if (hasSpreadElement(obj)) {
      return;
    }
    for (const key of keys) {
      const prop = getObjectProperty(obj, key);
      if (prop !== undefined && isUnboundedNumericValue(unwrapExpression(prop["value"]))) {
        report(
          prop,
          `${label} sets unbounded \`${key}\` value.`,
          `Set \`${key}\` to a finite positive number.`,
        );
      }
    }
  };

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "NewExpression" && node.type !== "CallExpression") {
        return;
      }
      const args = node["arguments"];
      if (!Array.isArray(args)) {
        return;
      }
      const chain = getMemberChain(node["callee"]);
      if (chain === undefined || chain.length === 0) {
        return;
      }
      const root = chain[0] ?? "";
      const member = chain[1];

      // 1. pg / pg-pool: new Pool({...})
      const isPgPool =
        node.type === "NewExpression" &&
        ((chain.length === 1 && pgPoolClasses.has(root)) ||
          (chain.length === 2 && pgObjects.has(root) && member === "Pool"));
      if (isPgPool) {
        if (args.length === 0) {
          report(
            node,
            "`new Pool()` is missing explicit `max` and `connectionTimeoutMillis` bounds.",
            "Pass explicit finite bounds: `new Pool({ max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 })`.",
          );
          return;
        }
        const opts = unwrapExpression(args[0]);
        if (opts === undefined || opts.type !== "ObjectExpression" || hasSpreadElement(opts)) {
          return;
        }
        const missing: string[] = [];
        const maxProp = getObjectProperty(opts, "max");
        const connTimeoutProp = getObjectProperty(opts, "connectionTimeoutMillis");
        if (maxProp === undefined) {
          missing.push("`max`");
        }
        if (connTimeoutProp === undefined) {
          missing.push("`connectionTimeoutMillis`");
        }
        if (missing.length > 0) {
          report(
            node,
            `\`new Pool({...})\` is missing ${missing.join(" and ")}.`,
            "Specify finite positive `max` and `connectionTimeoutMillis` values in the pool options.",
          );
        }
        checkUnboundedProps(
          opts,
          ["max", "connectionTimeoutMillis", "idleTimeoutMillis"],
          "PostgreSQL pool",
        );
        return;
      }

      // 2. postgres (postgres.js)
      if (node.type === "CallExpression" && chain.length === 1 && postgresNames.has(root)) {
        const opts =
          args.length >= 2 ? unwrapExpression(args[1]) : unwrapExpression(args[0]);
        if (opts !== undefined && opts.type === "ObjectExpression") {
          checkUnboundedProps(
            opts,
            [
              "max",
              "idle_timeout",
              "connect_timeout",
              "idleTimeoutMillis",
              "connectionTimeoutMillis",
              "connectTimeout",
            ],
            "PostgreSQL client",
          );
        }
        return;
      }

      // 3. knex
      if (node.type === "CallExpression" && chain.length === 1 && knexNames.has(root)) {
        const cfg = unwrapExpression(args[0]);
        if (cfg !== undefined && cfg.type === "ObjectExpression" && !hasSpreadElement(cfg)) {
          const poolProp = getObjectProperty(cfg, "pool");
          const poolObj = poolProp !== undefined ? unwrapExpression(poolProp["value"]) : undefined;
          if (poolObj !== undefined && poolObj.type === "ObjectExpression") {
            checkUnboundedProps(
              poolObj,
              [
                "max",
                "idleTimeoutMillis",
                "acquireTimeoutMillis",
                "createTimeoutMillis",
                "connectionTimeoutMillis",
              ],
              "Knex pool",
            );
          }
          const connProp = getObjectProperty(cfg, "connection");
          const connObj = connProp !== undefined ? unwrapExpression(connProp["value"]) : undefined;
          if (connObj !== undefined && connObj.type === "ObjectExpression") {
            checkUnboundedProps(
              connObj,
              ["connectionTimeoutMillis", "connectTimeout"],
              "Knex connection",
            );
          }
        }
        return;
      }

      // 4. mysql2
      const isMysqlPool =
        node.type === "CallExpression" &&
        ((chain.length === 1 && mysql2CreatePool.has(root)) ||
          (chain.length === 2 && mysql2Objs.has(root) && member === "createPool"));
      if (isMysqlPool && args.length >= 1) {
        const opts = unwrapExpression(args[0]);
        if (opts !== undefined && opts.type === "ObjectExpression") {
          checkUnboundedProps(
            opts,
            ["connectionLimit", "connectTimeout", "idleTimeout"],
            "MySQL pool",
          );
        }
        return;
      }

      // 5. ioredis
      const isIoredis =
        node.type === "NewExpression" &&
        ((chain.length === 1 && ioredisClasses.has(root)) ||
          (chain.length === 2 && ioredisNamespaces.has(root) && member === "Redis"));
      if (isIoredis) {
        for (const arg of args) {
          const opts = unwrapExpression(arg);
          if (opts === undefined || opts.type !== "ObjectExpression" || hasSpreadElement(opts)) {
            continue;
          }
          checkUnboundedProps(opts, ["connectTimeout"], "Redis client");
          const retriesProp = getObjectProperty(opts, "maxRetriesPerRequest");
          if (retriesProp !== undefined) {
            const retriesVal = unwrapExpression(retriesProp["value"]);
            const num = getNumericLiteralValue(retriesVal);
            if (num !== undefined && !Number.isFinite(num)) {
              report(
                retriesProp,
                "Redis client sets unbounded `maxRetriesPerRequest: Infinity`.",
                "Set `maxRetriesPerRequest` to a finite positive integer (e.g. `3`).",
              );
            } else if (
              !hasBullmq &&
              retriesVal !== undefined &&
              retriesVal.type === "Literal" &&
              retriesVal["value"] === null
            ) {
              report(
                retriesProp,
                "Redis client sets `maxRetriesPerRequest: null` without `bullmq` imported in this file.",
                "Set `maxRetriesPerRequest` to a finite integer (e.g. `3`), or import `bullmq` if this connection backs a BullMQ Worker.",
              );
            }
          }
        }
        return;
      }

      // 6. redis (node-redis)
      const isNodeRedis =
        node.type === "CallExpression" &&
        ((chain.length === 1 && redisCreators.has(root)) ||
          (chain.length === 2 &&
            redisObjs.has(root) &&
            (member === "createClient" || member === "createCluster")));
      if (isNodeRedis && args.length >= 1) {
        const opts = unwrapExpression(args[0]);
        if (opts !== undefined && opts.type === "ObjectExpression" && !hasSpreadElement(opts)) {
          checkUnboundedProps(opts, ["connectTimeout"], "Redis client");
          const socketProp = getObjectProperty(opts, "socket");
          const socketObj =
            socketProp !== undefined ? unwrapExpression(socketProp["value"]) : undefined;
          if (socketObj !== undefined && socketObj.type === "ObjectExpression") {
            checkUnboundedProps(socketObj, ["connectTimeout"], "Redis socket");
          }
        }
      }
    },
  });

  return violations;
}

export const relPoolBoundsRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require bounded DB and Redis connection pool settings",
  description:
    "Flags missing or unbounded pool/timeout configuration (`max`, `connectionTimeoutMillis`, `idleTimeoutMillis`, `connectTimeout`, `maxRetriesPerRequest`) for `pg`, `pg-pool`, `postgres`, `knex`, `mysql2`, `ioredis`, and `redis`. Exempts `maxRetriesPerRequest: null` when `bullmq` is imported in the same file.",
  remediation: REL_002_REMEDIATION,
  configKeys: ["tiers.static", "rules.REL-002", "ignore"],
  examples: {
    bad: [
      'import { Pool } from "pg";',
      "const pool = new Pool({ connectionString: process.env.DATABASE_URL });",
      "const pool2 = new Pool({ max: 0, connectionTimeoutMillis: 0 });",
    ].join("\n"),
    good: [
      'import { Pool } from "pg";',
      "const pool = new Pool({ max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });",
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isNonTestCodeFile });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(path.resolve(context.cwd, relPath), relPath);
      if (parsed === null) {
        continue;
      }
      violations.push(...scanFile(parsed, relPath, context.severity));
    }

    return violations;
  },
};
