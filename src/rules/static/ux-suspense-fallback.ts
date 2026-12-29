import path from "node:path";
import {
  getAstCache,
  getImportedLocalNames,
  getMemberChain,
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
import {
  isJsxFile,
  isNonTestCodeFile,
  resolveTargetFiles,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const UX_007_CODE = "UX-007";
const UX_007_DOCS_URL = formatRuleDocsUrl(UX_007_CODE);

export const UX_007_REMEDIATION =
  "Pass a meaningful loading UI (such as a skeleton, spinner, or layout placeholder) to `<Suspense fallback={...}>` so users do not see a blank flash while async content streams in. Reserve `fallback={null}` strictly for headless `null`-returning hook readers (such as Next.js `useSearchParams()` wrappers).";

const REACT_PACKAGES = ["react"] as const;
const ROUTE_FILE_PATTERN =
  /(?:^|\/)(?:page|layout|loading|template|default|error|not-found)\.[jt]sx$/i;
const HEADLESS_COMPONENT_NAME_PATTERN =
  /(?:Params|Tracker|Analytics|Listener|Sync|Bridge|Telemetry|Observer|Effect|Hook|Guard|Handler)$/i;
const PASCAL_CASE_PATTERN = /^[A-Z][A-Za-z0-9_$]*$/;

interface ReactJsxBindings {
  readonly suspenseNames: ReadonlySet<string>;
  readonly fragmentNames: ReadonlySet<string>;
  readonly reactNamespaces: ReadonlySet<string>;
}

function collectReactJsxBindings(parsed: ParsedFile): ReactJsxBindings {
  const suspenseNames = new Set<string>(["Suspense"]);
  const fragmentNames = new Set<string>(["Fragment"]);
  const reactNamespaces = new Set<string>(["React"]);

  for (const name of getImportedLocalNames(parsed, REACT_PACKAGES, "Suspense")) {
    suspenseNames.add(name);
  }
  for (const name of getImportedLocalNames(parsed, REACT_PACKAGES, "Fragment")) {
    fragmentNames.add(name);
  }
  for (const name of getImportedLocalNames(parsed, REACT_PACKAGES, "default")) {
    reactNamespaces.add(name);
  }
  for (const name of getImportedLocalNames(parsed, REACT_PACKAGES, "*")) {
    reactNamespaces.add(name);
  }

  return { suspenseNames, fragmentNames, reactNamespaces };
}

function getJsxTagParts(nameNode: unknown): readonly string[] | undefined {
  if (!isAstNode(nameNode)) {
    return undefined;
  }
  if (nameNode.type === "JSXIdentifier" && typeof nameNode["name"] === "string") {
    return [nameNode["name"]];
  }
  if (nameNode.type === "JSXMemberExpression") {
    const objParts = getJsxTagParts(nameNode["object"]);
    const prop = nameNode["property"];
    if (
      objParts !== undefined &&
      isAstNode(prop) &&
      prop.type === "JSXIdentifier" &&
      typeof prop["name"] === "string"
    ) {
      return [...objParts, prop["name"]];
    }
  }
  return undefined;
}

function isSuspenseTag(
  nameNode: unknown,
  bindings: ReactJsxBindings,
): boolean {
  const parts = getJsxTagParts(nameNode);
  if (parts === undefined) {
    return false;
  }
  if (parts.length === 1) {
    const first = parts[0];
    return first !== undefined && bindings.suspenseNames.has(first);
  }
  if (parts.length === 2) {
    const [ns, prop] = parts;
    return (
      ns !== undefined &&
      bindings.reactNamespaces.has(ns) &&
      prop === "Suspense"
    );
  }
  return false;
}

function isFragmentTag(
  nameNode: unknown,
  bindings: ReactJsxBindings,
): boolean {
  const parts = getJsxTagParts(nameNode);
  if (parts === undefined) {
    return false;
  }
  if (parts.length === 1) {
    const first = parts[0];
    return first !== undefined && bindings.fragmentNames.has(first);
  }
  if (parts.length === 2) {
    const [ns, prop] = parts;
    return (
      ns !== undefined &&
      bindings.reactNamespaces.has(ns) &&
      prop === "Fragment"
    );
  }
  return false;
}

function isMeaningfulJsxChild(child: unknown): boolean {
  if (!isAstNode(child)) {
    return false;
  }
  if (child.type === "JSXText") {
    const text = child["value"];
    return typeof text === "string" && text.trim().length > 0;
  }
  if (child.type === "JSXExpressionContainer") {
    const expr = unwrapExpression(child["expression"]);
    if (expr === undefined || expr.type === "JSXEmptyExpression") {
      return false;
    }
    return !isNullishOrEmptyExpression(expr);
  }
  return true;
}

function isNullishOrEmptyExpression(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return true;
  }
  if (expr.type === "Literal") {
    const val = expr["value"];
    if (val === null || val === false) {
      return true;
    }
    if (typeof val === "string" && val.trim().length === 0) {
      return true;
    }
    return false;
  }
  if (expr.type === "Identifier" && expr["name"] === "undefined") {
    return true;
  }
  if (expr.type === "UnaryExpression" && expr["operator"] === "void") {
    return true;
  }
  const strVal = getStringLiteralValue(expr);
  if (strVal !== undefined && strVal.trim().length === 0) {
    return true;
  }
  return false;
}

function isBlankFallbackNode(
  valueNode: unknown,
  bindings: ReactJsxBindings,
): { readonly isBlank: boolean; readonly description: string } {
  if (valueNode === null || valueNode === undefined) {
    return { isBlank: false, description: "" };
  }
  if (!isAstNode(valueNode)) {
    return { isBlank: false, description: "" };
  }

  if (valueNode.type === "Literal") {
    const val = valueNode["value"];
    if (typeof val === "string" && val.trim().length === 0) {
      return { isBlank: true, description: 'fallback=""' };
    }
    return { isBlank: false, description: "" };
  }

  if (valueNode.type !== "JSXExpressionContainer") {
    return { isBlank: false, description: "" };
  }

  const expr = unwrapExpression(valueNode["expression"]);
  if (expr === undefined || expr.type === "JSXEmptyExpression") {
    return { isBlank: false, description: "" };
  }

  if (expr.type === "Literal") {
    const val = expr["value"];
    if (val === null) {
      return { isBlank: true, description: "fallback={null}" };
    }
    if (val === false) {
      return { isBlank: true, description: "fallback={false}" };
    }
    if (typeof val === "string" && val.trim().length === 0) {
      return { isBlank: true, description: 'fallback={""}' };
    }
    return { isBlank: false, description: "" };
  }

  if (expr.type === "Identifier" && expr["name"] === "undefined") {
    return { isBlank: true, description: "fallback={undefined}" };
  }

  if (expr.type === "UnaryExpression" && expr["operator"] === "void") {
    return { isBlank: true, description: "fallback={void 0}" };
  }

  const strVal = getStringLiteralValue(expr);
  if (strVal !== undefined && strVal.trim().length === 0) {
    return { isBlank: true, description: 'fallback={""}' };
  }

  if (expr.type === "JSXFragment") {
    const children = expr["children"];
    const hasContent =
      Array.isArray(children) && children.some((c) => isMeaningfulJsxChild(c));
    if (!hasContent) {
      return { isBlank: true, description: "fallback={<></>}" };
    }
    return { isBlank: false, description: "" };
  }

  if (expr.type === "JSXElement") {
    const opening = expr["openingElement"];
    if (isAstNode(opening) && isFragmentTag(opening["name"], bindings)) {
      const children = expr["children"];
      const hasContent =
        Array.isArray(children) && children.some((c) => isMeaningfulJsxChild(c));
      if (!hasContent) {
        return { isBlank: true, description: "fallback={<Fragment />}" };
      }
    }
  }

  return { isBlank: false, description: "" };
}

function unwrapComponentFunction(initNode: unknown): AstNode | undefined {
  const expr = unwrapExpression(initNode);
  if (expr === undefined) {
    return undefined;
  }
  if (isFunctionNode(expr)) {
    return expr;
  }
  if (expr.type === "CallExpression") {
    const chain = getMemberChain(expr["callee"]);
    const last = chain?.[chain.length - 1];
    if (last === "memo" || last === "forwardRef") {
      const args = expr["arguments"];
      if (Array.isArray(args) && args.length > 0) {
        return unwrapComponentFunction(args[0]);
      }
    }
  }
  return undefined;
}

function isNullOnlyComponent(fnNode: AstNode): boolean {
  const body = fnNode["body"];
  if (!isAstNode(body)) {
    return false;
  }
  if (body.type !== "BlockStatement") {
    return isNullishOrEmptyExpression(body);
  }

  let sawReturn = false;
  let sawNonNullReturn = false;
  walkAst(body, {
    enter(node) {
      if (sawNonNullReturn) {
        return false;
      }
      if (node !== body && isFunctionNode(node)) {
        return false;
      }
      if (node.type === "ReturnStatement") {
        sawReturn = true;
        const arg = node["argument"];
        if (arg !== null && arg !== undefined && !isNullishOrEmptyExpression(arg)) {
          sawNonNullReturn = true;
          return false;
        }
      }
    },
  });

  return sawReturn && !sawNonNullReturn;
}

function indexLocalComponentsAndExports(parsed: ParsedFile): {
  readonly localComponents: ReadonlyMap<string, AstNode>;
  readonly exportedNames: ReadonlySet<string>;
} {
  const localComponents = new Map<string, AstNode>();
  const exportedNames = new Set<string>();

  const registerDeclaration = (decl: AstNode, isExported: boolean): void => {
    if (decl.type === "FunctionDeclaration") {
      const id = decl["id"];
      if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
        localComponents.set(id["name"], decl);
        if (isExported) {
          exportedNames.add(id["name"]);
        }
      }
    } else if (decl.type === "VariableDeclaration") {
      const declarations = decl["declarations"];
      if (Array.isArray(declarations)) {
        for (const item of declarations) {
          if (!isAstNode(item) || item.type !== "VariableDeclarator") {
            continue;
          }
          const id = item["id"];
          const fn = unwrapComponentFunction(item["init"]);
          if (
            isAstNode(id) &&
            id.type === "Identifier" &&
            typeof id["name"] === "string"
          ) {
            if (fn !== undefined) {
              localComponents.set(id["name"], fn);
            }
            if (isExported) {
              exportedNames.add(id["name"]);
            }
          }
        }
      }
    }
  };

  for (const stmt of parsed.program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    if (stmt.type === "FunctionDeclaration" || stmt.type === "VariableDeclaration") {
      registerDeclaration(stmt, false);
    } else if (stmt.type === "ExportNamedDeclaration") {
      const decl = stmt["declaration"];
      if (isAstNode(decl)) {
        registerDeclaration(decl, true);
      }
      const specifiers = stmt["specifiers"];
      if (Array.isArray(specifiers)) {
        for (const spec of specifiers) {
          if (!isAstNode(spec)) {
            continue;
          }
          const local = spec["local"];
          if (
            isAstNode(local) &&
            local.type === "Identifier" &&
            typeof local["name"] === "string"
          ) {
            exportedNames.add(local["name"]);
          }
        }
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt["declaration"];
      if (isAstNode(decl)) {
        if (decl.type === "Identifier" && typeof decl["name"] === "string") {
          exportedNames.add(decl["name"]);
        } else if (decl.type === "FunctionDeclaration") {
          registerDeclaration(decl, true);
        }
      }
    }
  }

  return { localComponents, exportedNames };
}

function isBoundaryContext(
  relPath: string,
  ancestors: readonly AstNode[],
  exportedNames: ReadonlySet<string>,
): boolean {
  if (ROUTE_FILE_PATTERN.test(relPath)) {
    return true;
  }

  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const node = ancestors[i];
    if (node === undefined) {
      continue;
    }
    if (
      node.type === "ExportDefaultDeclaration" ||
      node.type === "ExportNamedDeclaration"
    ) {
      return true;
    }
    if (node.type === "FunctionDeclaration") {
      const id = node["id"];
      const name =
        isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string"
          ? id["name"]
          : undefined;
      if (name !== undefined && exportedNames.has(name)) {
        return true;
      }
      const parent = ancestors[i - 1];
      if (
        exportedNames.size === 0 &&
        parent?.type === "Program" &&
        name !== undefined &&
        PASCAL_CASE_PATTERN.test(name)
      ) {
        return true;
      }
    }
    if (node.type === "VariableDeclarator") {
      const id = node["id"];
      const name =
        isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string"
          ? id["name"]
          : undefined;
      if (name !== undefined && exportedNames.has(name)) {
        return true;
      }
      const varDeclParent = ancestors[i - 2];
      if (
        exportedNames.size === 0 &&
        varDeclParent?.type === "Program" &&
        name !== undefined &&
        PASCAL_CASE_PATTERN.test(name)
      ) {
        return true;
      }
    }
  }

  return false;
}

function hasSiblingUiContent(
  suspenseNode: AstNode,
  ancestors: readonly AstNode[],
): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const parent = ancestors[i];
    if (parent === undefined) {
      continue;
    }
    if (parent.type === "JSXElement" || parent.type === "JSXFragment") {
      const siblings = parent["children"];
      if (!Array.isArray(siblings)) {
        return false;
      }
      for (const sibling of siblings) {
        if (sibling === suspenseNode) {
          continue;
        }
        if (isMeaningfulJsxChild(sibling)) {
          return true;
        }
      }
      return false;
    }
  }
  return false;
}

function extractChildComponentNames(
  node: unknown,
  out: string[],
): boolean {
  if (!isAstNode(node)) {
    return false;
  }
  if (node.type === "JSXElement") {
    const opening = node["openingElement"];
    if (!isAstNode(opening)) {
      return false;
    }
    const parts = getJsxTagParts(opening["name"]);
    if (parts === undefined || parts.length === 0) {
      return false;
    }
    const leaf = parts[parts.length - 1];
    if (leaf === undefined || !PASCAL_CASE_PATTERN.test(leaf)) {
      return false;
    }
    out.push(parts.join("."));
    return true;
  }
  if (node.type === "JSXExpressionContainer") {
    const expr = unwrapExpression(node["expression"]);
    if (expr === undefined || expr.type === "JSXEmptyExpression") {
      return true;
    }
    if (expr.type === "LogicalExpression" && expr["operator"] === "&&") {
      return extractChildComponentNames(expr["right"], out);
    }
    if (expr.type === "ConditionalExpression") {
      const consequentOk =
        isNullishOrEmptyExpression(expr["consequent"]) ||
        extractChildComponentNames(expr["consequent"], out);
      const alternateOk =
        isNullishOrEmptyExpression(expr["alternate"]) ||
        extractChildComponentNames(expr["alternate"], out);
      return consequentOk && alternateOk;
    }
    return false;
  }
  return false;
}

function areAllChildrenHeadlessReaders(
  suspenseNode: AstNode,
  ancestors: readonly AstNode[],
  localComponents: ReadonlyMap<string, AstNode>,
): boolean {
  const rawChildren = suspenseNode["children"];
  if (!Array.isArray(rawChildren)) {
    return true;
  }
  const meaningfulChildren = rawChildren.filter((child) =>
    isMeaningfulJsxChild(child),
  );
  if (meaningfulChildren.length === 0) {
    return true;
  }

  const componentNames: string[] = [];
  for (const child of meaningfulChildren) {
    if (!extractChildComponentNames(child, componentNames)) {
      return false;
    }
  }
  if (componentNames.length === 0) {
    return false;
  }

  const hasSiblings = hasSiblingUiContent(suspenseNode, ancestors);

  for (const compName of componentNames) {
    const localFn = localComponents.get(compName);
    if (localFn !== undefined) {
      if (!isNullOnlyComponent(localFn)) {
        return false;
      }
      continue;
    }

    const leaf = compName.split(".").pop() ?? compName;
    if (HEADLESS_COMPONENT_NAME_PATTERN.test(leaf) && hasSiblings) {
      continue;
    }

    return false;
  }

  return true;
}

export const uxSuspenseFallbackRule: Rule = {
  code: UX_007_CODE,
  tier: "static",
  defaultSeverity: "warn",
  title: "Avoid missing or blank <Suspense> fallbacks",
  description:
    "Flags `<Suspense>` boundaries missing a `fallback` prop or using a blank fallback (`null`, `undefined`, `false`, `\"\"`, `<></>`, `<Fragment />`) around UI content on page, layout, or exported component boundaries while exempting headless `null`-returning hook readers (such as Next.js `useSearchParams()` wrappers).",
  remediation: UX_007_REMEDIATION,
  configKeys: ["tiers.static", "rules.UX-007", "ignore"],
  examples: {
    lang: "tsx",
    bad: [
      "import { Suspense } from 'react';",
      "",
      "export default function DashboardPage() {",
      "  return (",
      "    <Suspense fallback={null}>",
      "      <DashboardContent />",
      "    </Suspense>",
      "  );",
      "}",
    ].join("\n"),
    good: [
      "import { Suspense } from 'react';",
      "",
      "export default function DashboardPage() {",
      "  return (",
      "    <Suspense fallback={<DashboardSkeleton />}>",
      "      <DashboardContent />",
      "    </Suspense>",
      "  );",
      "}",
    ].join("\n"),
  },
  docsUrl: UX_007_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, {
      predicate: (relPath) => isNonTestCodeFile(relPath),
    });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const absPath = path.join(context.cwd, relPath);
      const parsed = astCache.parseFile(absPath, relPath);
      if (parsed === null) {
        continue;
      }
      if (!isJsxFile(relPath) && !hasRuntimeImport(parsed, REACT_PACKAGES)) {
        continue;
      }

      const bindings = collectReactJsxBindings(parsed);
      const { localComponents, exportedNames } =
        indexLocalComponentsAndExports(parsed);

      walkAst(parsed.program, {
        enter(node, ancestors) {
          if (node.type !== "JSXElement") {
            return;
          }
          const opening = node["openingElement"];
          if (!isAstNode(opening) || !isSuspenseTag(opening["name"], bindings)) {
            return;
          }

          const attrs = opening["attributes"];
          if (!Array.isArray(attrs)) {
            return;
          }

          let hasSpread = false;
          let fallbackAttr: AstNode | undefined;
          for (const attr of attrs) {
            if (!isAstNode(attr)) {
              continue;
            }
            if (attr.type === "JSXSpreadAttribute") {
              hasSpread = true;
              continue;
            }
            if (attr.type === "JSXAttribute") {
              const attrName = attr["name"];
              if (
                isAstNode(attrName) &&
                attrName.type === "JSXIdentifier" &&
                attrName["name"] === "fallback"
              ) {
                fallbackAttr = attr;
              }
            }
          }

          if (hasSpread && fallbackAttr === undefined) {
            return;
          }

          const line = lineNumberFromOffset(
            parsed.lineStarts,
            typeof opening.start === "number" ? opening.start : 0,
          );

          // Case 1: Missing fallback attribute -> always flag
          if (fallbackAttr === undefined) {
            violations.push({
              code: UX_007_CODE,
              severity: context.severity,
              file: relPath,
              line,
              message:
                "`<Suspense>` boundary is missing a `fallback` prop; suspending children will render nothing while loading.",
              fix: "Add a meaningful `fallback` prop (e.g. `<Suspense fallback={<Skeleton />}>`) or explicitly pass `fallback={null}` only for headless hook readers.",
              docsUrl: UX_007_DOCS_URL,
            });
            return;
          }

          // Case 2: Blank fallback on boundary components around UI content
          const blankCheck = isBlankFallbackNode(fallbackAttr["value"], bindings);
          if (!blankCheck.isBlank) {
            return;
          }

          if (!isBoundaryContext(relPath, ancestors, exportedNames)) {
            return;
          }

          if (areAllChildrenHeadlessReaders(node, ancestors, localComponents)) {
            return;
          }

          violations.push({
            code: UX_007_CODE,
            severity: context.severity,
            file: relPath,
            line,
            message: `\`<Suspense ${blankCheck.description}>\` renders a blank loading state on a UI boundary.`,
            fix: "Replace the blank fallback with a loading skeleton or placeholder UI (e.g. `fallback={<Skeleton />}`) to avoid a blank flash while content suspends.",
            docsUrl: UX_007_DOCS_URL,
          });
        },
      });
    }

    return violations;
  },
};
