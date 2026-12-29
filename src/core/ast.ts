import { readFileSync } from "node:fs";
import path from "node:path";
import { parseSync, type Comment, type Program } from "oxc-parser";
import type { RuleContext } from "./types.ts";

export type AstNode = Record<string, unknown> & {
  readonly type: string;
  readonly start?: number;
  readonly end?: number;
};

export interface ImportBinding {
  readonly source: string;
  readonly importedName: string;
  readonly localName: string;
  readonly isTypeOnly: boolean;
  readonly start: number;
}

export interface ParsedFile {
  readonly filePath: string;
  readonly source: string;
  readonly program: Program;
  readonly comments: readonly Comment[];
  readonly lineStarts: readonly number[];
  readonly imports: readonly ImportBinding[];
  readonly importSources: ReadonlySet<string>;
  readonly requireSources: ReadonlySet<string>;
}

export interface AstWalkCallbacks {
  readonly enter?: (node: AstNode, ancestors: readonly AstNode[]) => boolean | void;
  readonly leave?: (node: AstNode, ancestors: readonly AstNode[]) => void;
}

const SKIP_CHILD_KEYS = new Set([
  "type",
  "start",
  "end",
  "range",
  "loc",
  "raw",
  "regex",
  "bigint",
]);

export function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)["type"] === "string"
  );
}

export function computeLineStarts(source: string): readonly number[] {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function lineNumberFromOffset(
  sourceOrLineStarts: string | readonly number[],
  offset: number,
): number {
  const lineStarts =
    typeof sourceOrLineStarts === "string"
      ? computeLineStarts(sourceOrLineStarts)
      : sourceOrLineStarts;
  if (lineStarts.length === 0 || offset <= 0) {
    return 1;
  }

  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(1, high + 1);
}

export function walkAst(root: unknown, callbacks: AstWalkCallbacks): void {
  const ancestors: AstNode[] = [];

  function visit(value: unknown): void {
    if (!isAstNode(value)) {
      return;
    }
    const shouldDescend = callbacks.enter?.(value, ancestors);
    if (shouldDescend !== false) {
      ancestors.push(value);
      for (const [key, child] of Object.entries(value)) {
        if (SKIP_CHILD_KEYS.has(key) || child === null || child === undefined) {
          continue;
        }
        if (Array.isArray(child)) {
          for (const item of child) {
            if (isAstNode(item)) {
              visit(item);
            }
          }
        } else if (isAstNode(child)) {
          visit(child);
        }
      }
      ancestors.pop();
    }
    callbacks.leave?.(value, ancestors);
  }

  visit(root);
}

export function unwrapExpression(node: unknown): AstNode | undefined {
  let current = isAstNode(node) ? node : undefined;
  while (current !== undefined) {
    if (
      current.type === "ParenthesizedExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ChainExpression"
    ) {
      const inner = current["expression"];
      current = isAstNode(inner) ? inner : undefined;
      continue;
    }
    break;
  }
  return current;
}

export function getStringLiteralValue(node: unknown): string | undefined {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Literal" && typeof expr["value"] === "string") {
    return expr["value"];
  }
  if (expr.type === "TemplateLiteral") {
    const expressions = expr["expressions"];
    const quasis = expr["quasis"];
    if (
      Array.isArray(expressions) &&
      expressions.length === 0 &&
      Array.isArray(quasis) &&
      quasis.length === 1 &&
      isAstNode(quasis[0])
    ) {
      const val = quasis[0]["value"];
      if (typeof val === "object" && val !== null) {
        const cooked = (val as Record<string, unknown>)["cooked"];
        if (typeof cooked === "string") {
          return cooked;
        }
        const raw = (val as Record<string, unknown>)["raw"];
        if (typeof raw === "string") {
          return raw;
        }
      }
    }
  }
  return undefined;
}

export function getNumericLiteralValue(node: unknown): number | undefined {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Literal" && typeof expr["value"] === "number") {
    return expr["value"];
  }
  if (expr.type === "Identifier" && expr["name"] === "Infinity") {
    return Number.POSITIVE_INFINITY;
  }
  if (expr.type === "UnaryExpression") {
    const op = expr["operator"];
    const inner = getNumericLiteralValue(expr["argument"]);
    if (inner !== undefined) {
      if (op === "-") {
        return -inner;
      }
      if (op === "+") {
        return inner;
      }
    }
  }
  return undefined;
}

export function getBooleanLiteralValue(node: unknown): boolean | undefined {
  const expr = unwrapExpression(node);
  if (expr !== undefined && expr.type === "Literal" && typeof expr["value"] === "boolean") {
    return expr["value"];
  }
  return undefined;
}

export function getPropertyName(node: unknown): string | undefined {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return expr["name"];
  }
  if (expr.type === "PrivateIdentifier" && typeof expr["name"] === "string") {
    return `#${expr["name"]}`;
  }
  return getStringLiteralValue(expr);
}

export function getObjectProperty(
  objNode: unknown,
  propName: string,
): AstNode | undefined {
  const expr = unwrapExpression(objNode);
  if (expr === undefined || expr.type !== "ObjectExpression") {
    return undefined;
  }
  const properties = expr["properties"];
  if (!Array.isArray(properties)) {
    return undefined;
  }
  for (const prop of properties) {
    if (!isAstNode(prop) || prop.type !== "Property") {
      continue;
    }
    if (prop["computed"] === true) {
      const computedName = getStringLiteralValue(prop["key"]);
      if (computedName === propName) {
        return prop;
      }
      continue;
    }
    if (getPropertyName(prop["key"]) === propName) {
      return prop;
    }
  }
  return undefined;
}

export function hasSpreadElement(objNode: unknown): boolean {
  const expr = unwrapExpression(objNode);
  if (expr === undefined || expr.type !== "ObjectExpression") {
    return false;
  }
  const properties = expr["properties"];
  if (!Array.isArray(properties)) {
    return false;
  }
  return properties.some((prop) => isAstNode(prop) && prop.type === "SpreadElement");
}

export function getMemberChain(node: unknown): readonly string[] | undefined {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return [expr["name"]];
  }
  if (expr.type === "ThisExpression") {
    return ["this"];
  }
  if (expr.type === "MemberExpression") {
    const objectChain = getMemberChain(expr["object"]);
    if (objectChain === undefined) {
      return undefined;
    }
    const propName =
      expr["computed"] === true
        ? getStringLiteralValue(expr["property"])
        : getPropertyName(expr["property"]);
    if (propName === undefined) {
      return undefined;
    }
    return [...objectChain, propName];
  }
  return undefined;
}

export function getCalleeName(callOrNewNode: unknown): string | undefined {
  const expr = unwrapExpression(callOrNewNode);
  if (
    expr === undefined ||
    (expr.type !== "CallExpression" && expr.type !== "NewExpression")
  ) {
    return undefined;
  }
  const chain = getMemberChain(expr["callee"]);
  return chain !== undefined ? chain.join(".") : undefined;
}

export function isFunctionNode(node: AstNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

export function isLoopNode(node: AstNode): boolean {
  return (
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "WhileStatement" ||
    node.type === "DoWhileStatement"
  );
}

export function getSourceSlice(parsed: ParsedFile, node: AstNode): string {
  const start = typeof node.start === "number" ? node.start : 0;
  const end = typeof node.end === "number" ? node.end : start;
  return parsed.source.slice(start, end);
}

function detectParserLang(filename: string): "js" | "jsx" | "ts" | "tsx" {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".tsx") {
    return "tsx";
  }
  if (ext === ".jsx") {
    return "jsx";
  }
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") {
    return "ts";
  }
  return "js";
}

function indexImports(program: Program): {
  readonly imports: readonly ImportBinding[];
  readonly importSources: ReadonlySet<string>;
  readonly requireSources: ReadonlySet<string>;
} {
  const imports: ImportBinding[] = [];
  const importSources = new Set<string>();
  const requireSources = new Set<string>();

  for (const stmt of program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    const node = stmt;
    if (node.type === "ImportDeclaration") {
      const source = getStringLiteralValue(node["source"]);
      if (source === undefined) {
        continue;
      }
      const declIsTypeOnly = node["importKind"] === "type";
      const specifiers = node["specifiers"];
      const start = typeof node.start === "number" ? node.start : 0;
      let hasRuntimeSpecifier = !declIsTypeOnly;

      if (Array.isArray(specifiers) && specifiers.length > 0) {
        hasRuntimeSpecifier = false;
        for (const spec of specifiers) {
          if (!isAstNode(spec)) {
            continue;
          }
          const localNode = spec["local"];
          const localName =
            isAstNode(localNode) && typeof localNode["name"] === "string"
              ? localNode["name"]
              : undefined;
          if (localName === undefined) {
            continue;
          }
          const isTypeOnly = declIsTypeOnly || spec["importKind"] === "type";
          if (!isTypeOnly) {
            hasRuntimeSpecifier = true;
          }
          let importedName = "*";
          if (spec.type === "ImportDefaultSpecifier") {
            importedName = "default";
          } else if (spec.type === "ImportNamespaceSpecifier") {
            importedName = "*";
          } else if (spec.type === "ImportSpecifier") {
            importedName = getPropertyName(spec["imported"]) ?? localName;
          }
          imports.push({
            source,
            importedName,
            localName,
            isTypeOnly,
            start,
          });
        }
      }

      if (hasRuntimeSpecifier) {
        importSources.add(source);
      }
    }
  }

  // Also index CommonJS require("...") calls and destructured bindings.
  walkAst(program, {
    enter(node) {
      if (node.type === "VariableDeclarator") {
        const init = unwrapExpression(node["init"]);
        if (init === undefined || init.type !== "CallExpression") {
          return;
        }
        if (getCalleeName(init) !== "require") {
          return;
        }
        const args = init["arguments"];
        if (!Array.isArray(args) || args.length === 0) {
          return;
        }
        const source = getStringLiteralValue(args[0]);
        if (source === undefined) {
          return;
        }
        requireSources.add(source);
        importSources.add(source);
        const start = typeof node.start === "number" ? node.start : 0;
        const id = node["id"];
        if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
          imports.push({
            source,
            importedName: "default",
            localName: id["name"],
            isTypeOnly: false,
            start,
          });
        } else if (isAstNode(id) && id.type === "ObjectPattern") {
          const props = id["properties"];
          if (Array.isArray(props)) {
            for (const prop of props) {
              if (!isAstNode(prop) || prop.type !== "Property") {
                continue;
              }
              const importedName = getPropertyName(prop["key"]);
              const valueNode = prop["value"];
              const localName =
                isAstNode(valueNode) &&
                valueNode.type === "Identifier" &&
                typeof valueNode["name"] === "string"
                  ? valueNode["name"]
                  : importedName;
              if (importedName !== undefined && localName !== undefined) {
                imports.push({
                  source,
                  importedName,
                  localName,
                  isTypeOnly: false,
                  start,
                });
              }
            }
          }
        }
      } else if (node.type === "CallExpression" && getCalleeName(node) === "require") {
        const args = node["arguments"];
        if (Array.isArray(args) && args.length > 0) {
          const source = getStringLiteralValue(args[0]);
          if (source !== undefined) {
            requireSources.add(source);
            importSources.add(source);
          }
        }
      }
    },
  });

  return { imports, importSources, requireSources };
}

export function parseSource(
  filename: string,
  source: string,
): ParsedFile | null {
  const initialLang = detectParserLang(filename);
  const tryParse = (lang: "js" | "jsx" | "ts" | "tsx") => {
    try {
      const result = parseSync(filename, source, {
        lang,
        sourceType: "unambiguous",
        preserveParens: false,
      });
      if (result.errors.length > 0) {
        return null;
      }
      return result;
    } catch {
      return null;
    }
  };

  let parsed = tryParse(initialLang);
  if (parsed === null && initialLang === "js") {
    parsed = tryParse("jsx");
  }
  if (parsed === null) {
    return null;
  }

  const lineStarts = computeLineStarts(source);
  const { imports, importSources, requireSources } = indexImports(parsed.program);

  return {
    filePath: filename,
    source,
    program: parsed.program,
    comments: parsed.comments,
    lineStarts,
    imports,
    importSources,
    requireSources,
  };
}

export function matchesPackageSpecifier(
  importedSource: string,
  packageName: string,
): boolean {
  return (
    importedSource === packageName ||
    importedSource.startsWith(`${packageName}/`)
  );
}

export function hasRuntimeImport(
  parsed: ParsedFile,
  packageNames: readonly string[],
): boolean {
  for (const source of parsed.importSources) {
    for (const pkg of packageNames) {
      if (matchesPackageSpecifier(source, pkg)) {
        return true;
      }
    }
  }
  return false;
}

export function getImportedLocalNames(
  parsed: ParsedFile,
  packageNames: readonly string[],
  importedName?: string,
): ReadonlySet<string> {
  const locals = new Set<string>();
  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    const sourceMatches = packageNames.some((pkg) =>
      matchesPackageSpecifier(binding.source, pkg),
    );
    if (!sourceMatches) {
      continue;
    }
    if (importedName !== undefined && binding.importedName !== importedName) {
      continue;
    }
    locals.add(binding.localName);
  }
  return locals;
}

export class AstCache {
  readonly #files = new Map<string, ParsedFile | null>();

  parseFile(absPath: string, relPath?: string): ParsedFile | null {
    const cacheKey = absPath;
    if (this.#files.has(cacheKey)) {
      return this.#files.get(cacheKey) ?? null;
    }

    let source: string;
    try {
      source = readFileSync(absPath, "utf8");
    } catch {
      this.#files.set(cacheKey, null);
      return null;
    }

    const parsed = parseSource(relPath ?? absPath, source);
    this.#files.set(cacheKey, parsed);
    return parsed;
  }

  parseSource(key: string, source: string): ParsedFile | null {
    if (this.#files.has(key)) {
      return this.#files.get(key) ?? null;
    }
    const parsed = parseSource(key, source);
    this.#files.set(key, parsed);
    return parsed;
  }
}

const CONTEXT_AST_CACHE = new WeakMap<object, AstCache>();

export function attachAstCache(context: RuleContext, cache: AstCache): void {
  CONTEXT_AST_CACHE.set(context, cache);
}

export function getAstCache(context: RuleContext): AstCache {
  const existing = CONTEXT_AST_CACHE.get(context);
  if (existing !== undefined) {
    return existing;
  }
  const created = new AstCache();
  CONTEXT_AST_CACHE.set(context, created);
  return created;
}
