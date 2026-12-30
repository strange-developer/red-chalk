import path from "node:path";
import {
  getAstCache,
  getCalleeName,
  getMemberChain,
  getObjectProperty,
  getPropertyName,
  getStringLiteralValue,
  hasSpreadElement,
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
  type Severity,
  type Violation,
} from "../../core/types.ts";

const RULE_CODE = "SEC-002";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const FETCH_DIRECT_CALLEES = new Set([
  "fetch",
  "globalThis.fetch",
  "window.fetch",
  "self.fetch",
  "fetchImpl",
]);

const EXACT_CREDENTIAL_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "api-key",
  "apikey",
  "x-signature",
  "stripe-signature",
]);

const NON_CREDENTIAL_HEADERS = new Set(["x-idempotency-key"]);

const CREDENTIAL_HEADER_PATTERN =
  /^(?:x-hub-signature(?:-[a-z0-9]+)?|x-[a-z0-9-]*(?:token|secret|key|signature|auth))$/i;

export const SEC_002_REMEDIATION =
  'Set `redirect: "error"` (or `redirect: "manual"` with explicit origin validation) on outbound `fetch()` calls that send credentials or auth headers, so HTTP 3xx redirects cannot leak secrets cross-origin.';

function isCredentialHeaderName(rawName: string): boolean {
  const normalized = rawName.trim().toLowerCase();
  if (normalized.length === 0 || NON_CREDENTIAL_HEADERS.has(normalized)) {
    return false;
  }
  if (EXACT_CREDENTIAL_HEADERS.has(normalized)) {
    return true;
  }
  return CREDENTIAL_HEADER_PATTERN.test(normalized);
}

function isFetchCall(node: AstNode): string | undefined {
  if (node.type !== "CallExpression") {
    return undefined;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined || chain.length === 0) {
    return undefined;
  }
  const joined = chain.join(".");
  if (FETCH_DIRECT_CALLEES.has(joined)) {
    return joined;
  }
  const last = chain[chain.length - 1];
  if (last === "fetchImpl") {
    return joined;
  }
  return undefined;
}

interface LocalBindings {
  readonly varInits: ReadonlyMap<string, AstNode | null>;
  readonly mutatedHeaderVars: ReadonlyMap<string, readonly string[]>;
}

function collectLocalBindings(parsed: ParsedFile): LocalBindings {
  const varInits = new Map<string, AstNode | null>();
  const mutatedHeaderVars = new Map<string, string[]>();

  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
          return;
        }
        const name = id["name"];
        const init = unwrapExpression(node["init"]);
        if (varInits.has(name)) {
          // Ambiguous re-declaration in another scope.
          varInits.set(name, null);
          return;
        }
        varInits.set(name, init ?? null);
        return;
      }

      // Track `headers.set("Authorization", ...)` and `headers.append("Authorization", ...)`.
      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (
          chain !== undefined &&
          chain.length === 2 &&
          chain[0] !== undefined &&
          (chain[1] === "set" || chain[1] === "append")
        ) {
          const args = node["arguments"];
          if (Array.isArray(args) && args.length >= 1) {
            const headerName = getStringLiteralValue(args[0]);
            if (headerName !== undefined) {
              const existing = mutatedHeaderVars.get(chain[0]) ?? [];
              existing.push(headerName);
              mutatedHeaderVars.set(chain[0], existing);
            }
          }
        }
        return;
      }

      // Track `headers["Authorization"] = ...` / `headers.Authorization = ...`.
      if (node.type === "AssignmentExpression" && node["operator"] === "=") {
        const left = unwrapExpression(node["left"]);
        if (left !== undefined && left.type === "MemberExpression") {
          const obj = unwrapExpression(left["object"]);
          if (obj !== undefined && obj.type === "Identifier" && typeof obj["name"] === "string") {
            const propName =
              left["computed"] === true
                ? getStringLiteralValue(left["property"])
                : getPropertyName(left["property"]);
            if (propName !== undefined) {
              const existing = mutatedHeaderVars.get(obj["name"]) ?? [];
              existing.push(propName);
              mutatedHeaderVars.set(obj["name"], existing);
            }
          }
        }
      }
    },
  });

  return { varInits, mutatedHeaderVars };
}

function resolveLocalString(
  rawNode: unknown,
  bindings: LocalBindings,
  depth = 0,
): string | undefined {
  if (depth > 3) {
    return undefined;
  }
  const direct = getStringLiteralValue(rawNode);
  if (direct !== undefined) {
    return direct;
  }
  const expr = unwrapExpression(rawNode);
  if (expr !== undefined && expr.type === "Identifier" && typeof expr["name"] === "string") {
    const init = bindings.varInits.get(expr["name"]);
    if (init !== undefined && init !== null) {
      return resolveLocalString(init, bindings, depth + 1);
    }
  }
  return undefined;
}

function isRelativeUrlTarget(rawNode: unknown, bindings: LocalBindings, depth = 0): boolean {
  if (depth > 3) {
    return false;
  }
  const expr = unwrapExpression(rawNode);
  if (expr === undefined) {
    return false;
  }

  const strVal = getStringLiteralValue(expr);
  if (strVal !== undefined) {
    return strVal.startsWith("/") && !strVal.startsWith("//");
  }

  if (expr.type === "TemplateLiteral") {
    const quasis = expr["quasis"];
    if (Array.isArray(quasis) && quasis.length > 0 && isAstNode(quasis[0])) {
      const val = quasis[0]["value"];
      if (typeof val === "object" && val !== null) {
        const record = val as Record<string, unknown>;
        const head =
          typeof record["cooked"] === "string"
            ? record["cooked"]
            : typeof record["raw"] === "string"
              ? record["raw"]
              : undefined;
        if (head !== undefined) {
          return head.startsWith("/") && !head.startsWith("//");
        }
      }
    }
    return false;
  }

  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const init = bindings.varInits.get(expr["name"]);
    if (init !== undefined && init !== null) {
      return isRelativeUrlTarget(init, bindings, depth + 1);
    }
  }

  return false;
}

function findCredentialHeaderInExpr(
  rawNode: unknown,
  bindings: LocalBindings,
  depth = 0,
): string | undefined {
  if (depth > 4) {
    return undefined;
  }
  const expr = unwrapExpression(rawNode);
  if (expr === undefined) {
    return undefined;
  }

  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const varName = expr["name"];
    const mutated = bindings.mutatedHeaderVars.get(varName);
    if (mutated !== undefined) {
      for (const headerName of mutated) {
        if (isCredentialHeaderName(headerName)) {
          return headerName;
        }
      }
    }
    const init = bindings.varInits.get(varName);
    if (init !== undefined && init !== null) {
      return findCredentialHeaderInExpr(init, bindings, depth + 1);
    }
    return undefined;
  }

  if (expr.type === "ObjectExpression") {
    const properties = expr["properties"];
    if (!Array.isArray(properties)) {
      return undefined;
    }
    for (const prop of properties) {
      if (!isAstNode(prop)) {
        continue;
      }
      if (prop.type === "Property") {
        const propName =
          prop["computed"] === true
            ? resolveLocalString(prop["key"], bindings, depth + 1)
            : getPropertyName(prop["key"]);
        if (propName !== undefined && isCredentialHeaderName(propName)) {
          return propName;
        }
      } else if (prop.type === "SpreadElement") {
        const fromSpread = findCredentialHeaderInExpr(prop["argument"], bindings, depth + 1);
        if (fromSpread !== undefined) {
          return fromSpread;
        }
      }
    }
    return undefined;
  }

  if (expr.type === "NewExpression") {
    const calleeName = getCalleeName(expr);
    if (
      calleeName === "Headers" ||
      calleeName === "globalThis.Headers" ||
      calleeName === "window.Headers"
    ) {
      const args = expr["arguments"];
      if (Array.isArray(args) && args.length >= 1) {
        return findCredentialHeaderInExpr(args[0], bindings, depth + 1);
      }
    }
    return undefined;
  }

  if (expr.type === "ArrayExpression") {
    const elements = expr["elements"];
    if (!Array.isArray(elements)) {
      return undefined;
    }
    for (const elem of elements) {
      const unwrapped = unwrapExpression(elem);
      if (unwrapped !== undefined && unwrapped.type === "ArrayExpression") {
        const pair = unwrapped["elements"];
        if (Array.isArray(pair) && pair.length >= 1) {
          const headerName = resolveLocalString(pair[0], bindings, depth + 1);
          if (headerName !== undefined && isCredentialHeaderName(headerName)) {
            return headerName;
          }
        }
      }
    }
    return undefined;
  }

  return undefined;
}

function resolveOptionsObject(
  rawNode: unknown,
  bindings: LocalBindings,
  depth = 0,
): AstNode | undefined {
  if (depth > 3) {
    return undefined;
  }
  const expr = unwrapExpression(rawNode);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "ObjectExpression") {
    return expr;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const init = bindings.varInits.get(expr["name"]);
    if (init !== undefined && init !== null) {
      return resolveOptionsObject(init, bindings, depth + 1);
    }
  }
  return undefined;
}

function isUndefinedOrNull(node: AstNode | undefined): boolean {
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
  return false;
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  const bindings = collectLocalBindings(parsed);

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

  walkAst(parsed.program, {
    enter(node) {
      const calleeLabel = isFetchCall(node);
      if (calleeLabel === undefined) {
        return;
      }
      const args = node["arguments"];
      if (!Array.isArray(args) || args.length < 2) {
        return;
      }

      // Exempt safe relative path literals ("/api/..." and `/api/${id}`).
      if (isRelativeUrlTarget(args[0], bindings)) {
        return;
      }

      const optionsObj = resolveOptionsObject(args[1], bindings);
      if (optionsObj === undefined) {
        return;
      }

      let credentialHeader: string | undefined;
      const headersProp = getObjectProperty(optionsObj, "headers");
      if (headersProp !== undefined) {
        credentialHeader = findCredentialHeaderInExpr(headersProp["value"], bindings);
      } else {
        const props = optionsObj["properties"];
        if (Array.isArray(props)) {
          for (const prop of props) {
            if (!isAstNode(prop) || prop.type !== "SpreadElement") {
              continue;
            }
            const spreadObj = resolveOptionsObject(prop["argument"], bindings);
            if (spreadObj !== undefined) {
              const spreadHeaders = getObjectProperty(spreadObj, "headers");
              if (spreadHeaders !== undefined) {
                const found = findCredentialHeaderInExpr(spreadHeaders["value"], bindings);
                if (found !== undefined) {
                  credentialHeader = found;
                  break;
                }
              }
            }
          }
        }
      }
      if (credentialHeader === undefined) {
        return;
      }

      const redirectProp = getObjectProperty(optionsObj, "redirect");
      const hasSpread = hasSpreadElement(optionsObj);

      if (redirectProp !== undefined) {
        const redirectValNode = unwrapExpression(redirectProp["value"]);
        const redirectVal = resolveLocalString(redirectValNode, bindings);
        if (redirectVal !== undefined) {
          const normalized = redirectVal.toLowerCase();
          if (normalized === "error" || normalized === "manual") {
            return;
          }
          if (normalized === "follow") {
            report(
              node,
              `\`${calleeLabel}()\` sends credential header \`${credentialHeader}\` with \`redirect: "follow"\`, which can forward secrets to redirect targets.`,
              'Replace `redirect: "follow"` with `redirect: "error"` (or `redirect: "manual"` with explicit origin validation).',
            );
            return;
          }
        }
        if (isUndefinedOrNull(redirectValNode) && !hasSpread) {
          report(
            node,
            `\`${calleeLabel}()\` sends credential header \`${credentialHeader}\` without \`redirect: "error"\` or \`redirect: "manual"\`.`,
            'Set `redirect: "error"` (or `redirect: "manual"` with explicit origin validation) on the fetch options object.',
          );
        }
        return;
      }

      if (!hasSpread) {
        report(
          node,
          `\`${calleeLabel}()\` sends credential header \`${credentialHeader}\` without setting \`redirect: "error"\` or \`redirect: "manual"\` (defaults to \`"follow"\`).`,
          'Add `redirect: "error"` (or `redirect: "manual"` with explicit origin validation) to the fetch options object.',
        );
      }
    },
  });

  return violations;
}

export const secFetchRedirectRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require explicit redirect safety on credential-bearing fetch() calls",
  description:
    'Flags outbound `fetch()` / `fetchImpl()` calls sending credential or auth headers (`Authorization`, `Cookie`, `X-API-Key`, `X-*-Token`, etc.) without `redirect: "error"` or `redirect: "manual"` (and always flags explicit `redirect: "follow"`). Exempts relative path URL literals starting with `"/"`.',
  remediation: SEC_002_REMEDIATION,
  configKeys: ["tiers.static", "rules.SEC-002", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      "export async function fetchPartner(url: string, apiKey: string) {",
      "  return fetch(url, {",
      '    headers: { Authorization: `Bearer ${apiKey}` },',
      "  });",
      "}",
    ].join("\n"),
    good: [
      "export async function fetchPartner(url: string, apiKey: string) {",
      "  return fetch(url, {",
      '    headers: { Authorization: `Bearer ${apiKey}` },',
      '    redirect: "error",',
      "  });",
      "}",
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
