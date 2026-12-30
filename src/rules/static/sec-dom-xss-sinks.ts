import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getObjectProperty,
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
  type Violation,
} from "../../core/types.ts";

const SEC_010_CODE = "SEC-010";
const SEC_010_DOCS_URL = formatRuleDocsUrl(SEC_010_CODE);

export const SEC_010_REMEDIATION =
  "Sanitize HTML with `DOMPurify.sanitize(html)` before passing it to `dangerouslySetInnerHTML`, `.innerHTML`, `.outerHTML`, or `.insertAdjacentHTML(...)`, or use safe text rendering (`textContent` / React JSX text).";

const DOMPURIFY_PACKAGES = ["dompurify", "isomorphic-dompurify"] as const;

interface DomPurifyBindings {
  readonly namespaces: Set<string>;
  readonly factoryFns: Set<string>;
  readonly sanitizeFns: Set<string>;
}

interface SanitizationScope {
  readonly sanitizedStrings: Map<string, boolean>;
  readonly sanitizedHtmlObjects: Map<string, boolean>;
}

function createScope(): SanitizationScope {
  return {
    sanitizedStrings: new Map(),
    sanitizedHtmlObjects: new Map(),
  };
}

function collectDomPurifyBindings(parsed: ParsedFile): DomPurifyBindings {
  const namespaces = new Set<string>();
  const factoryFns = new Set<string>();
  const sanitizeFns = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    const matchesPkg = DOMPURIFY_PACKAGES.some(
      (pkg) => binding.source === pkg || binding.source.startsWith(`${pkg}/`),
    );
    if (!matchesPkg) {
      continue;
    }
    if (binding.importedName === "default" || binding.importedName === "*") {
      namespaces.add(binding.localName);
      factoryFns.add(binding.localName);
    } else if (binding.importedName === "sanitize") {
      sanitizeFns.add(binding.localName);
    } else if (binding.importedName.toLowerCase().includes("dompurify")) {
      namespaces.add(binding.localName);
      factoryFns.add(binding.localName);
    }
  }

  return { namespaces, factoryFns, sanitizeFns };
}

function isDomPurifySanitizeCall(
  node: unknown,
  bindings: DomPurifyBindings,
): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined || expr.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(expr["callee"]);
  if (chain === undefined) {
    return false;
  }
  if (chain.length === 1) {
    const fnName = chain[0];
    return fnName !== undefined && bindings.sanitizeFns.has(fnName);
  }
  if (chain.length === 2 && chain[1] === "sanitize") {
    const objName = chain[0];
    if (objName === undefined) {
      return false;
    }
    return (
      objName.toLowerCase() === "dompurify" || bindings.namespaces.has(objName)
    );
  }
  if (
    chain.length === 3 &&
    (chain[0] === "window" || chain[0] === "globalThis") &&
    chain[2] === "sanitize"
  ) {
    const objName = chain[1];
    return (
      objName !== undefined &&
      (objName.toLowerCase() === "dompurify" || bindings.namespaces.has(objName))
    );
  }
  return false;
}

function isDomPurifyFactoryCall(
  node: unknown,
  bindings: DomPurifyBindings,
): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined || expr.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(expr["callee"]);
  if (chain === undefined || chain.length !== 1) {
    return false;
  }
  const fnName = chain[0];
  return fnName !== undefined && bindings.factoryFns.has(fnName);
}

function lookupSanitizedString(
  scopes: readonly SanitizationScope[],
  name: string,
): boolean {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const scope = scopes[i];
    if (scope !== undefined && scope.sanitizedStrings.has(name)) {
      return scope.sanitizedStrings.get(name) === true;
    }
  }
  return false;
}

function lookupSanitizedHtmlObject(
  scopes: readonly SanitizationScope[],
  name: string,
): boolean {
  for (let i = scopes.length - 1; i >= 0; i -= 1) {
    const scope = scopes[i];
    if (scope !== undefined && scope.sanitizedHtmlObjects.has(name)) {
      return scope.sanitizedHtmlObjects.get(name) === true;
    }
  }
  return false;
}

function isSanitizedExpr(
  node: unknown,
  bindings: DomPurifyBindings,
  scopes: readonly SanitizationScope[],
): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return false;
  }
  if (isDomPurifySanitizeCall(expr, bindings)) {
    return true;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return lookupSanitizedString(scopes, expr["name"]);
  }
  if (expr.type === "ConditionalExpression") {
    const consEmpty = getStringLiteralValue(expr["consequent"]) === "";
    const altEmpty = getStringLiteralValue(expr["alternate"]) === "";
    const consSafe =
      consEmpty || isSanitizedExpr(expr["consequent"], bindings, scopes);
    const altSafe =
      altEmpty || isSanitizedExpr(expr["alternate"], bindings, scopes);
    return consSafe && altSafe && !(consEmpty && altEmpty);
  }
  if (
    expr.type === "LogicalExpression" &&
    (expr["operator"] === "??" || expr["operator"] === "||")
  ) {
    const leftSafe = isSanitizedExpr(expr["left"], bindings, scopes);
    const rightSafe =
      getStringLiteralValue(expr["right"]) === "" ||
      isSanitizedExpr(expr["right"], bindings, scopes);
    return leftSafe && rightSafe;
  }
  return false;
}

function isSanitizedHtmlObjectExpr(
  node: unknown,
  bindings: DomPurifyBindings,
  scopes: readonly SanitizationScope[],
): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return false;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return lookupSanitizedHtmlObject(scopes, expr["name"]);
  }
  if (expr.type === "ObjectExpression") {
    const htmlProp = getObjectProperty(expr, "__html");
    if (htmlProp === undefined) {
      return false;
    }
    return isSanitizedExpr(htmlProp["value"], bindings, scopes);
  }
  return false;
}

function bindPatternNamesUnsanitized(
  pattern: unknown,
  scope: SanitizationScope,
): void {
  if (!isAstNode(pattern)) {
    return;
  }
  if (pattern.type === "Identifier" && typeof pattern["name"] === "string") {
    scope.sanitizedStrings.set(pattern["name"], false);
    scope.sanitizedHtmlObjects.set(pattern["name"], false);
    return;
  }
  if (pattern.type === "AssignmentPattern") {
    bindPatternNamesUnsanitized(pattern["left"], scope);
    return;
  }
  if (pattern.type === "RestElement") {
    bindPatternNamesUnsanitized(pattern["argument"], scope);
    return;
  }
  if (pattern.type === "ObjectPattern") {
    const props = pattern["properties"];
    if (Array.isArray(props)) {
      for (const prop of props) {
        if (isAstNode(prop)) {
          bindPatternNamesUnsanitized(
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
        bindPatternNamesUnsanitized(el, scope);
      }
    }
  }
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

function getMemberPropertyName(memberNode: AstNode): string | undefined {
  if (memberNode["computed"] === true) {
    return getStringLiteralValue(memberNode["property"]);
  }
  return getPropertyName(memberNode["property"]);
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: RuleContext["severity"],
): readonly Violation[] {
  const bindings = collectDomPurifyBindings(parsed);
  const scopes: SanitizationScope[] = [];
  const violations: Violation[] = [];

  walkAst(parsed.program, {
    enter(node) {
      if (isScopeNode(node)) {
        const newScope = createScope();
        if (isFunctionNode(node)) {
          const params = node["params"];
          if (Array.isArray(params)) {
            for (const param of params) {
              bindPatternNamesUnsanitized(param, newScope);
            }
          }
        }
        scopes.push(newScope);
      }

      const currentScope = scopes[scopes.length - 1];

      if (node.type === "VariableDeclarator" && currentScope !== undefined) {
        const id = node["id"];
        const init = node["init"];
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string"
        ) {
          const varName = id["name"];
          if (isDomPurifyFactoryCall(init, bindings)) {
            bindings.namespaces.add(varName);
          }
          currentScope.sanitizedStrings.set(
            varName,
            isSanitizedExpr(init, bindings, scopes),
          );
          currentScope.sanitizedHtmlObjects.set(
            varName,
            isSanitizedHtmlObjectExpr(init, bindings, scopes),
          );
        } else {
          bindPatternNamesUnsanitized(id, currentScope);
        }
        return;
      }

      if (node.type === "JSXAttribute") {
        const attrName = node["name"];
        if (
          isAstNode(attrName) &&
          attrName.type === "JSXIdentifier" &&
          attrName["name"] === "dangerouslySetInnerHTML"
        ) {
          const valueNode = node["value"];
          let isSafe = false;
          if (
            isAstNode(valueNode) &&
            valueNode.type === "JSXExpressionContainer"
          ) {
            isSafe = isSanitizedHtmlObjectExpr(
              valueNode["expression"],
              bindings,
              scopes,
            );
          }
          if (!isSafe) {
            const offset = typeof node.start === "number" ? node.start : 0;
            violations.push({
              code: SEC_010_CODE,
              severity,
              file: relPath,
              line: lineNumberFromOffset(parsed.lineStarts, offset),
              message:
                "Unsanitized `dangerouslySetInnerHTML` sink; wrap `__html` in `DOMPurify.sanitize(...)`.",
              fix: SEC_010_REMEDIATION,
              docsUrl: SEC_010_DOCS_URL,
            });
          }
        }
        return;
      }

      if (node.type === "AssignmentExpression") {
        const op = node["operator"];
        const left = unwrapExpression(node["left"]);
        const right = node["right"];

        if (
          left !== undefined &&
          left.type === "Identifier" &&
          typeof left["name"] === "string"
        ) {
          const varName = left["name"];
          let targetScope = currentScope;
          for (let i = scopes.length - 1; i >= 0; i -= 1) {
            const s = scopes[i];
            if (
              s !== undefined &&
              (s.sanitizedStrings.has(varName) ||
                s.sanitizedHtmlObjects.has(varName))
            ) {
              targetScope = s;
              break;
            }
          }
          if (targetScope !== undefined) {
            const nextSafeString =
              op === "=" && isSanitizedExpr(right, bindings, scopes);
            const nextSafeObj =
              op === "=" && isSanitizedHtmlObjectExpr(right, bindings, scopes);
            targetScope.sanitizedStrings.set(varName, nextSafeString);
            targetScope.sanitizedHtmlObjects.set(varName, nextSafeObj);
          }
          return;
        }

        if (
          (op === "=" || op === "+=") &&
          left !== undefined &&
          left.type === "MemberExpression"
        ) {
          const propName = getMemberPropertyName(left);
          if (propName === "innerHTML" || propName === "outerHTML") {
            const isClearingWithEmpty =
              op === "=" && getStringLiteralValue(right) === "";
            const isSafe =
              isClearingWithEmpty || isSanitizedExpr(right, bindings, scopes);
            if (!isSafe) {
              const offset = typeof node.start === "number" ? node.start : 0;
              violations.push({
                code: SEC_010_CODE,
                severity,
                file: relPath,
                line: lineNumberFromOffset(parsed.lineStarts, offset),
                message: `Unsanitized DOM sink \`.${propName} ${op}\`; sanitize HTML with \`DOMPurify.sanitize(...)\` or use \`textContent\`.`,
                fix: SEC_010_REMEDIATION,
                docsUrl: SEC_010_DOCS_URL,
              });
            }
          }
        }
        return;
      }

      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node["callee"]);
        if (callee === undefined || callee.type !== "MemberExpression") {
          return;
        }
        const propName = getMemberPropertyName(callee);
        if (propName !== "insertAdjacentHTML") {
          return;
        }
        const args = node["arguments"];
        const htmlArg = Array.isArray(args) ? args[1] : undefined;
        if (!isSanitizedExpr(htmlArg, bindings, scopes)) {
          const offset = typeof node.start === "number" ? node.start : 0;
          violations.push({
            code: SEC_010_CODE,
            severity,
            file: relPath,
            line: lineNumberFromOffset(parsed.lineStarts, offset),
            message:
              "Unsanitized DOM sink `.insertAdjacentHTML(...)`; wrap the HTML argument in `DOMPurify.sanitize(...)`.",
            fix: SEC_010_REMEDIATION,
            docsUrl: SEC_010_DOCS_URL,
          });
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

export const secDomXssSinksRule: Rule = {
  code: SEC_010_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow unsanitized DOM XSS sinks",
  description:
    "Flags `dangerouslySetInnerHTML`, `.innerHTML` / `.outerHTML` assignments, and `.insertAdjacentHTML(...)` calls unless the HTML payload is sanitized via `DOMPurify.sanitize(...)` (directly or through a local variable) or cleared with `\"\"`.",
  remediation: SEC_010_REMEDIATION,
  configKeys: ["tiers.static", "rules.SEC-010", "ignore"],
  examples: {
    lang: "tsx",
    bad: [
      "export function Preview({ html }: { html: string }) {",
      "  return <div dangerouslySetInnerHTML={{ __html: html }} />;",
      "}",
      "container.innerHTML = untrustedHtml;",
    ].join("\n"),
    good: [
      'import DOMPurify from "dompurify";',
      "",
      "export function Preview({ html }: { html: string }) {",
      "  const clean = DOMPurify.sanitize(html);",
      "  return <div dangerouslySetInnerHTML={{ __html: clean }} />;",
      "}",
      'container.innerHTML = "";',
    ].join("\n"),
  },
  docsUrl: SEC_010_DOCS_URL,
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
