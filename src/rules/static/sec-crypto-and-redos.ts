import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getPropertyName,
  getStringLiteralValue,
  hasRuntimeImport,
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
  type Violation,
} from "../../core/types.ts";

const SEC_011_CODE = "SEC-011";
const SEC_011_DOCS_URL = formatRuleDocsUrl(SEC_011_CODE);

export const SEC_011_REMEDIATION =
  "Use authenticated encryption (AEAD) with `createCipheriv`/`createDecipheriv` (e.g., `aes-256-gcm` or `chacha20-poly1305`), and replace dynamic `new RegExp(input)` with a static regex literal or escape dynamic segments with `RegExp.escape(...)`.";

const CRYPTO_PACKAGES = ["node:crypto", "crypto"] as const;
const AEAD_GCM_PATTERN = /(?:^|-)gcm(?:-siv)?$/;
const AEAD_CCM_PATTERN = /(?:^|-)ccm$/;
const AEAD_OCB_PATTERN = /(?:^|-)ocb$/;

interface CryptoImportBindings {
  readonly namespaces: ReadonlySet<string>;
  readonly deprecatedCipherFns: ReadonlySet<string>;
  readonly cipherIvFns: ReadonlySet<string>;
}

interface ValueScope {
  readonly constStrings: Map<string, string | null>;
  readonly safeRegexPatterns: Map<string, boolean>;
}

function createValueScope(): ValueScope {
  return {
    constStrings: new Map(),
    safeRegexPatterns: new Map(),
  };
}

function isScopeNode(node: AstNode): boolean {
  return (
    node.type === "Program" ||
    node.type === "BlockStatement" ||
    isFunctionNode(node) ||
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "CatchClause"
  );
}

export function isAeadCipherAlgorithm(algorithm: string): boolean {
  const alg = algorithm.trim().toLowerCase();
  if (alg.length === 0) {
    return false;
  }
  return (
    alg === "chacha20-poly1305" ||
    alg.includes("poly1305") ||
    AEAD_GCM_PATTERN.test(alg) ||
    AEAD_CCM_PATTERN.test(alg) ||
    AEAD_OCB_PATTERN.test(alg)
  );
}

function collectCryptoBindings(parsed: ParsedFile): CryptoImportBindings {
  const namespaces = new Set<string>();
  const deprecatedCipherFns = new Set<string>();
  const cipherIvFns = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    const isCrypto = CRYPTO_PACKAGES.some(
      (pkg) => binding.source === pkg || binding.source.startsWith(`${pkg}/`),
    );
    if (!isCrypto) {
      continue;
    }
    if (binding.importedName === "default" || binding.importedName === "*") {
      namespaces.add(binding.localName);
    } else if (
      binding.importedName === "createCipher" ||
      binding.importedName === "createDecipher"
    ) {
      deprecatedCipherFns.add(binding.localName);
    } else if (
      binding.importedName === "createCipheriv" ||
      binding.importedName === "createDecipheriv"
    ) {
      cipherIvFns.add(binding.localName);
    }
  }

  return { namespaces, deprecatedCipherFns, cipherIvFns };
}

function isRegExpEscapeCall(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined || expr.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(expr["callee"]);
  if (chain === undefined) {
    return false;
  }
  if (chain.length === 2 && chain[0] === "RegExp" && chain[1] === "escape") {
    return true;
  }
  if (
    chain.length === 3 &&
    (chain[0] === "globalThis" || chain[0] === "window") &&
    chain[1] === "RegExp" &&
    chain[2] === "escape"
  ) {
    return true;
  }
  return false;
}

function isManualRegexEscapeReplaceCall(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined || expr.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(expr["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return false;
  }
  const prop = getPropertyName(callee["property"]);
  if (prop !== "replace" && prop !== "replaceAll") {
    return false;
  }
  const args = expr["arguments"];
  if (!Array.isArray(args) || args.length < 2) {
    return false;
  }
  const patternArg = unwrapExpression(args[0]);
  const replacement = getStringLiteralValue(args[1]);
  if (
    patternArg === undefined ||
    patternArg.type !== "Literal" ||
    patternArg["regex"] === undefined ||
    patternArg["regex"] === null ||
    replacement === undefined
  ) {
    return false;
  }
  const regexInfo = patternArg["regex"] as Record<string, unknown>;
  const pattern = typeof regexInfo["pattern"] === "string" ? regexInfo["pattern"] : "";
  const flags = typeof regexInfo["flags"] === "string" ? regexInfo["flags"] : "";
  if (!flags.includes("g")) {
    return false;
  }
  if (replacement !== "\\$&" && replacement !== "\\\\$&") {
    return false;
  }
  // Verify the character class covers regex metacharacters like .*+?^${}()|[\]
  return (
    pattern.includes("[") &&
    pattern.includes("*") &&
    pattern.includes("+") &&
    pattern.includes("?") &&
    pattern.includes("(") &&
    pattern.includes(")")
  );
}

function isRegExpEscapeDerivedExpr(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return false;
  }
  if (isRegExpEscapeCall(expr) || isManualRegexEscapeReplaceCall(expr)) {
    return true;
  }
  if (expr.type === "TemplateLiteral") {
    const expressions = expr["expressions"];
    return (
      Array.isArray(expressions) &&
      expressions.length > 0 &&
      expressions.every(
        (sub) =>
          getStringLiteralValue(sub) !== undefined ||
          isRegExpEscapeDerivedExpr(sub),
      )
    );
  }
  if (expr.type === "BinaryExpression" && expr["operator"] === "+") {
    const leftLiteral = getStringLiteralValue(expr["left"]) !== undefined;
    const rightLiteral = getStringLiteralValue(expr["right"]) !== undefined;
    const leftDerived = isRegExpEscapeDerivedExpr(expr["left"]);
    const rightDerived = isRegExpEscapeDerivedExpr(expr["right"]);
    return (
      (leftLiteral || leftDerived) &&
      (rightLiteral || rightDerived) &&
      (leftDerived || rightDerived)
    );
  }
  return false;
}

function functionBodyCallsRegExpEscape(fnNode: AstNode): boolean {
  const body = fnNode["body"];
  if (!isAstNode(body)) {
    return false;
  }
  if (body.type !== "BlockStatement") {
    return isRegExpEscapeDerivedExpr(body);
  }
  let hasReturn = false;
  let allReturnsUseEscape = true;

  walkAst(body, {
    enter(node) {
      if (node !== body && isFunctionNode(node)) {
        return false;
      }
      if (node.type === "ReturnStatement") {
        hasReturn = true;
        if (!isRegExpEscapeDerivedExpr(node["argument"])) {
          allReturnsUseEscape = false;
        }
      }
    },
  });

  return hasReturn && allReturnsUseEscape;
}

function collectRegExpEscapeHelpers(parsed: ParsedFile): ReadonlySet<string> {
  const helpers = new Set<string>();

  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "FunctionDeclaration") {
        const id = node["id"];
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          functionBodyCallsRegExpEscape(node)
        ) {
          helpers.add(id["name"]);
        }
      } else if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          isFunctionNode(init) &&
          functionBodyCallsRegExpEscape(init)
        ) {
          helpers.add(id["name"]);
        }
      }
    },
  });

  return helpers;
}

function lookupConstString(
  scopes: readonly ValueScope[],
  name: string,
): string | undefined {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const scope = scopes[i];
    if (scope !== undefined && scope.constStrings.has(name)) {
      const value = scope.constStrings.get(name);
      return value !== null && value !== undefined ? value : undefined;
    }
  }
  return undefined;
}

function lookupSafeRegexPattern(
  scopes: readonly ValueScope[],
  name: string,
): boolean {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const scope = scopes[i];
    if (scope !== undefined && scope.safeRegexPatterns.has(name)) {
      return scope.safeRegexPatterns.get(name) === true;
    }
  }
  return false;
}

function resolveStaticString(
  node: unknown,
  scopes: readonly ValueScope[],
): string | undefined {
  const direct = getStringLiteralValue(node);
  if (direct !== undefined) {
    return direct;
  }
  const expr = unwrapExpression(node);
  if (
    expr !== undefined &&
    expr.type === "Identifier" &&
    typeof expr["name"] === "string"
  ) {
    return lookupConstString(scopes, expr["name"]);
  }
  return undefined;
}

function isRegExpLiteral(node: unknown): boolean {
  const expr = unwrapExpression(node);
  return (
    expr !== undefined &&
    expr.type === "Literal" &&
    expr["regex"] !== undefined &&
    expr["regex"] !== null
  );
}

function isEscapedJoinCall(
  expr: AstNode,
  scopes: readonly ValueScope[],
  escapeHelpers: ReadonlySet<string>,
): boolean {
  if (expr.type !== "CallExpression") {
    return false;
  }
  const callee = unwrapExpression(expr["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return false;
  }
  if (getPropertyName(callee["property"]) !== "join") {
    return false;
  }
  const joinArgs = expr["arguments"];
  if (
    Array.isArray(joinArgs) &&
    joinArgs.length > 0 &&
    getStringLiteralValue(joinArgs[0]) === undefined
  ) {
    return false;
  }
  let current = unwrapExpression(callee["object"]);
  while (current !== undefined && current.type === "CallExpression") {
    const innerCallee = unwrapExpression(current["callee"]);
    if (innerCallee === undefined || innerCallee.type !== "MemberExpression") {
      break;
    }
    const method = getPropertyName(innerCallee["property"]);
    if (method === "map") {
      const mapArgs = current["arguments"];
      if (Array.isArray(mapArgs) && mapArgs.length > 0) {
        const mapper = unwrapExpression(mapArgs[0]);
        if (mapper !== undefined) {
          if (
            mapper.type === "Identifier" &&
            typeof mapper["name"] === "string" &&
            escapeHelpers.has(mapper["name"])
          ) {
            return true;
          }
          const mapperChain = getMemberChain(mapper);
          if (
            mapperChain !== undefined &&
            ((mapperChain.length === 2 &&
              mapperChain[0] === "RegExp" &&
              mapperChain[1] === "escape") ||
              (mapperChain.length === 3 &&
                (mapperChain[0] === "globalThis" || mapperChain[0] === "window") &&
                mapperChain[1] === "RegExp" &&
                mapperChain[2] === "escape"))
          ) {
            return true;
          }
          if (isFunctionNode(mapper)) {
            const body = mapper["body"];
            if (isAstNode(body)) {
              if (body.type !== "BlockStatement") {
                if (isSafeRegExpPattern(body, scopes, escapeHelpers)) {
                  return true;
                }
              } else {
                let hasRet = false;
                let allSafe = true;
                walkAst(body, {
                  enter(n) {
                    if (n !== body && isFunctionNode(n)) {
                      return false;
                    }
                    if (n.type === "ReturnStatement") {
                      hasRet = true;
                      if (!isSafeRegExpPattern(n["argument"], scopes, escapeHelpers)) {
                        allSafe = false;
                      }
                    }
                  },
                });
                if (hasRet && allSafe) {
                  return true;
                }
              }
            }
          }
        }
      }
      return false;
    }
    if (method === "filter" || method === "sort" || method === "slice" || method === "reverse") {
      current = unwrapExpression(innerCallee["object"]);
      continue;
    }
    break;
  }
  return false;
}

function isStaticStringArrayExpr(
  node: unknown,
  staticArrayNames: ReadonlySet<string>,
): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return false;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return staticArrayNames.has(expr["name"]);
  }
  if (expr.type === "ArrayExpression") {
    const elements = expr["elements"];
    if (!Array.isArray(elements)) {
      return false;
    }
    return elements.every(
      (el) => el !== null && getStringLiteralValue(el) !== undefined,
    );
  }
  return false;
}

function isSafeRegExpPattern(
  node: unknown,
  scopes: readonly ValueScope[],
  escapeHelpers: ReadonlySet<string>,
): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return false;
  }
  if (getStringLiteralValue(expr) !== undefined) {
    return true;
  }
  if (isRegExpLiteral(expr)) {
    return true;
  }
  if (isRegExpEscapeCall(expr) || isManualRegexEscapeReplaceCall(expr)) {
    return true;
  }
  if (expr.type === "CallExpression") {
    const callee = unwrapExpression(expr["callee"]);
    if (
      callee !== undefined &&
      callee.type === "Identifier" &&
      typeof callee["name"] === "string" &&
      escapeHelpers.has(callee["name"])
    ) {
      return true;
    }
    if (isEscapedJoinCall(expr, scopes, escapeHelpers)) {
      return true;
    }
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return (
      lookupConstString(scopes, expr["name"]) !== undefined ||
      lookupSafeRegexPattern(scopes, expr["name"])
    );
  }
  if (expr.type === "TemplateLiteral") {
    const expressions = expr["expressions"];
    if (!Array.isArray(expressions)) {
      return false;
    }
    return expressions.every((subExpr) =>
      isSafeRegExpPattern(subExpr, scopes, escapeHelpers),
    );
  }
  if (expr.type === "BinaryExpression" && expr["operator"] === "+") {
    return (
      isSafeRegExpPattern(expr["left"], scopes, escapeHelpers) &&
      isSafeRegExpPattern(expr["right"], scopes, escapeHelpers)
    );
  }
  if (expr.type === "ConditionalExpression") {
    return (
      isSafeRegExpPattern(expr["consequent"], scopes, escapeHelpers) &&
      isSafeRegExpPattern(expr["alternate"], scopes, escapeHelpers)
    );
  }
  return false;
}

function isRegExpConstructor(calleeNode: unknown): boolean {
  const chain = getMemberChain(calleeNode);
  if (chain === undefined) {
    return false;
  }
  if (chain.length === 1 && chain[0] === "RegExp") {
    return true;
  }
  if (
    chain.length === 2 &&
    (chain[0] === "globalThis" || chain[0] === "window") &&
    chain[1] === "RegExp"
  ) {
    return true;
  }
  return false;
}

function bindPatternNamesDynamic(pattern: unknown, scope: ValueScope): void {
  if (!isAstNode(pattern)) {
    return;
  }
  if (pattern.type === "Identifier" && typeof pattern["name"] === "string") {
    scope.constStrings.set(pattern["name"], null);
    scope.safeRegexPatterns.set(pattern["name"], false);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    bindPatternNamesDynamic(pattern["left"], scope);
    return;
  }
  if (pattern.type === "RestElement") {
    bindPatternNamesDynamic(pattern["argument"], scope);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    const props = pattern["properties"];
    if (Array.isArray(props)) {
      for (const prop of props) {
        if (isAstNode(prop)) {
          bindPatternNamesDynamic(
            prop.type === "RestElement" ? prop["argument"] : prop["value"],
            scope,
          );
        }
      }
    }
    return;
  }
  if (pattern.type === "ArrayPattern") {
    const elements = pattern["elements"];
    if (Array.isArray(elements)) {
      for (const el of elements) {
        bindPatternNamesDynamic(el, scope);
      }
    }
  }
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: RuleContext["severity"],
): readonly Violation[] {
  const hasCryptoImport = hasRuntimeImport(parsed, CRYPTO_PACKAGES);
  const cryptoBindings = hasCryptoImport
    ? collectCryptoBindings(parsed)
    : undefined;
  const escapeHelpers = collectRegExpEscapeHelpers(parsed);
  const staticStringArrays = new Set<string>();
  const scopes: ValueScope[] = [];
  const violations: Violation[] = [];

  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (isScopeNode(node)) {
        const newScope = createValueScope();
        if (isFunctionNode(node)) {
          const params = node["params"];
          if (Array.isArray(params)) {
            for (const param of params) {
              bindPatternNamesDynamic(param, newScope);
            }
          }
        }
        scopes.push(newScope);
      }

      const currentScope = scopes[scopes.length - 1];

      if (node.type === "ForOfStatement" && currentScope !== undefined) {
        if (isStaticStringArrayExpr(node["right"], staticStringArrays)) {
          const left = node["left"];
          let loopVarName: string | undefined;
          if (isAstNode(left) && left.type === "VariableDeclaration") {
            const decls = left["declarations"];
            if (Array.isArray(decls) && decls.length > 0 && isAstNode(decls[0])) {
              const id = decls[0]["id"];
              if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
                loopVarName = id["name"];
              }
            }
          } else if (isAstNode(left) && left.type === "Identifier" && typeof left["name"] === "string") {
            loopVarName = left["name"];
          }
          if (loopVarName !== undefined) {
            currentScope.safeRegexPatterns.set(loopVarName, true);
          }
        }
      }

      if (node.type === "VariableDeclarator" && currentScope !== undefined) {
        const parentDecl = ancestors[ancestors.length - 1];
        const grandParent = ancestors[ancestors.length - 2];
        if (
          grandParent !== undefined &&
          grandParent.type === "ForOfStatement" &&
          grandParent["left"] === parentDecl
        ) {
          return;
        }
        const isConst =
          parentDecl !== undefined &&
          parentDecl.type === "VariableDeclaration" &&
          parentDecl["kind"] === "const";
        const id = node["id"];
        const init = node["init"];

        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string"
        ) {
          const varName = id["name"];
          if (isConst) {
            if (isStaticStringArrayExpr(init, staticStringArrays)) {
              staticStringArrays.add(varName);
            }
            const staticStr = resolveStaticString(init, scopes);
            currentScope.constStrings.set(varName, staticStr ?? null);
            currentScope.safeRegexPatterns.set(
              varName,
              isSafeRegExpPattern(init, scopes, escapeHelpers),
            );
          } else {
            currentScope.constStrings.set(varName, null);
            currentScope.safeRegexPatterns.set(varName, false);
          }
        } else {
          bindPatternNamesDynamic(id, currentScope);
        }
        return;
      }

      if (node.type === "NewExpression" || node.type === "CallExpression") {
        if (isRegExpConstructor(node["callee"])) {
          const args = node["arguments"];
          if (Array.isArray(args) && args.length > 0) {
            const patternArg = args[0];
            if (!isSafeRegExpPattern(patternArg, scopes, escapeHelpers)) {
              const offset = typeof node.start === "number" ? node.start : 0;
              const prefix =
                node.type === "NewExpression" ? "new RegExp(...)" : "RegExp(...)";
              violations.push({
                code: SEC_011_CODE,
                severity,
                file: relPath,
                line: lineNumberFromOffset(parsed.lineStarts, offset),
                message: `Dynamic \`${prefix}\` pattern risks ReDoS (CWE-1333); use a static regex literal or escape dynamic inputs with \`RegExp.escape(...)\`.`,
                fix: SEC_011_REMEDIATION,
                docsUrl: SEC_011_DOCS_URL,
              });
            }
          }
        }
      }

      if (node.type === "CallExpression" && cryptoBindings !== undefined) {
        const callee = unwrapExpression(node["callee"]);
        if (callee === undefined) {
          return;
        }

        let matchedDeprecated: string | undefined;
        let matchedCipherIv: string | undefined;

        if (callee.type === "Identifier" && typeof callee["name"] === "string") {
          const name = callee["name"];
          if (cryptoBindings.deprecatedCipherFns.has(name)) {
            matchedDeprecated = name;
          } else if (cryptoBindings.cipherIvFns.has(name)) {
            matchedCipherIv = name;
          }
        } else if (callee.type === "MemberExpression") {
          const obj = unwrapExpression(callee["object"]);
          const prop =
            callee["computed"] === true
              ? getStringLiteralValue(callee["property"])
              : getPropertyName(callee["property"]);
          if (
            obj !== undefined &&
            obj.type === "Identifier" &&
            typeof obj["name"] === "string" &&
            cryptoBindings.namespaces.has(obj["name"]) &&
            prop !== undefined
          ) {
            if (prop === "createCipher" || prop === "createDecipher") {
              matchedDeprecated = `${obj["name"]}.${prop}`;
            } else if (prop === "createCipheriv" || prop === "createDecipheriv") {
              matchedCipherIv = `${obj["name"]}.${prop}`;
            }
          }
        }

        if (matchedDeprecated !== undefined) {
          const offset = typeof node.start === "number" ? node.start : 0;
          violations.push({
            code: SEC_011_CODE,
            severity,
            file: relPath,
            line: lineNumberFromOffset(parsed.lineStarts, offset),
            message: `Deprecated cipher API \`${matchedDeprecated}(...)\` lacks an explicit IV and authentication; use \`createCipheriv\`/\`createDecipheriv\` with an AEAD algorithm such as \`aes-256-gcm\`.`,
            fix: SEC_011_REMEDIATION,
            docsUrl: SEC_011_DOCS_URL,
          });
          return;
        }

        if (matchedCipherIv !== undefined) {
          const args = node["arguments"];
          const algArg = Array.isArray(args) ? args[0] : undefined;
          const resolvedAlg = resolveStaticString(algArg, scopes);
          if (
            resolvedAlg !== undefined &&
            resolvedAlg.trim().length > 0 &&
            !isAeadCipherAlgorithm(resolvedAlg)
          ) {
            const offset = typeof node.start === "number" ? node.start : 0;
            violations.push({
              code: SEC_011_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, offset),
              message: `Non-AEAD or weak cipher algorithm \`"${resolvedAlg}"\` passed to \`${matchedCipherIv}(...)\`; use an authenticated cipher such as \`aes-256-gcm\` or \`chacha20-poly1305\`.`,
              fix: SEC_011_REMEDIATION,
              docsUrl: SEC_011_DOCS_URL,
            });
          }
        }
      }
    },
    leave(node) {
      if (isScopeNode(node)) {
        scopes.pop();
      }
    },
  });

  return violations;
}

export const secCryptoAndRedosRule: Rule = {
  code: SEC_011_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow weak/non-AEAD crypto ciphers and dynamic RegExp ReDoS",
  description:
    "Flags deprecated `createCipher`/`createDecipher` and non-AEAD cipher algorithms (such as `-cbc`, `-ecb`, `rc4`, `des`, `bf-`, `cast5`) in `createCipheriv`/`createDecipheriv` (import-gated on `node:crypto`/`crypto`), as well as dynamic `new RegExp(expr)` / `RegExp(expr)` patterns not escaped with `RegExp.escape(...)` (CWE-1333).",
  remediation: SEC_011_REMEDIATION,
  configKeys: ["tiers.static", "rules.SEC-011", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'import { createCipheriv } from "node:crypto";',
      "",
      'const cipher = createCipheriv("aes-256-cbc", key, iv);',
      'const matcher = new RegExp(userQuery, "i");',
    ].join("\n"),
    good: [
      'import { createCipheriv } from "node:crypto";',
      "",
      'const cipher = createCipheriv("aes-256-gcm", key, iv);',
      'const matcher = new RegExp(RegExp.escape(userQuery), "i");',
    ].join("\n"),
  },
  docsUrl: SEC_011_DOCS_URL,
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
