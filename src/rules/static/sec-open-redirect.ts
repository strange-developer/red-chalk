import path from "node:path";
import {
  getAstCache,
  getCalleeName,
  getMemberChain,
  getNumericLiteralValue,
  getPropertyName,
  getStringLiteralValue,
  isAstNode,
  isFunctionNode,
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

const RULE_CODE = "SEC-004";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const QUERY_ROOT_NAMES = new Set(["req", "request", "ctx"]);

const QUERY_REDIRECT_PROPS = new Set([
  "next",
  "redirect",
  "returnto",
  "callbackurl",
  "redirectto",
  "returnurl",
  "redirecturl",
  "to",
  "dest",
  "destination",
  "continue",
  "target",
]);

const SANITIZER_NAME_PATTERN =
  /(?:sanitize|safe|validate|valid|allowlist|whitelist|clean|guard|ensure|resolve|normalize|parse|isSafe|isValid|isRelative|isLocal|isInternal)/i;

const REDIRECT_VAR_NAME_PATTERN =
  /(?:redirect|next|return|callback|target|dest|url|path|href)/i;

const REDIRECT_TO_WORD_PATTERN = /(?:^|[_-])to$|[a-z0-9]To$/;

const PROTOCOL_RELATIVE_REGEX_PATTERNS = [
  /\^\\?\/\\?\//,
  /\^\\?\/\(\?!\\?\/\)/,
  /\^\\?\/\[\^[^[\]]*\/[^[\]]*\]/,
  /\^\\?\/\[\\?\/\\\\\]/,
  /\^\[\\?\/\\\\\]\{2\}/,
  /\\?\/\\?\/|\\?\/\\\\/,
];

const LOCATION_ASSIGN_TARGETS = new Set([
  "window.location.href",
  "location.href",
  "document.location.href",
  "globalThis.location.href",
  "window.location",
  "location",
  "document.location",
  "globalThis.location",
]);

const LOCATION_METHOD_CALLEES = new Set([
  "window.location.assign",
  "window.location.replace",
  "location.assign",
  "location.replace",
  "document.location.assign",
  "document.location.replace",
  "globalThis.location.assign",
  "globalThis.location.replace",
]);

const DIRECT_REDIRECT_CALLEES = new Set(["redirect", "permanentRedirect"]);

const SERVER_REDIRECT_RECEIVERS = new Set([
  "res",
  "response",
  "reply",
  "c",
  "ctx",
]);

const URL_ORIGIN_PROPS = new Set(["origin", "host", "hostname"]);

export const SEC_004_REMEDIATION =
  'Validate untrusted redirect targets before navigating: allow only same-origin paths verified with both `target.startsWith("/")` and `!target.startsWith("//")` (and `!target.startsWith("/\\\\")`), or parse with `new URL(target, baseOrigin)` and assert `parsed.origin === baseOrigin`.';

function isRedirectVariableName(name: string): boolean {
  return REDIRECT_VAR_NAME_PATTERN.test(name) || REDIRECT_TO_WORD_PATTERN.test(name);
}

function isSanitizerCall(node: AstNode): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  const fnName = chain[chain.length - 1];
  if (fnName === undefined) {
    return false;
  }
  if (fnName === "encodeURIComponent" || fnName === "encodeURI") {
    return true;
  }
  return SANITIZER_NAME_PATTERN.test(fnName);
}

function collectUrlSearchParamsVars(scopeRoot: AstNode): ReadonlySet<string> {
  const names = new Set<string>();
  walkAst(scopeRoot, {
    enter(node) {
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
        return;
      }
      const init = unwrapExpression(node["init"]);
      if (init === undefined) {
        return;
      }
      if (init.type === "NewExpression" && getCalleeName(init) === "URLSearchParams") {
        names.add(id["name"]);
        return;
      }
      if (init.type === "MemberExpression") {
        const prop = getPropertyName(init["property"]);
        if (prop === "searchParams") {
          names.add(id["name"]);
        }
      }
    },
  });
  return names;
}

function isZeroHopUntrustedExpr(
  rawNode: unknown,
  urlSearchParamsVars: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > 4) {
    return false;
  }
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return false;
  }

  // `searchParams.get(...)`, `url.searchParams.get(...)`, `new URLSearchParams(...).get(...)`, `c.req.query(...)`
  if (node.type === "CallExpression") {
    if (isSanitizerCall(node)) {
      return false;
    }
    const callee = unwrapExpression(node["callee"]);
    if (callee !== undefined && callee.type === "MemberExpression") {
      const prop = getPropertyName(callee["property"]);
      const obj = unwrapExpression(callee["object"]);

      if (prop === "get" && obj !== undefined) {
        if (obj.type === "NewExpression" && getCalleeName(obj) === "URLSearchParams") {
          return true;
        }
        const objChain = getMemberChain(obj);
        if (objChain !== undefined && objChain.length > 0) {
          const last = objChain[objChain.length - 1];
          if (last === "searchParams" || (last !== undefined && urlSearchParamsVars.has(last))) {
            return true;
          }
        }
        // `new URL(req.url).searchParams.get(...)`
        if (
          obj.type === "MemberExpression" &&
          getPropertyName(obj["property"]) === "searchParams"
        ) {
          return true;
        }
      }

      // Hono: `c.req.query("next")`
      if (prop === "query") {
        const objChain = getMemberChain(obj);
        if (objChain !== undefined && objChain.join(".") === "c.req") {
          return true;
        }
      }

      // Pass-through string methods like `.trim()` or `.toString()`
      if (prop === "trim" || prop === "toString") {
        return isZeroHopUntrustedExpr(obj, urlSearchParamsVars, depth + 1);
      }
    } else if (
      callee !== undefined &&
      callee.type === "Identifier" &&
      callee["name"] === "String"
    ) {
      const args = node["arguments"];
      if (Array.isArray(args) && args.length >= 1) {
        return isZeroHopUntrustedExpr(args[0], urlSearchParamsVars, depth + 1);
      }
    }
    return false;
  }

  // `req.query.*`, `request.query.*`, `ctx.query.*`, `query.next`, `searchParams.next`
  if (node.type === "MemberExpression") {
    const obj = unwrapExpression(node["object"]);
    const propName =
      node["computed"] === true
        ? getStringLiteralValue(node["property"])
        : getPropertyName(node["property"]);

    if (obj !== undefined) {
      const objChain = getMemberChain(obj);
      if (objChain !== undefined) {
        if (
          objChain.length >= 2 &&
          objChain[objChain.length - 1] === "query" &&
          objChain[objChain.length - 2] !== undefined &&
          QUERY_ROOT_NAMES.has(objChain[objChain.length - 2]!)
        ) {
          return true;
        }
        if (
          objChain.length === 1 &&
          (objChain[0] === "query" || objChain[0] === "searchParams") &&
          propName !== undefined &&
          QUERY_REDIRECT_PROPS.has(propName.toLowerCase())
        ) {
          return true;
        }
      }
    }
    return false;
  }

  // `untrusted ?? "/"` or `untrusted || "/"`
  if (node.type === "LogicalExpression") {
    const op = node["operator"];
    if (op === "??" || op === "||") {
      return (
        isZeroHopUntrustedExpr(node["left"], urlSearchParamsVars, depth + 1) ||
        isZeroHopUntrustedExpr(node["right"], urlSearchParamsVars, depth + 1)
      );
    }
    if (op === "&&") {
      return isZeroHopUntrustedExpr(node["right"], urlSearchParamsVars, depth + 1);
    }
  }

  if (node.type === "ConditionalExpression") {
    return (
      isZeroHopUntrustedExpr(node["consequent"], urlSearchParamsVars, depth + 1) ||
      isZeroHopUntrustedExpr(node["alternate"], urlSearchParamsVars, depth + 1)
    );
  }

  return false;
}

function isQueryObjectExpr(rawNode: unknown): "full" | "redirect-props-only" | undefined {
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return undefined;
  }
  const chain = getMemberChain(node);
  if (chain === undefined) {
    return undefined;
  }
  if (
    chain.length >= 2 &&
    chain[chain.length - 1] === "query" &&
    chain[chain.length - 2] !== undefined &&
    QUERY_ROOT_NAMES.has(chain[chain.length - 2]!)
  ) {
    return "full";
  }
  if (chain.length === 1 && (chain[0] === "query" || chain[0] === "searchParams")) {
    return "redirect-props-only";
  }
  return undefined;
}

function collectUntrustedLocalVars(
  scopeRoot: AstNode,
  urlSearchParamsVars: ReadonlySet<string>,
): ReadonlySet<string> {
  const untrusted = new Set<string>();
  const sanitized = new Set<string>();

  walkAst(scopeRoot, {
    enter(node) {
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }

      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (!isAstNode(id) || init === undefined) {
          return;
        }

        if (id.type === "Identifier" && typeof id["name"] === "string") {
          const varName = id["name"];
          if (init.type === "CallExpression" && isSanitizerCall(init)) {
            sanitized.add(varName);
            return;
          }
          if (isZeroHopUntrustedExpr(init, urlSearchParamsVars)) {
            untrusted.add(varName);
          }
          return;
        }

        // Destructuring: `const { next } = req.query` / `const { next = "/" } = query`
        if (id.type === "ObjectPattern") {
          const queryKind = isQueryObjectExpr(init);
          if (queryKind === undefined) {
            return;
          }
          const props = id["properties"];
          if (!Array.isArray(props)) {
            return;
          }
          for (const prop of props) {
            if (!isAstNode(prop) || prop.type !== "Property") {
              continue;
            }
            const keyName = getPropertyName(prop["key"]);
            if (
              queryKind === "redirect-props-only" &&
              (keyName === undefined || !QUERY_REDIRECT_PROPS.has(keyName.toLowerCase()))
            ) {
              continue;
            }
            const valueNode = prop["value"];
            if (!isAstNode(valueNode)) {
              continue;
            }
            if (valueNode.type === "Identifier" && typeof valueNode["name"] === "string") {
              untrusted.add(valueNode["name"]);
            } else if (valueNode.type === "AssignmentPattern") {
              const left = valueNode["left"];
              if (
                isAstNode(left) &&
                left.type === "Identifier" &&
                typeof left["name"] === "string"
              ) {
                untrusted.add(left["name"]);
              }
            }
          }
        }
        return;
      }

      if (node.type === "AssignmentExpression" && node["operator"] === "=") {
        const left = unwrapExpression(node["left"]);
        const right = unwrapExpression(node["right"]);
        if (
          left !== undefined &&
          left.type === "Identifier" &&
          typeof left["name"] === "string" &&
          right !== undefined &&
          right.type === "CallExpression" &&
          isSanitizerCall(right)
        ) {
          sanitized.add(left["name"]);
        }
      }
    },
  });

  for (const name of sanitized) {
    untrusted.delete(name);
  }
  return untrusted;
}

interface UntrustedMatch {
  readonly label: string;
  readonly varName?: string;
}

function matchUntrustedTarget(
  rawNode: unknown,
  untrustedVars: ReadonlySet<string>,
  urlSearchParamsVars: ReadonlySet<string>,
  depth = 0,
): UntrustedMatch | undefined {
  if (depth > 4) {
    return undefined;
  }
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return undefined;
  }

  // Exempt prefixed templates like `/prefix/${encodeURIComponent(x)}` or `/users/${x}`.
  if (node.type === "TemplateLiteral") {
    return undefined;
  }
  if (node.type === "BinaryExpression" && node["operator"] === "+") {
    return undefined;
  }

  if (node.type === "CallExpression") {
    if (isSanitizerCall(node)) {
      return undefined;
    }
    if (isZeroHopUntrustedExpr(node, urlSearchParamsVars)) {
      return { label: "untrusted query parameter" };
    }
    const callee = unwrapExpression(node["callee"]);
    if (callee !== undefined && callee.type === "MemberExpression") {
      const prop = getPropertyName(callee["property"]);
      if (prop === "trim" || prop === "toString") {
        return matchUntrustedTarget(
          callee["object"],
          untrustedVars,
          urlSearchParamsVars,
          depth + 1,
        );
      }
    } else if (
      callee !== undefined &&
      callee.type === "Identifier" &&
      callee["name"] === "String"
    ) {
      const args = node["arguments"];
      if (Array.isArray(args) && args.length >= 1) {
        return matchUntrustedTarget(args[0], untrustedVars, urlSearchParamsVars, depth + 1);
      }
    }
    return undefined;
  }

  if (node.type === "Identifier" && typeof node["name"] === "string") {
    if (untrustedVars.has(node["name"])) {
      return { label: `\`${node["name"]}\``, varName: node["name"] };
    }
    return undefined;
  }

  if (isZeroHopUntrustedExpr(node, urlSearchParamsVars)) {
    return { label: "untrusted query parameter" };
  }

  if (node.type === "LogicalExpression") {
    const op = node["operator"];
    if (op === "??" || op === "||") {
      return (
        matchUntrustedTarget(node["left"], untrustedVars, urlSearchParamsVars, depth + 1) ??
        matchUntrustedTarget(node["right"], untrustedVars, urlSearchParamsVars, depth + 1)
      );
    }
    if (op === "&&") {
      return matchUntrustedTarget(node["right"], untrustedVars, urlSearchParamsVars, depth + 1);
    }
  }

  if (node.type === "ConditionalExpression") {
    // If the ternary test itself calls a sanitizer/validator, treat it as validated.
    if (testCallsValidatorOrSafeCheck(node["test"])) {
      return undefined;
    }
    return (
      matchUntrustedTarget(node["consequent"], untrustedVars, urlSearchParamsVars, depth + 1) ??
      matchUntrustedTarget(node["alternate"], untrustedVars, urlSearchParamsVars, depth + 1)
    );
  }

  return undefined;
}

function getRegexPattern(node: AstNode): string | undefined {
  if (node.type !== "Literal") {
    return undefined;
  }
  const regex = node["regex"];
  if (typeof regex === "object" && regex !== null) {
    const pattern = (regex as Record<string, unknown>)["pattern"];
    if (typeof pattern === "string") {
      return pattern;
    }
  }
  return undefined;
}

function regexRejectsProtocolRelative(pattern: string): boolean {
  for (const re of PROTOCOL_RELATIVE_REGEX_PATTERNS) {
    if (re.test(pattern)) {
      return true;
    }
  }
  return false;
}

function isStartsWithCall(
  node: AstNode,
  expectedPrefix: string,
  targetVarName?: string,
): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(node["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return false;
  }
  if (getPropertyName(callee["property"]) !== "startsWith") {
    return false;
  }
  const args = node["arguments"];
  if (!Array.isArray(args) || args.length < 1) {
    return false;
  }
  if (getStringLiteralValue(args[0]) !== expectedPrefix) {
    return false;
  }
  if (targetVarName !== undefined) {
    const chain = getMemberChain(callee["object"]);
    if (chain === undefined || chain[chain.length - 1] !== targetVarName) {
      return false;
    }
  }
  return true;
}

function isSecondCharSlashCheck(node: AstNode, targetVarName?: string): boolean {
  if (node.type !== "BinaryExpression") {
    return false;
  }
  const op = node["operator"];
  if (op !== "!==" && op !== "===" && op !== "!=" && op !== "==") {
    return false;
  }

  const checkSide = (exprSide: unknown, litSide: unknown): boolean => {
    const lit = getStringLiteralValue(litSide);
    if (lit !== "/" && lit !== "\\") {
      return false;
    }
    const expr = unwrapExpression(exprSide);
    if (expr === undefined) {
      return false;
    }
    // `x[1]`
    if (expr.type === "MemberExpression" && expr["computed"] === true) {
      if (getNumericLiteralValue(expr["property"]) === 1) {
        if (targetVarName === undefined) {
          return true;
        }
        const chain = getMemberChain(expr["object"]);
        return chain !== undefined && chain[chain.length - 1] === targetVarName;
      }
    }
    // `x.charAt(1)` or `x.at(1)`
    if (expr.type === "CallExpression") {
      const callee = unwrapExpression(expr["callee"]);
      if (callee !== undefined && callee.type === "MemberExpression") {
        const prop = getPropertyName(callee["property"]);
        const args = expr["arguments"];
        if (
          (prop === "charAt" || prop === "at") &&
          Array.isArray(args) &&
          args.length >= 1 &&
          getNumericLiteralValue(args[0]) === 1
        ) {
          if (targetVarName === undefined) {
            return true;
          }
          const chain = getMemberChain(callee["object"]);
          return chain !== undefined && chain[chain.length - 1] === targetVarName;
        }
      }
    }
    return false;
  };

  return checkSide(node["left"], node["right"]) || checkSide(node["right"], node["left"]);
}

function testCallsValidatorOrSafeCheck(expr: unknown): boolean {
  let hasStartsWithSlash = false;
  let hasProtocolRelativeReject = false;
  let hasValidator = false;

  walkAst(expr, {
    enter(node) {
      if (hasValidator) {
        return false;
      }
      if (node.type === "CallExpression" && isSanitizerCall(node)) {
        hasValidator = true;
        return false;
      }
      if (isStartsWithCall(node, "/")) {
        hasStartsWithSlash = true;
      }
      if (isStartsWithCall(node, "//") || isStartsWithCall(node, "/\\")) {
        hasProtocolRelativeReject = true;
      }
      if (isSecondCharSlashCheck(node)) {
        hasProtocolRelativeReject = true;
      }
      const pattern = getRegexPattern(node);
      if (pattern !== undefined && regexRejectsProtocolRelative(pattern)) {
        hasValidator = true;
        return false;
      }
    },
  });

  return hasValidator || (hasStartsWithSlash && hasProtocolRelativeReject);
}

function scopeHasUrlOriginCheck(scopeRoot: AstNode, targetVarName?: string): boolean {
  const urlVars = new Set<string>();
  let hasInlineOriginCheck = false;

  walkAst(scopeRoot, {
    enter(node) {
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }

      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          init.type === "NewExpression" &&
          getCalleeName(init) === "URL"
        ) {
          const args = init["arguments"];
          if (targetVarName === undefined || argsMentionVar(args, targetVarName)) {
            urlVars.add(id["name"]);
          }
        }
        return;
      }

      if (node.type === "MemberExpression") {
        const prop = getPropertyName(node["property"]);
        if (prop === undefined || !URL_ORIGIN_PROPS.has(prop)) {
          return;
        }
        const obj = unwrapExpression(node["object"]);
        if (
          obj !== undefined &&
          obj.type === "NewExpression" &&
          getCalleeName(obj) === "URL"
        ) {
          const args = obj["arguments"];
          if (targetVarName === undefined || argsMentionVar(args, targetVarName)) {
            hasInlineOriginCheck = true;
          }
        }
      }
    },
  });

  if (hasInlineOriginCheck) {
    return true;
  }
  if (urlVars.size === 0) {
    return false;
  }

  let hasVarOriginCheck = false;
  walkAst(scopeRoot, {
    enter(node) {
      if (hasVarOriginCheck) {
        return false;
      }
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }
      if (node.type === "MemberExpression") {
        const prop = getPropertyName(node["property"]);
        const obj = unwrapExpression(node["object"]);
        if (
          prop !== undefined &&
          URL_ORIGIN_PROPS.has(prop) &&
          obj !== undefined &&
          obj.type === "Identifier" &&
          typeof obj["name"] === "string" &&
          urlVars.has(obj["name"])
        ) {
          hasVarOriginCheck = true;
          return false;
        }
      }
    },
  });

  return hasVarOriginCheck;
}

function argsMentionVar(args: unknown, varName: string): boolean {
  if (!Array.isArray(args) || args.length === 0) {
    return false;
  }
  let found = false;
  walkAst(args[0], {
    enter(node) {
      if (found) {
        return false;
      }
      if (node.type === "Identifier" && node["name"] === varName) {
        found = true;
        return false;
      }
    },
  });
  return found;
}

function scopeSafelyValidatesRedirectVar(scopeRoot: AstNode, varName: string): boolean {
  if (scopeHasUrlOriginCheck(scopeRoot, varName)) {
    return true;
  }

  let hasStartsWithSlash = false;
  let hasProtocolRelativeReject = false;
  let hasSafeRegexOrValidator = false;

  walkAst(scopeRoot, {
    enter(node) {
      if (hasSafeRegexOrValidator) {
        return false;
      }
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }

      if (isStartsWithCall(node, "/", varName)) {
        hasStartsWithSlash = true;
      }
      if (isStartsWithCall(node, "//", varName) || isStartsWithCall(node, "/\\", varName)) {
        hasProtocolRelativeReject = true;
      }
      if (isSecondCharSlashCheck(node, varName)) {
        hasProtocolRelativeReject = true;
      }

      // Validator predicate call passing `varName`: `if (isSafeRedirect(next))`
      if (node.type === "CallExpression" && isSanitizerCall(node)) {
        const args = node["arguments"];
        if (argsMentionVar(args, varName)) {
          hasSafeRegexOrValidator = true;
          return false;
        }
      }

      // Allowlist membership: `ALLOWED_PATHS.includes(next)` / `ALLOWED.has(next)`
      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node["callee"]);
        if (callee !== undefined && callee.type === "MemberExpression") {
          const prop = getPropertyName(callee["property"]);
          if (prop === "includes" || prop === "has") {
            const args = node["arguments"];
            if (argsMentionVar(args, varName)) {
              const objChain = getMemberChain(callee["object"]);
              if (objChain !== undefined && objChain[objChain.length - 1] !== varName) {
                hasSafeRegexOrValidator = true;
                return false;
              }
            }
          }
          // Regex `.test(varName)` or `varName.match(regex)`
          if (prop === "test") {
            const regexObj = unwrapExpression(callee["object"]);
            const pattern = regexObj !== undefined ? getRegexPattern(regexObj) : undefined;
            if (
              pattern !== undefined &&
              regexRejectsProtocolRelative(pattern) &&
              argsMentionVar(node["arguments"], varName)
            ) {
              if (/^\^\\?\/(?:\(\?!|\[[^\\])/.test(pattern)) {
                hasSafeRegexOrValidator = true;
                return false;
              }
              hasProtocolRelativeReject = true;
            }
          }
          if (prop === "match") {
            const objChain = getMemberChain(callee["object"]);
            const args = node["arguments"];
            if (
              objChain !== undefined &&
              objChain[objChain.length - 1] === varName &&
              Array.isArray(args) &&
              args.length >= 1
            ) {
              const arg0 = unwrapExpression(args[0]);
              const pattern = arg0 !== undefined ? getRegexPattern(arg0) : undefined;
              if (pattern !== undefined && regexRejectsProtocolRelative(pattern)) {
                hasSafeRegexOrValidator = true;
                return false;
              }
            }
          }
        }
      }

      // `switch (next) { ... }` allowlist
      if (node.type === "SwitchStatement") {
        const disc = unwrapExpression(node["discriminant"]);
        if (disc !== undefined && disc.type === "Identifier" && disc["name"] === varName) {
          hasSafeRegexOrValidator = true;
          return false;
        }
      }
    },
  });

  return hasSafeRegexOrValidator || (hasStartsWithSlash && hasProtocolRelativeReject);
}

function scopeRejectsProtocolRelative(scopeRoot: AstNode, targetVarName?: string): boolean {
  if (scopeHasUrlOriginCheck(scopeRoot, targetVarName)) {
    return true;
  }

  let rejected = false;
  walkAst(scopeRoot, {
    enter(node) {
      if (rejected) {
        return false;
      }
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }
      if (
        isStartsWithCall(node, "//", targetVarName) ||
        isStartsWithCall(node, "/\\", targetVarName)
      ) {
        rejected = true;
        return false;
      }
      if (isSecondCharSlashCheck(node, targetVarName)) {
        rejected = true;
        return false;
      }
      // `x.includes("//")` or `x.indexOf("//")`
      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node["callee"]);
        if (callee !== undefined && callee.type === "MemberExpression") {
          const prop = getPropertyName(callee["property"]);
          const args = node["arguments"];
          if (
            (prop === "includes" || prop === "indexOf") &&
            Array.isArray(args) &&
            args.length >= 1
          ) {
            const argStr = getStringLiteralValue(args[0]);
            if (argStr === "//" || argStr === "/\\") {
              if (targetVarName === undefined) {
                rejected = true;
                return false;
              }
              const chain = getMemberChain(callee["object"]);
              if (chain !== undefined && chain[chain.length - 1] === targetVarName) {
                rejected = true;
                return false;
              }
            }
          }
        }
      }
      const pattern = getRegexPattern(node);
      if (pattern !== undefined && regexRejectsProtocolRelative(pattern)) {
        rejected = true;
        return false;
      }
    },
  });

  return rejected;
}

interface RedirectSinkInfo {
  readonly sinkLabel: string;
  readonly targetArg: AstNode;
}

function extractRedirectSink(node: AstNode): RedirectSinkInfo | undefined {
  // Assignment sinks: `window.location.href = target`, `location.href = target`, `window.location = target`
  if (node.type === "AssignmentExpression" && node["operator"] === "=") {
    const leftChain = getMemberChain(node["left"]);
    if (leftChain !== undefined && LOCATION_ASSIGN_TARGETS.has(leftChain.join("."))) {
      const right = unwrapExpression(node["right"]);
      if (right !== undefined) {
        return { sinkLabel: leftChain.join("."), targetArg: right };
      }
    }
    return undefined;
  }

  if (node.type !== "CallExpression") {
    return undefined;
  }

  const args = node["arguments"];
  if (!Array.isArray(args) || args.length === 0) {
    return undefined;
  }

  const callee = unwrapExpression(node["callee"]);
  if (callee === undefined) {
    return undefined;
  }

  const chain = getMemberChain(callee);
  if (chain !== undefined && chain.length > 0) {
    const joined = chain.join(".");
    const last = chain[chain.length - 1];

    // `redirect(target)` / `permanentRedirect(target)`
    if (chain.length === 1 && DIRECT_REDIRECT_CALLEES.has(joined)) {
      const arg0 = unwrapExpression(args[0]);
      if (arg0 !== undefined) {
        return { sinkLabel: `${joined}()`, targetArg: arg0 };
      }
      return undefined;
    }

    // `window.location.assign(target)` / `window.location.replace(target)` / `location.assign(...)`
    if (LOCATION_METHOD_CALLEES.has(joined)) {
      const arg0 = unwrapExpression(args[0]);
      if (arg0 !== undefined) {
        return { sinkLabel: `${joined}()`, targetArg: arg0 };
      }
      return undefined;
    }

    // `router.push(target)` / `router.replace(target)` / `this.router.push(target)`
    if (
      chain.length >= 2 &&
      (last === "push" || last === "replace") &&
      chain[chain.length - 2] === "router"
    ) {
      const arg0 = unwrapExpression(args[0]);
      if (arg0 !== undefined) {
        return { sinkLabel: `${joined}()`, targetArg: arg0 };
      }
      return undefined;
    }

    // `res.redirect(target)` / `res.redirect(302, target)` / `reply.redirect(...)` / `c.redirect(...)`
    if (
      chain.length >= 2 &&
      last === "redirect" &&
      chain[chain.length - 2] !== undefined &&
      SERVER_REDIRECT_RECEIVERS.has(chain[chain.length - 2]!)
    ) {
      const arg0 = unwrapExpression(args[0]);
      const arg1 = args.length >= 2 ? unwrapExpression(args[1]) : undefined;
      if (arg1 !== undefined && getNumericLiteralValue(arg0) !== undefined) {
        return { sinkLabel: `${joined}()`, targetArg: arg1 };
      }
      if (arg0 !== undefined) {
        return { sinkLabel: `${joined}()`, targetArg: arg0 };
      }
      return undefined;
    }
  }

  // `useRouter().push(target)` / `useRouter().replace(target)`
  if (callee.type === "MemberExpression") {
    const prop = getPropertyName(callee["property"]);
    const obj = unwrapExpression(callee["object"]);
    if (
      (prop === "push" || prop === "replace") &&
      obj !== undefined &&
      obj.type === "CallExpression" &&
      getCalleeName(obj) === "useRouter"
    ) {
      const arg0 = unwrapExpression(args[0]);
      if (arg0 !== undefined) {
        return { sinkLabel: `useRouter().${prop}()`, targetArg: arg0 };
      }
    }
  }

  return undefined;
}

function subtreeContainsRedirectSink(root: unknown): boolean {
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (extractRedirectSink(node) !== undefined) {
        found = true;
        return false;
      }
    },
  });
  return found;
}

function isPureLeadingSlashNormalizer(
  ancestors: readonly AstNode[],
  targetVarName: string,
): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i];
    if (ancestor === undefined) {
      continue;
    }
    if (isFunctionNode(ancestor)) {
      break;
    }
    if (ancestor.type === "ConditionalExpression") {
      const consequent = unwrapExpression(ancestor["consequent"]);
      const alternate = unwrapExpression(ancestor["alternate"]);
      if (
        consequent !== undefined &&
        consequent.type === "Identifier" &&
        consequent["name"] === targetVarName &&
        alternate !== undefined
      ) {
        // `x.startsWith("/") ? x : "/" + x` or `` x.startsWith("/") ? x : `/${x}` ``
        if (alternate.type === "BinaryExpression" && alternate["operator"] === "+") {
          if (
            getStringLiteralValue(alternate["left"]) === "/" &&
            unwrapExpression(alternate["right"])?.type === "Identifier" &&
            unwrapExpression(alternate["right"])?.["name"] === targetVarName
          ) {
            return true;
          }
        }
        if (alternate.type === "TemplateLiteral") {
          const quasis = alternate["quasis"];
          const exprs = alternate["expressions"];
          if (
            Array.isArray(quasis) &&
            quasis.length === 2 &&
            Array.isArray(exprs) &&
            exprs.length === 1 &&
            isAstNode(quasis[0]) &&
            typeof quasis[0]["value"] === "object" &&
            quasis[0]["value"] !== null &&
            (quasis[0]["value"] as Record<string, unknown>)["raw"] === "/" &&
            unwrapExpression(exprs[0])?.type === "Identifier" &&
            unwrapExpression(exprs[0])?.["name"] === targetVarName
          ) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function findEnclosingScopeRoot(ancestors: readonly AstNode[], program: AstNode): AstNode {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const node = ancestors[i];
    if (node !== undefined && isFunctionNode(node)) {
      return node;
    }
  }
  return program;
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  if (!isAstNode(parsed.program)) {
    return violations;
  }
  const programNode: AstNode = parsed.program;

  const scopeCache = new Map<
    AstNode,
    {
      readonly urlSearchParamsVars: ReadonlySet<string>;
      readonly untrustedVars: ReadonlySet<string>;
      readonly hasRedirectSink: boolean;
    }
  >();

  const getScopeInfo = (scopeRoot: AstNode) => {
    const existing = scopeCache.get(scopeRoot);
    if (existing !== undefined) {
      return existing;
    }
    const urlSearchParamsVars = collectUrlSearchParamsVars(scopeRoot);
    const untrustedVars = collectUntrustedLocalVars(scopeRoot, urlSearchParamsVars);
    const hasRedirectSink = subtreeContainsRedirectSink(scopeRoot);
    const info = { urlSearchParamsVars, untrustedVars, hasRedirectSink };
    scopeCache.set(scopeRoot, info);
    return info;
  };

  const reportedLines = new Set<number>();

  const report = (node: AstNode, message: string, fix: string): void => {
    const offset = typeof node.start === "number" ? node.start : 0;
    const line = lineNumberFromOffset(parsed.lineStarts, offset);
    if (reportedLines.has(line)) {
      return;
    }
    reportedLines.add(line);
    violations.push({
      code: RULE_CODE,
      severity,
      file: relPath,
      line,
      message,
      fix,
      docsUrl: DOCS_URL,
    });
  };

  // Pass 1: Check B (naive `x.startsWith("/")` protocol-relative bypass) so same-line
  // guards get the specific bypass diagnostic instead of being shadowed.
  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (!isStartsWithCall(node, "/")) {
        return;
      }
      const callee = unwrapExpression(node["callee"]);
      if (callee === undefined || callee.type !== "MemberExpression") {
        return;
      }
      const receiverChain = getMemberChain(callee["object"]);
      const varName =
        receiverChain !== undefined && receiverChain.length > 0
          ? receiverChain[receiverChain.length - 1]
          : undefined;

      const scopeRoot = findEnclosingScopeRoot(ancestors, programNode);
      const scopeInfo = getScopeInfo(scopeRoot);

      // Determine if this `startsWith("/")` is in redirect context.
      let inRedirectIfBody = false;
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const ancestor = ancestors[i];
        if (ancestor === undefined || ancestor === scopeRoot) {
          break;
        }
        if (ancestor.type === "IfStatement") {
          if (
            subtreeContainsRedirectSink(ancestor["consequent"]) ||
            subtreeContainsRedirectSink(ancestor["alternate"])
          ) {
            inRedirectIfBody = true;
            break;
          }
        }
      }

      const isStrongRedirectVar =
        varName !== undefined &&
        /(?:redirect|return(?:_?to|_?url|_?path)?|callback(?:_?url|_?path)?)/i.test(varName);
      const enclosingFnHasRedirectName = ancestors.some((anc) => {
        if (anc.type === "FunctionDeclaration" || anc.type === "FunctionExpression") {
          const id = anc["id"];
          return (
            isAstNode(id) &&
            id.type === "Identifier" &&
            typeof id["name"] === "string" &&
            /(?:redirect|returnUrl|returnTo|callbackUrl)/i.test(id["name"])
          );
        }
        if (anc.type === "VariableDeclarator") {
          const id = anc["id"];
          return (
            isAstNode(id) &&
            id.type === "Identifier" &&
            typeof id["name"] === "string" &&
            /(?:redirect|returnUrl|returnTo|callbackUrl)/i.test(id["name"])
          );
        }
        if (anc.type === "MethodDefinition" || anc.type === "Property") {
          const key = getPropertyName(anc["key"]);
          return (
            key !== undefined &&
            /(?:redirect|returnUrl|returnTo|callbackUrl)/i.test(key)
          );
        }
        return false;
      });

      const nameMatchesRedirect =
        varName !== undefined && isRedirectVariableName(varName);
      if (
        !inRedirectIfBody &&
        !isStrongRedirectVar &&
        !(nameMatchesRedirect && (scopeInfo.hasRedirectSink || enclosingFnHasRedirectName))
      ) {
        return;
      }

      // Exclude non-redirect slash normalizers like `path.startsWith("/") ? path : `/${path}``.
      if (
        !scopeInfo.hasRedirectSink &&
        varName !== undefined &&
        isPureLeadingSlashNormalizer(ancestors, varName)
      ) {
        return;
      }

      if (scopeRejectsProtocolRelative(scopeRoot, varName)) {
        return;
      }

      const targetLabel = varName !== undefined ? `\`${varName}\`` : "redirect target";
      report(
        node,
        `Naive \`startsWith("/")\` redirect check on ${targetLabel} allows protocol-relative open redirects like \`"//evil.com"\` (CWE-601).`,
        'Reject protocol-relative URLs alongside `startsWith("/")` (e.g. `target.startsWith("/") && !target.startsWith("//") && !target.startsWith("/\\\\")`) or validate `new URL(target, baseOrigin).origin === baseOrigin`.',
      );
    },
  });

  // Pass 2: Check A (0/1-hop untrusted redirect targets passed to redirect sinks).
  walkAst(parsed.program, {
    enter(node, ancestors) {
      const sink = extractRedirectSink(node);
      if (sink === undefined) {
        return;
      }

      const scopeRoot = findEnclosingScopeRoot(ancestors, programNode);
      const scopeInfo = getScopeInfo(scopeRoot);

      const match = matchUntrustedTarget(
        sink.targetArg,
        scopeInfo.untrustedVars,
        scopeInfo.urlSearchParamsVars,
      );
      if (match === undefined) {
        return;
      }

      if (
        match.varName !== undefined &&
        scopeSafelyValidatesRedirectVar(scopeRoot, match.varName)
      ) {
        return;
      }

      report(
        node,
        `Potential open redirect (CWE-601): unvalidated ${match.label} passed directly to \`${sink.sinkLabel}\`.`,
        `Validate ${match.label} before calling \`${sink.sinkLabel}\` (e.g. require \`startsWith("/") && !startsWith("//")\` or verify \`new URL(target, baseOrigin).origin === baseOrigin\`).`,
      );
    },
  });

  return violations;
}

export const secOpenRedirectRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Prevent open redirects (CWE-601) and protocol-relative bypasses",
  description:
    'Flags unvalidated query/search-param values passed directly to client or server redirect sinks (`router.push`, `window.location`, `redirect`, `res.redirect`, `reply.redirect`, `c.redirect`), and flags naive `startsWith("/")` redirect checks that do not reject `"//"` protocol-relative URLs.',
  remediation: SEC_004_REMEDIATION,
  configKeys: ["tiers.static", "rules.SEC-004", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      "export function onLogin(searchParams: URLSearchParams, router: { push(url: string): void }) {",
      '  const next = searchParams.get("next") ?? "/";',
      "  router.push(next);",
      "}",
      "export function naiveGuard(next: string): string {",
      '  return next.startsWith("/") ? next : "/";',
      "}",
    ].join("\n"),
    good: [
      "export function onLogin(searchParams: URLSearchParams, router: { push(url: string): void }) {",
      '  const raw = searchParams.get("next") ?? "/";',
      '  const safeNext = raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";',
      "  router.push(safeNext);",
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
