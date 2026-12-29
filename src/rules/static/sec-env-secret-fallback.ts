import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getStringLiteralValue,
  isAstNode,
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
  type Violation,
} from "../../core/types.ts";

const SEC_007_CODE = "SEC-007";
const SEC_007_DOCS_URL = formatRuleDocsUrl(SEC_007_CODE);

export const SEC_007_REMEDIATION =
  "Remove the hardcoded fallback literal for this secret environment variable and fail fast at startup (e.g., throw an error or validate with a schema) when it is missing.";

const PUBLIC_ENV_PREFIX_PATTERN = /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|REACT_APP_)/;
const DB_OR_REDIS_URL_PATTERN = /(?:^|_)(?:DATABASE_URL|REDIS_URL)$/;
const EXCLUDED_ENV_NAME_PATTERN =
  /PUBLISHABLE|PREFIX|KEY_ID|KEYID|VERSION|HEADER|COOKIE_NAME|URL_PATH|TIMEOUT|TTL|EXPIR|MAX_|MIN_|PORT|HOST|(?:^|_)ENV(?:_|$)/;
const SECRET_ENV_NAME_PATTERN =
  /(?:^|_)(?:SECRET|KEY|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|SIGNING_KEY|AUTH_SECRET|ENCRYPTION_KEY|CLIENT_SECRET|WEBHOOK_SECRET|API_KEY)(?:_|$)|(?:SECRET|TOKEN|PASSWORD|PASSWD|APIKEY|PRIVATEKEY|SIGNINGKEY)/;

const PROD_IDENT_PATTERN = /^(?:isProd|isProduction|IS_PROD|IS_PRODUCTION)$/;
const NON_PROD_IDENT_PATTERN =
  /^(?:isDev|isDevelopment|isTest|isLocal|IS_DEV|IS_DEVELOPMENT|IS_TEST|IS_LOCAL)$/;

const PROD_ENV_VALUES = new Set(["production", "prod"]);
const NON_PROD_ENV_VALUES = new Set(["development", "dev", "test", "local"]);

type EnvGuardPolarity = "prod" | "non-prod" | "unknown-env" | null;

export function isSecretEnvVarName(name: string): boolean {
  const upper = name.toUpperCase();
  if (PUBLIC_ENV_PREFIX_PATTERN.test(upper)) {
    return false;
  }
  if (DB_OR_REDIS_URL_PATTERN.test(upper)) {
    return true;
  }
  if (EXCLUDED_ENV_NAME_PATTERN.test(upper)) {
    return false;
  }
  return SECRET_ENV_NAME_PATTERN.test(upper);
}

function extractProcessEnvName(node: unknown): string | undefined {
  const chain = getMemberChain(node);
  if (chain === undefined) {
    return undefined;
  }
  if (chain.length === 3 && chain[0] === "process" && chain[1] === "env") {
    return chain[2];
  }
  if (
    chain.length === 4 &&
    (chain[0] === "globalThis" || chain[0] === "window") &&
    chain[1] === "process" &&
    chain[2] === "env"
  ) {
    return chain[3];
  }
  return undefined;
}

function extractSecretEnvNameFromOperand(node: unknown): string | undefined {
  const direct = extractProcessEnvName(node);
  if (direct !== undefined && isSecretEnvVarName(direct)) {
    return direct;
  }
  const expr = unwrapExpression(node);
  if (
    expr !== undefined &&
    expr.type === "LogicalExpression" &&
    (expr["operator"] === "??" || expr["operator"] === "||")
  ) {
    return (
      extractSecretEnvNameFromOperand(expr["left"]) ??
      extractSecretEnvNameFromOperand(expr["right"])
    );
  }
  return undefined;
}

function isNodeEnvAccess(node: unknown): boolean {
  const envName = extractProcessEnvName(node);
  if (envName === "NODE_ENV") {
    return true;
  }
  const expr = unwrapExpression(node);
  if (
    expr !== undefined &&
    expr.type === "Identifier" &&
    (expr["name"] === "NODE_ENV" || expr["name"] === "nodeEnv")
  ) {
    return true;
  }
  return false;
}

function invertPolarity(polarity: EnvGuardPolarity): EnvGuardPolarity {
  if (polarity === "prod") {
    return "non-prod";
  }
  if (polarity === "non-prod") {
    return "prod";
  }
  return polarity;
}

function classifyEnvGuardTest(node: unknown): EnvGuardPolarity {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return null;
  }

  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const name = expr["name"];
    if (PROD_IDENT_PATTERN.test(name)) {
      return "prod";
    }
    if (NON_PROD_IDENT_PATTERN.test(name)) {
      return "non-prod";
    }
    return null;
  }

  if (expr.type === "UnaryExpression" && expr["operator"] === "!") {
    return invertPolarity(classifyEnvGuardTest(expr["argument"]));
  }

  if (expr.type === "BinaryExpression") {
    const op = expr["operator"];
    if (op === "===" || op === "==" || op === "!==" || op === "!=") {
      const isEq = op === "===" || op === "==";
      let literal: string | undefined;
      if (isNodeEnvAccess(expr["left"])) {
        literal = getStringLiteralValue(expr["right"]);
      } else if (isNodeEnvAccess(expr["right"])) {
        literal = getStringLiteralValue(expr["left"]);
      }
      if (literal !== undefined) {
        const lower = literal.toLowerCase();
        if (PROD_ENV_VALUES.has(lower)) {
          return isEq ? "prod" : "non-prod";
        }
        if (NON_PROD_ENV_VALUES.has(lower)) {
          return isEq ? "non-prod" : "prod";
        }
        return "unknown-env";
      }
    }
    return null;
  }

  if (expr.type === "LogicalExpression") {
    const leftPol = classifyEnvGuardTest(expr["left"]);
    const rightPol = classifyEnvGuardTest(expr["right"]);
    if (expr["operator"] === "&&") {
      if (leftPol === "non-prod" || rightPol === "non-prod") {
        return "non-prod";
      }
      if (leftPol === "prod" || rightPol === "prod") {
        return "prod";
      }
      return leftPol ?? rightPol;
    }
    if (expr["operator"] === "||") {
      if (leftPol === "non-prod" && rightPol === "non-prod") {
        return "non-prod";
      }
      if (leftPol === "prod" && rightPol === "prod") {
        return "prod";
      }
      if (leftPol === "non-prod" || rightPol === "non-prod") {
        return "non-prod";
      }
      return leftPol ?? rightPol;
    }
  }

  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr["callee"]);
    if (
      callee !== undefined &&
      callee.type === "MemberExpression" &&
      callee["computed"] !== true
    ) {
      const prop = callee["property"];
      const args = expr["arguments"];
      if (
        isAstNode(prop) &&
        prop.type === "Identifier" &&
        prop["name"] === "includes" &&
        Array.isArray(args) &&
        args.length === 1 &&
        isNodeEnvAccess(args[0])
      ) {
        const arr = unwrapExpression(callee["object"]);
        if (arr !== undefined && arr.type === "ArrayExpression") {
          const elements = arr["elements"];
          if (Array.isArray(elements)) {
            const values = elements
              .map((el) => getStringLiteralValue(el)?.toLowerCase())
              .filter((v): v is string => v !== undefined);
            if (
              values.length > 0 &&
              values.every((v) => NON_PROD_ENV_VALUES.has(v))
            ) {
              return "non-prod";
            }
            if (
              values.length > 0 &&
              values.every((v) => PROD_ENV_VALUES.has(v))
            ) {
              return "prod";
            }
          }
        }
        return "unknown-env";
      }
    }
  }

  return null;
}

function statementAlwaysExits(node: unknown): boolean {
  const stmt = isAstNode(node) ? node : undefined;
  if (stmt === undefined) {
    return false;
  }
  if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") {
    return true;
  }
  if (stmt.type === "BlockStatement") {
    const body = stmt["body"];
    if (Array.isArray(body)) {
      return body.some((item) => statementAlwaysExits(item));
    }
  }
  return false;
}

function isInNonProdGuardBranch(
  node: AstNode,
  ancestors: readonly AstNode[],
): boolean {
  let child: AstNode = node;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const parent = ancestors[i];
    if (parent === undefined) {
      continue;
    }

    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      const test = parent["test"];
      if (child !== test) {
        const polarity = classifyEnvGuardTest(test);
        const inConsequent = child === parent["consequent"];
        const inAlternate = child === parent["alternate"];
        if (polarity === "non-prod" && inConsequent) {
          return true;
        }
        if (polarity === "prod" && inAlternate) {
          return true;
        }
      }
    }

    if (parent.type === "BlockStatement" || parent.type === "Program") {
      const body = parent["body"];
      if (Array.isArray(body)) {
        const idx = body.indexOf(child);
        if (idx > 0) {
          for (let j = idx - 1; j >= 0; j -= 1) {
            const prev = body[j];
            if (!isAstNode(prev) || prev.type !== "IfStatement") {
              continue;
            }
            const polarity = classifyEnvGuardTest(prev["test"]);
            if (polarity === "prod" && statementAlwaysExits(prev["consequent"])) {
              return true;
            }
          }
        }
      }
    }

    child = parent;
  }

  return false;
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: RuleContext["severity"],
): readonly Violation[] {
  const violations: Violation[] = [];

  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (node.type !== "LogicalExpression") {
        return;
      }
      const op = node["operator"];
      if (op !== "??" && op !== "||") {
        return;
      }

      const fallback = getStringLiteralValue(node["right"]);
      if (fallback === undefined || fallback.trim().length === 0) {
        return;
      }

      const envName = extractSecretEnvNameFromOperand(node["left"]);
      if (envName === undefined) {
        return;
      }

      if (isInNonProdGuardBranch(node, ancestors)) {
        return;
      }

      const offset = typeof node.start === "number" ? node.start : 0;
      violations.push({
        code: SEC_007_CODE,
        severity,
        file: relPath,
        line: lineNumberFromOffset(parsed.lineStarts, offset),
        message: `Secret environment variable \`process.env.${envName}\` falls back to a non-empty hardcoded literal via \`${op}\`.`,
        fix: SEC_007_REMEDIATION,
        docsUrl: SEC_007_DOCS_URL,
      });
    },
  });

  return violations;
}

export const secEnvSecretFallbackRule: Rule = {
  code: SEC_007_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require fail-fast secret environment variables without hardcoded fallbacks",
  description:
    "Flags `process.env.<SECRET>` (`DATABASE_URL`, `REDIS_URL`, `*SECRET*`, `*KEY*`, `*TOKEN*`, `*PASSWORD*`, `*PASSWD*`, etc.) paired with a non-empty fallback string literal via `??` or `||` outside non-production `NODE_ENV` guard branches. Excludes empty-string normalizations (`?? \"\"`) and public/non-secret variables (`NEXT_PUBLIC_*`, `VITE_*`, `*PUBLISHABLE*`, `*KEY_ID*`, `*PREFIX*`, `*VERSION*`, etc.).",
  remediation: SEC_007_REMEDIATION,
  configKeys: ["tiers.static", "rules.SEC-007", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'const jwtSecret = process.env.JWT_SECRET ?? "dev-secret-change-me";',
      'const dbUrl = process.env.DATABASE_URL || "postgres://localhost:5432/app";',
    ].join("\n"),
    good: [
      "const jwtSecret = process.env.JWT_SECRET;",
      "if (!jwtSecret) {",
      '  throw new Error("JWT_SECRET environment variable is required");',
      "}",
      'const optionalNormalized = process.env.API_SECRET ?? "";',
    ].join("\n"),
  },
  docsUrl: SEC_007_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
    });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(
        path.resolve(context.cwd, relPath),
        relPath,
      );
      if (parsed === null) {
        continue;
      }
      violations.push(...checkParsedFile(parsed, relPath, context.severity));
    }

    return violations;
  },
};
