import path from "node:path";
import {
  getAstCache,
  getCalleeName,
  getMemberChain,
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

const RULE_CODE = "PERF-005";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const CACHE_FIELD_NAME_PATTERN = /(?:cache|memo|seen)$/i;
const MODULE_EXEMPT_FN_PATTERN = /^(?:register|init|setup|define)/i;
const CLASS_EXEMPT_METHOD_PATTERN = /^register/i;

export const PERF_005_REMEDIATION =
  "Bound in-memory `Map`/`Set` caches with a maximum size check (`cache.size`) and eviction (`.delete(...)`, `.clear()`, or an LRU cache) or switch to `WeakMap`/`WeakSet` when keys are objects.";

function getMapOrSetKind(initNode: unknown): "Map" | "Set" | undefined {
  const expr = unwrapExpression(initNode);
  if (expr === undefined || expr.type !== "NewExpression") {
    return undefined;
  }
  const callee = getCalleeName(expr);
  if (callee === "Map" || callee === "globalThis.Map") {
    return "Map";
  }
  if (callee === "Set" || callee === "globalThis.Set") {
    return "Set";
  }
  return undefined;
}

function patternDeclaresName(pattern: unknown, targetName: string): boolean {
  if (!isAstNode(pattern)) {
    return false;
  }
  if (pattern.type === "Identifier") {
    return pattern["name"] === targetName;
  }
  if (pattern.type === "AssignmentPattern") {
    return patternDeclaresName(pattern["left"], targetName);
  }
  if (pattern.type === "RestElement") {
    return patternDeclaresName(pattern["argument"], targetName);
  }
  if (pattern.type === "ArrayPattern") {
    const elements = pattern["elements"];
    return (
      Array.isArray(elements) &&
      elements.some((el) => patternDeclaresName(el, targetName))
    );
  }
  if (pattern.type === "ObjectPattern") {
    const props = pattern["properties"];
    if (!Array.isArray(props)) {
      return false;
    }
    for (const prop of props) {
      if (!isAstNode(prop)) {
        continue;
      }
      if (
        prop.type === "RestElement" &&
        patternDeclaresName(prop["argument"], targetName)
      ) {
        return true;
      }
      if (
        prop.type === "Property" &&
        patternDeclaresName(prop["value"], targetName)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isNameShadowedInAncestors(
  name: string,
  ancestors: readonly AstNode[],
): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc === undefined) {
      continue;
    }
    if (isFunctionNode(anc)) {
      const params = anc["params"];
      if (
        Array.isArray(params) &&
        params.some((param) => patternDeclaresName(param, name))
      ) {
        return true;
      }
      if (anc.type === "FunctionExpression") {
        const id = anc["id"];
        if (isAstNode(id) && id.type === "Identifier" && id["name"] === name) {
          return true;
        }
      }
    } else if (anc.type === "BlockStatement") {
      const body = anc["body"];
      if (Array.isArray(body)) {
        for (const stmt of body) {
          if (!isAstNode(stmt) || stmt.type !== "VariableDeclaration") {
            continue;
          }
          const decls = stmt["declarations"];
          if (
            Array.isArray(decls) &&
            decls.some(
              (decl) =>
                isAstNode(decl) && patternDeclaresName(decl["id"], name),
            )
          ) {
            return true;
          }
        }
      }
    } else if (anc.type === "CatchClause") {
      if (patternDeclaresName(anc["param"], name)) {
        return true;
      }
    }
  }
  return false;
}

function getFunctionNameFromAncestors(
  fnNode: AstNode,
  fnIndex: number,
  ancestors: readonly AstNode[],
): string | undefined {
  const id = fnNode["id"];
  if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
    return id["name"];
  }
  const parent = fnIndex > 0 ? ancestors[fnIndex - 1] : undefined;
  if (parent === undefined) {
    return undefined;
  }
  if (parent.type === "VariableDeclarator" && parent["init"] === fnNode) {
    const varId = parent["id"];
    if (
      isAstNode(varId) &&
      varId.type === "Identifier" &&
      typeof varId["name"] === "string"
    ) {
      return varId["name"];
    }
  }
  if (
    (parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition" ||
      parent.type === "Property") &&
    parent["value"] === fnNode
  ) {
    return getPropertyName(parent["key"]);
  }
  if (parent.type === "AssignmentExpression" && parent["right"] === fnNode) {
    const chain = getMemberChain(parent["left"]);
    if (chain !== undefined && chain.length > 0) {
      return chain[chain.length - 1];
    }
  }
  return undefined;
}

function isRuntimeModuleMutation(ancestors: readonly AstNode[]): boolean {
  let foundFunction = false;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc === undefined || !isFunctionNode(anc)) {
      continue;
    }
    foundFunction = true;
    const fnName = getFunctionNameFromAncestors(anc, i, ancestors);
    if (fnName !== undefined) {
      return !MODULE_EXEMPT_FN_PATTERN.test(fnName);
    }
  }
  return foundFunction;
}

interface ModuleCollectionInfo {
  readonly name: string;
  readonly kind: "Map" | "Set";
  readonly line: number;
  mutatedInRuntimeFn: boolean;
  hasSizeCheck: boolean;
  hasEviction: boolean;
}

function collectModuleScopeCollections(
  parsed: ParsedFile,
): Map<string, ModuleCollectionInfo> {
  const collections = new Map<string, ModuleCollectionInfo>();

  const inspectVarDecl = (declNode: AstNode) => {
    const declarators = declNode["declarations"];
    if (!Array.isArray(declarators)) {
      return;
    }
    for (const item of declarators) {
      if (!isAstNode(item) || item.type !== "VariableDeclarator") {
        continue;
      }
      const id = item["id"];
      if (
        !isAstNode(id) ||
        id.type !== "Identifier" ||
        typeof id["name"] !== "string"
      ) {
        continue;
      }
      const kind = getMapOrSetKind(item["init"]);
      if (kind === undefined) {
        continue;
      }
      const offset = typeof item.start === "number" ? item.start : 0;
      collections.set(id["name"], {
        name: id["name"],
        kind,
        line: lineNumberFromOffset(parsed.lineStarts, offset),
        mutatedInRuntimeFn: false,
        hasSizeCheck: false,
        hasEviction: false,
      });
    }
  };

  for (const stmt of parsed.program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    if (stmt.type === "VariableDeclaration") {
      inspectVarDecl(stmt);
    } else if (stmt.type === "ExportNamedDeclaration") {
      const decl = stmt["declaration"];
      if (isAstNode(decl) && decl.type === "VariableDeclaration") {
        inspectVarDecl(decl);
      }
    }
  }

  return collections;
}

interface ClassFieldCollectionInfo {
  readonly fieldName: string;
  readonly kind: "Map" | "Set";
  readonly isStatic: boolean;
  readonly isPrivate: boolean;
  readonly line: number;
  mutatedInMethod: boolean;
  hasSizeCheck: boolean;
  hasEviction: boolean;
}

function checkClassFields(
  classNode: AstNode,
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  violations: Violation[],
): void {
  const classBody = classNode["body"];
  if (!isAstNode(classBody) || !Array.isArray(classBody["body"])) {
    return;
  }

  const classId = classNode["id"];
  const className =
    isAstNode(classId) &&
    classId.type === "Identifier" &&
    typeof classId["name"] === "string"
      ? classId["name"]
      : undefined;

  const fields = new Map<string, ClassFieldCollectionInfo>();

  for (const member of classBody["body"]) {
    if (!isAstNode(member) || member.type !== "PropertyDefinition") {
      continue;
    }
    if (member["computed"] === true) {
      continue;
    }
    const fieldName = getPropertyName(member["key"]);
    if (fieldName === undefined) {
      continue;
    }
    const bareName = fieldName.startsWith("#") ? fieldName.slice(1) : fieldName;
    if (!CACHE_FIELD_NAME_PATTERN.test(bareName)) {
      continue;
    }
    const kind = getMapOrSetKind(member["value"]);
    if (kind === undefined) {
      continue;
    }
    const offset = typeof member.start === "number" ? member.start : 0;
    fields.set(fieldName, {
      fieldName,
      kind,
      isStatic: member["static"] === true,
      isPrivate: fieldName.startsWith("#"),
      line: lineNumberFromOffset(parsed.lineStarts, offset),
      mutatedInMethod: false,
      hasSizeCheck: false,
      hasEviction: false,
    });
  }

  if (fields.size === 0) {
    return;
  }

  const matchFieldChain = (
    chain: readonly string[],
  ): { readonly info: ClassFieldCollectionInfo; readonly memberProp: string } | undefined => {
    if (chain.length !== 3) {
      return undefined;
    }
    const [receiver, field, prop] = chain;
    if (receiver === undefined || field === undefined || prop === undefined) {
      return undefined;
    }
    const info = fields.get(field);
    if (info === undefined) {
      return undefined;
    }
    if (receiver === "this") {
      return { info, memberProp: prop };
    }
    if (info.isStatic && className !== undefined && receiver === className) {
      return { info, memberProp: prop };
    }
    return undefined;
  };

  const isExemptClassContext = (ancestors: readonly AstNode[]): boolean => {
    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      const anc = ancestors[i];
      if (anc === undefined) {
        continue;
      }
      if (anc === classNode) {
        return true;
      }
      if (anc.type === "MethodDefinition") {
        if (anc["kind"] === "constructor") {
          return true;
        }
        const methodName = getPropertyName(anc["key"]);
        if (
          methodName !== undefined &&
          CLASS_EXEMPT_METHOD_PATTERN.test(methodName)
        ) {
          return true;
        }
        return false;
      }
      if (anc.type === "PropertyDefinition") {
        const propName = getPropertyName(anc["key"]);
        if (
          propName !== undefined &&
          CLASS_EXEMPT_METHOD_PATTERN.test(propName)
        ) {
          return true;
        }
        return false;
      }
    }
    return true;
  };

  walkAst(classBody, {
    enter(node, ancestors) {
      if (
        node !== classBody &&
        (node.type === "ClassDeclaration" || node.type === "ClassExpression")
      ) {
        return false;
      }

      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain === undefined) {
          return;
        }
        const matched = matchFieldChain(chain);
        if (matched === undefined) {
          return;
        }
        const { info, memberProp } = matched;
        if (memberProp === "delete" || memberProp === "clear") {
          info.hasEviction = true;
        } else if (
          (info.kind === "Map" && memberProp === "set") ||
          (info.kind === "Set" && memberProp === "add")
        ) {
          if (!isExemptClassContext(ancestors)) {
            info.mutatedInMethod = true;
          }
        }
        return;
      }

      if (node.type === "MemberExpression") {
        const chain = getMemberChain(node);
        if (chain === undefined) {
          return;
        }
        const matched = matchFieldChain(chain);
        if (matched !== undefined && matched.memberProp === "size") {
          matched.info.hasSizeCheck = true;
        }
      }
    },
  });

  // For public fields, also recognize same-file size/eviction checks on instances.
  const publicUnbounded = [...fields.values()].filter(
    (f) => !f.isPrivate && f.mutatedInMethod && !f.hasSizeCheck && !f.hasEviction,
  );
  if (publicUnbounded.length > 0) {
    const publicByName = new Map(
      publicUnbounded.map((info) => [info.fieldName, info]),
    );
    walkAst(parsed.program, {
      enter(node) {
        if (node.type === "CallExpression") {
          const chain = getMemberChain(node["callee"]);
          if (chain !== undefined && chain.length >= 3) {
            const prop = chain[chain.length - 1];
            const field = chain[chain.length - 2];
            if (
              field !== undefined &&
              (prop === "delete" || prop === "clear")
            ) {
              const info = publicByName.get(field);
              if (info !== undefined) {
                info.hasEviction = true;
              }
            }
          }
        } else if (node.type === "MemberExpression") {
          const chain = getMemberChain(node);
          if (chain !== undefined && chain.length >= 3) {
            const prop = chain[chain.length - 1];
            const field = chain[chain.length - 2];
            if (field !== undefined && prop === "size") {
              const info = publicByName.get(field);
              if (info !== undefined) {
                info.hasSizeCheck = true;
              }
            }
          }
        }
      },
    });
  }

  for (const info of fields.values()) {
    if (info.mutatedInMethod && !info.hasSizeCheck && !info.hasEviction) {
      const ownerLabel = className !== undefined ? `${className}.${info.fieldName}` : info.fieldName;
      violations.push({
        code: RULE_CODE,
        severity,
        file: relPath,
        line: info.line,
        message: `Unbounded in-memory \`${info.kind}\` cache field \`${ownerLabel}\` grows inside class methods without any \`.size\` check, \`.delete()\`, or \`.clear()\`.`,
        fix: `Enforce a maximum size bound on \`${info.fieldName}\` (check \`.size\` and evict entries with \`.delete()\`/\`.clear()\` or use a bounded LRU cache).`,
        docsUrl: DOCS_URL,
      });
    }
  }
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];

  // Pattern (a): module-scope Map/Set collections.
  const moduleCollections = collectModuleScopeCollections(parsed);
  if (moduleCollections.size > 0) {
    walkAst(parsed.program, {
      enter(node, ancestors) {
        if (node.type === "CallExpression") {
          const callee = unwrapExpression(node["callee"]);
          if (callee === undefined || callee.type !== "MemberExpression") {
            return;
          }
          const obj = unwrapExpression(callee["object"]);
          if (
            obj === undefined ||
            obj.type !== "Identifier" ||
            typeof obj["name"] !== "string"
          ) {
            return;
          }
          const info = moduleCollections.get(obj["name"]);
          if (info === undefined) {
            return;
          }
          if (isNameShadowedInAncestors(info.name, ancestors)) {
            return;
          }
          const method =
            callee["computed"] === true
              ? getStringLiteralValue(callee["property"])
              : getPropertyName(callee["property"]);
          if (method === "delete" || method === "clear") {
            info.hasEviction = true;
          } else if (
            (info.kind === "Map" && method === "set") ||
            (info.kind === "Set" && method === "add")
          ) {
            if (isRuntimeModuleMutation(ancestors)) {
              info.mutatedInRuntimeFn = true;
            }
          }
          return;
        }

        if (node.type === "MemberExpression") {
          const obj = unwrapExpression(node["object"]);
          if (
            obj === undefined ||
            obj.type !== "Identifier" ||
            typeof obj["name"] !== "string"
          ) {
            return;
          }
          const info = moduleCollections.get(obj["name"]);
          if (info === undefined) {
            return;
          }
          if (isNameShadowedInAncestors(info.name, ancestors)) {
            return;
          }
          const prop =
            node["computed"] === true
              ? getStringLiteralValue(node["property"])
              : getPropertyName(node["property"]);
          if (prop === "size") {
            info.hasSizeCheck = true;
          }
        }
      },
    });

    for (const info of moduleCollections.values()) {
      if (info.mutatedInRuntimeFn && !info.hasSizeCheck && !info.hasEviction) {
        violations.push({
          code: RULE_CODE,
          severity,
          file: relPath,
          line: info.line,
          message: `Unbounded module-scope \`${info.kind}\` \`${info.name}\` is mutated at runtime without any \`.size\` check, \`.delete()\`, or \`.clear()\`.`,
          fix: `Add an explicit size cap and eviction (\`${info.name}.size\` check with \`${info.name}.delete()\`/\`${info.name}.clear()\`), replace with a bounded LRU cache, or use \`Weak${info.kind}\`.`,
          docsUrl: DOCS_URL,
        });
      }
    }
  }

  // Pattern (b): class cache/memo/seen Map/Set fields.
  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        checkClassFields(node, parsed, relPath, severity, violations);
      }
    },
  });

  violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return violations;
}

export const perfUnboundedCacheRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "warn",
  title: "Bound in-memory `Map`/`Set` caches",
  description:
    "Flags module-scope `Map`/`Set` collections mutated inside runtime functions (outside startup/registration helpers) and `*Cache`/`*Memo`/`*Seen` class fields initialized to `new Map()`/`new Set()` that never check `.size` and never call `.delete()` or `.clear()`.",
  remediation: PERF_005_REMEDIATION,
  configKeys: ["tiers.static", "rules.PERF-005", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      "const responseCache = new Map<string, string>();",
      "",
      "export function cacheResponse(key: string, body: string): void {",
      "  responseCache.set(key, body);",
      "}",
    ].join("\n"),
    good: [
      "const MAX_ENTRIES = 1000;",
      "const responseCache = new Map<string, string>();",
      "",
      "export function cacheResponse(key: string, body: string): void {",
      "  if (responseCache.size >= MAX_ENTRIES) {",
      "    const oldestKey = responseCache.keys().next().value;",
      "    if (oldestKey !== undefined) responseCache.delete(oldestKey);",
      "  }",
      "  responseCache.set(key, body);",
      "}",
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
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
