import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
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

const RULE_CODE = "SEC-005";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const EXPRESS_COOKIE_RECEIVERS = new Set(["res", "response"]);
const FASTIFY_COOKIE_RECEIVERS = new Set(["reply"]);

const CSRF_COOKIE_PATTERN = /(?:csrf|xsrf)/i;
const AUTH_COOKIE_PRIMARY_PATTERN =
  /(?:session|token|jwt|refresh|step[_-]?up|mfa|totp|oauth|login|access)/i;
const AUTH_COOKIE_BOUNDED_WORD_PATTERN =
  /(?:^|[^a-z0-9])(?:sid|auth)(?:$|[^a-z0-9])|(?:^|[a-z])(?:Sid|Auth)(?:$|[A-Z0-9_.-])|(?:^|[^a-z0-9])auth[A-Z_.-]/;

export const SEC_005_REMEDIATION =
  'Set explicit server cookie security flags: pair `sameSite: "none"` with `secure: true`, satisfy RFC 6265bis prefixes (`__Host-` requires `secure: true`, `path: "/"`, and no `domain`; `__Secure-` requires `secure: true`), and set `httpOnly: true` plus an explicit `sameSite` on auth/session/step-up cookies.';

function isAuthSessionCookieName(name: string): boolean {
  if (CSRF_COOKIE_PATTERN.test(name)) {
    return false;
  }
  return (
    AUTH_COOKIE_PRIMARY_PATTERN.test(name) || AUTH_COOKIE_BOUNDED_WORD_PATTERN.test(name)
  );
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

interface CookieFileContext {
  readonly varInits: ReadonlyMap<string, AstNode | null>;
  readonly cookieStoreVars: ReadonlySet<string>;
  readonly hasHonoCookieImport: boolean;
  readonly honoSetCookieNames: ReadonlySet<string>;
  readonly cookieSerializeNames: ReadonlySet<string>;
  readonly cookieNamespaceNames: ReadonlySet<string>;
}

function isCookiesCallExpr(rawNode: unknown): boolean {
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return false;
  }
  const inner = node.type === "AwaitExpression" ? unwrapExpression(node["argument"]) : node;
  if (inner === undefined) {
    return false;
  }
  if (inner.type === "CallExpression") {
    const callee = getCalleeName(inner);
    if (callee === "cookies") {
      return true;
    }
  }
  return false;
}

function collectCookieFileContext(parsed: ParsedFile): CookieFileContext {
  const varInits = new Map<string, AstNode | null>();
  const cookieStoreVars = new Set<string>();
  const honoSetCookieNames = new Set<string>();
  const cookieSerializeNames = new Set<string>();
  const cookieNamespaceNames = new Set<string>();
  let hasHonoCookieImport = false;

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    if (binding.source === "hono/cookie") {
      hasHonoCookieImport = true;
      if (binding.importedName === "setCookie") {
        honoSetCookieNames.add(binding.localName);
      }
    } else if (binding.source === "cookie") {
      if (binding.importedName === "serialize") {
        cookieSerializeNames.add(binding.localName);
      } else if (binding.importedName === "default" || binding.importedName === "*") {
        cookieNamespaceNames.add(binding.localName);
      }
    }
  }

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
        return;
      }
      const name = id["name"];
      const init = unwrapExpression(node["init"]);

      if (init !== undefined) {
        if (isCookiesCallExpr(init)) {
          cookieStoreVars.add(name);
        } else {
          const chain = getMemberChain(init);
          if (chain !== undefined && chain[chain.length - 1] === "cookies") {
            cookieStoreVars.add(name);
          }
        }
      }

      if (varInits.has(name)) {
        varInits.set(name, null);
        return;
      }
      varInits.set(name, init ?? null);
    },
  });

  return {
    varInits,
    cookieStoreVars,
    hasHonoCookieImport,
    honoSetCookieNames,
    cookieSerializeNames,
    cookieNamespaceNames,
  };
}

function resolveLocalString(
  rawNode: unknown,
  ctx: CookieFileContext,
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
    const init = ctx.varInits.get(expr["name"]);
    if (init !== undefined && init !== null) {
      return resolveLocalString(init, ctx, depth + 1);
    }
  }
  return undefined;
}

function resolveLocalObject(
  rawNode: unknown,
  ctx: CookieFileContext,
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
    const init = ctx.varInits.get(expr["name"]);
    if (init !== undefined && init !== null) {
      return resolveLocalObject(init, ctx, depth + 1);
    }
  }
  return undefined;
}

interface CookieCallMatch {
  readonly callLabel: string;
  readonly cookieName: string;
  readonly optionsObj: AstNode | undefined;
  readonly optionsExplicitlyOpaque: boolean;
}

function isCookieStoreReceiver(rawObj: unknown, ctx: CookieFileContext): boolean {
  const obj = unwrapExpression(rawObj);
  if (obj === undefined) {
    return false;
  }
  if (isCookiesCallExpr(obj)) {
    return true;
  }
  const chain = getMemberChain(obj);
  if (chain !== undefined && chain.length > 0) {
    const last = chain[chain.length - 1];
    if (last === "cookies") {
      return true;
    }
    if (
      chain.length === 1 &&
      last !== undefined &&
      (ctx.cookieStoreVars.has(last) || /cookie/i.test(last))
    ) {
      return true;
    }
  }
  // e.g. `NextResponse.next().cookies.set(...)`
  if (obj.type === "MemberExpression" && getPropertyName(obj["property"]) === "cookies") {
    return true;
  }
  return false;
}

function extractCookieCall(
  node: AstNode,
  ctx: CookieFileContext,
): CookieCallMatch | undefined {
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

  const parseStandardArgs = (
    callLabel: string,
    nameArg: unknown,
    optsArg: unknown,
  ): CookieCallMatch | undefined => {
    const cookieName = resolveLocalString(nameArg, ctx);
    if (cookieName === undefined) {
      return undefined;
    }
    if (optsArg === undefined) {
      return {
        callLabel,
        cookieName,
        optionsObj: undefined,
        optionsExplicitlyOpaque: false,
      };
    }
    const optsObj = resolveLocalObject(optsArg, ctx);
    return {
      callLabel,
      cookieName,
      optionsObj: optsObj,
      optionsExplicitlyOpaque: optsObj === undefined,
    };
  };

  // 1. Direct identifier calls: Hono `setCookie(c, name, val, opts)` and `cookie` `serialize(name, val, opts)`
  if (callee.type === "Identifier" && typeof callee["name"] === "string") {
    const fnName = callee["name"];

    if (ctx.cookieSerializeNames.has(fnName) && args.length >= 2) {
      return parseStandardArgs(`${fnName}()`, args[0], args[2]);
    }

    if (
      ctx.honoSetCookieNames.has(fnName) ||
      (fnName === "setCookie" && args.length >= 3)
    ) {
      // Hono signature: `setCookie(c, name, val, opts?)`
      const arg1Name = resolveLocalString(args[1], ctx);
      if (ctx.honoSetCookieNames.has(fnName) || arg1Name !== undefined) {
        return parseStandardArgs(`${fnName}()`, args[1], args[3]);
      }
    }
    return undefined;
  }

  // 2. Member calls
  if (callee.type !== "MemberExpression") {
    return undefined;
  }
  const methodName = getPropertyName(callee["property"]);
  if (methodName === undefined) {
    return undefined;
  }

  const obj = unwrapExpression(callee["object"]);
  const objChain = getMemberChain(obj);

  // Express: `res.cookie(name, val, opts)` / `response.cookie(name, val, opts)`
  if (
    methodName === "cookie" &&
    objChain !== undefined &&
    objChain.length >= 1 &&
    objChain[objChain.length - 1] !== undefined &&
    EXPRESS_COOKIE_RECEIVERS.has(objChain[objChain.length - 1]!) &&
    args.length >= 2
  ) {
    return parseStandardArgs(`${objChain.join(".")}.cookie()`, args[0], args[2]);
  }

  // Fastify: `reply.setCookie(name, val, opts)`
  if (
    methodName === "setCookie" &&
    objChain !== undefined &&
    objChain.length >= 1 &&
    objChain[objChain.length - 1] !== undefined &&
    FASTIFY_COOKIE_RECEIVERS.has(objChain[objChain.length - 1]!) &&
    args.length >= 2
  ) {
    return parseStandardArgs(`${objChain.join(".")}.setCookie()`, args[0], args[2]);
  }

  // `cookie.serialize(name, val, opts)`
  if (
    methodName === "serialize" &&
    objChain !== undefined &&
    objChain.length === 1 &&
    objChain[0] !== undefined &&
    ctx.cookieNamespaceNames.has(objChain[0]) &&
    args.length >= 2
  ) {
    return parseStandardArgs(`${objChain[0]}.serialize()`, args[0], args[2]);
  }

  // Next.js / SvelteKit / Web CookieStore: `cookies().set(...)`, `cookieStore.set(...)`, `response.cookies.set(...)`
  if (methodName === "set" && isCookieStoreReceiver(obj, ctx)) {
    const label = objChain !== undefined ? `${objChain.join(".")}.set()` : "cookies().set()";

    // Object form: `cookies().set({ name, value, httpOnly, secure, sameSite, path, domain })`
    if (args.length === 1) {
      const objForm = resolveLocalObject(args[0], ctx);
      if (objForm === undefined) {
        return undefined;
      }
      const nameProp = getObjectProperty(objForm, "name");
      if (nameProp === undefined) {
        return undefined;
      }
      const cookieName = resolveLocalString(nameProp["value"], ctx);
      if (cookieName === undefined) {
        return undefined;
      }
      return {
        callLabel: label,
        cookieName,
        optionsObj: objForm,
        optionsExplicitlyOpaque: false,
      };
    }

    // Positional form: `cookies().set(name, value, opts?)`
    if (args.length >= 2) {
      return parseStandardArgs(label, args[0], args[2]);
    }
  }

  return undefined;
}

function getOptionProperty(
  optionsObj: AstNode | undefined,
  name: string,
): AstNode | undefined {
  if (optionsObj === undefined) {
    return undefined;
  }
  return getObjectProperty(optionsObj, name);
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  const ctx = collectCookieFileContext(parsed);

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
      const match = extractCookieCall(node, ctx);
      if (match === undefined || match.optionsExplicitlyOpaque) {
        return;
      }

      const { callLabel, cookieName, optionsObj } = match;
      const hasSpread = optionsObj !== undefined && hasSpreadElement(optionsObj);

      const secureProp = getOptionProperty(optionsObj, "secure");
      const secureValNode =
        secureProp !== undefined ? unwrapExpression(secureProp["value"]) : undefined;
      const secureBool = getBooleanLiteralValue(secureValNode);
      const secureMissingOrNull =
        secureProp === undefined || isUndefinedOrNull(secureValNode);

      const sameSiteProp = getOptionProperty(optionsObj, "sameSite");
      const sameSiteValNode =
        sameSiteProp !== undefined ? unwrapExpression(sameSiteProp["value"]) : undefined;
      const sameSiteStr = resolveLocalString(sameSiteValNode, ctx)?.toLowerCase();
      const sameSiteBool = getBooleanLiteralValue(sameSiteValNode);
      const sameSiteMissingOrNull =
        sameSiteProp === undefined || isUndefinedOrNull(sameSiteValNode);

      const httpOnlyProp = getOptionProperty(optionsObj, "httpOnly");
      const httpOnlyValNode =
        httpOnlyProp !== undefined ? unwrapExpression(httpOnlyProp["value"]) : undefined;
      const httpOnlyBool = getBooleanLiteralValue(httpOnlyValNode);
      const httpOnlyMissingOrNull =
        httpOnlyProp === undefined || isUndefinedOrNull(httpOnlyValNode);

      const pathProp = getOptionProperty(optionsObj, "path");
      const pathValNode =
        pathProp !== undefined ? unwrapExpression(pathProp["value"]) : undefined;
      const pathStr = resolveLocalString(pathValNode, ctx);
      const pathMissingOrNull =
        pathProp === undefined || isUndefinedOrNull(pathValNode);

      const domainProp = getOptionProperty(optionsObj, "domain");
      const domainValNode =
        domainProp !== undefined ? unwrapExpression(domainProp["value"]) : undefined;
      const domainStr = resolveLocalString(domainValNode, ctx);
      const hasDomain =
        domainProp !== undefined &&
        !isUndefinedOrNull(domainValNode) &&
        domainStr !== "";

      const issues: string[] = [];
      const fixes: string[] = [];

      // Rule 1: `sameSite: "none"` requires `secure` (not false / missing).
      if (sameSiteStr === "none") {
        if (secureBool === false) {
          issues.push('sets `sameSite: "none"` with `secure: false`');
          fixes.push('set `secure: true` when using `sameSite: "none"`');
        } else if (secureMissingOrNull && !hasSpread) {
          issues.push('sets `sameSite: "none"` without `secure`');
          fixes.push('add `secure: true` when using `sameSite: "none"`');
        }
      }

      // Rule 2: RFC 6265bis prefixes (`__Host-` and `__Secure-`).
      if (cookieName.startsWith("__Host-")) {
        if (secureBool === false) {
          issues.push("uses `__Host-` prefix with `secure: false`");
          fixes.push("set `secure: true` for `__Host-` cookies");
        } else if (secureMissingOrNull && !hasSpread) {
          issues.push("uses `__Host-` prefix without `secure`");
          fixes.push("add `secure: true` for `__Host-` cookies");
        }

        if (pathStr !== undefined && pathStr !== "/") {
          issues.push(`uses \`__Host-\` prefix with \`path: ${JSON.stringify(pathStr)}\` instead of \`"/"\``);
          fixes.push('set `path: "/"` for `__Host-` cookies');
        } else if (pathMissingOrNull && !hasSpread) {
          issues.push('uses `__Host-` prefix without `path: "/"`');
          fixes.push('add `path: "/"` for `__Host-` cookies');
        }

        if (hasDomain) {
          issues.push("uses `__Host-` prefix with a `domain` attribute");
          fixes.push("remove `domain` from `__Host-` cookies");
        }
      } else if (cookieName.startsWith("__Secure-")) {
        if (secureBool === false) {
          issues.push("uses `__Secure-` prefix with `secure: false`");
          fixes.push("set `secure: true` for `__Secure-` cookies");
        } else if (secureMissingOrNull && !hasSpread) {
          issues.push("uses `__Secure-` prefix without `secure`");
          fixes.push("add `secure: true` for `__Secure-` cookies");
        }
      }

      // Rule 3: Auth/session/step-up cookies (excluding CSRF double-submit cookies).
      if (isAuthSessionCookieName(cookieName)) {
        if (httpOnlyBool === false) {
          issues.push("sets `httpOnly: false` on an auth/session cookie");
          fixes.push("set `httpOnly: true`");
        } else if (httpOnlyMissingOrNull && !hasSpread) {
          issues.push("is missing `httpOnly: true` on an auth/session cookie");
          fixes.push("add `httpOnly: true`");
        }

        if (sameSiteBool === false) {
          issues.push("disables `sameSite` (`sameSite: false`) on an auth/session cookie");
          fixes.push('set `sameSite: "lax"` or `"strict"`');
        } else if (sameSiteMissingOrNull && !hasSpread) {
          issues.push("is missing `sameSite` on an auth/session cookie");
          fixes.push('add `sameSite: "lax"` or `"strict"`');
        }
      }

      if (issues.length > 0) {
        const uniqueFixes = [...new Set(fixes)];
        report(
          node,
          `\`${callLabel}\` for cookie ${JSON.stringify(cookieName)} ${issues.join("; ")}.`,
          `Update cookie options: ${uniqueFixes.join("; ")}.`,
        );
      }
    },
  });

  return violations;
}

export const secServerCookieFlagsRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Enforce secure server-side cookie flags and RFC 6265bis prefixes",
  description:
    'Flags insecure server cookie options across Express, Fastify, Next.js, Hono, and `cookie.serialize`: `sameSite: "none"` without `secure`, RFC 6265bis `__Host-` / `__Secure-` prefix violations, and auth/session/step-up cookies missing `httpOnly` or `sameSite` (exempting CSRF double-submit cookies).',
  remediation: SEC_005_REMEDIATION,
  configKeys: ["tiers.static", "rules.SEC-005", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'res.cookie("session_id", token, { httpOnly: false });',
      'res.cookie("prefs", "1", { sameSite: "none", secure: false });',
      'res.cookie("__Host-sid", token, { secure: true, domain: "example.com", path: "/app" });',
    ].join("\n"),
    good: [
      'res.cookie("session_id", token, { httpOnly: true, secure: true, sameSite: "lax" });',
      'res.cookie("__Host-sid", token, { httpOnly: true, secure: true, sameSite: "strict", path: "/" });',
      'res.cookie("csrf_token", csrf, { httpOnly: false, secure: true, sameSite: "lax" });',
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
