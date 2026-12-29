import path from "node:path";
import {
  getAstCache,
  getCalleeName,
  getPropertyName,
  hasRuntimeImport,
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

const SEC_006_CODE = "SEC-006";
const SEC_006_DOCS_URL = formatRuleDocsUrl(SEC_006_CODE);

const REQUEST_SCHEMA_NAME_PATTERN = /(?:Request|Body|Query|Params)Schema$/;
const EXCLUDED_SCHEMA_NAME_PATTERN = /Webhook|Callback|OAuth|Response/i;

export const SEC_006_REMEDIATION =
  "Use `z.strictObject({...})` or chain `.strict()` on exported request boundary schemas (and avoid `.passthrough()`) so unexpected properties are rejected at the API boundary.";

interface ZodImportBindings {
  readonly namespaces: ReadonlySet<string>;
  readonly objectFns: ReadonlySet<string>;
  readonly strictObjectFns: ReadonlySet<string>;
}

interface SchemaChainInspection {
  readonly isZodObjectChain: boolean;
  readonly isStrictObjectRoot: boolean;
  readonly hasStrict: boolean;
  readonly hasPassthrough: boolean;
}

function collectZodBindings(parsed: ParsedFile): ZodImportBindings {
  const namespaces = new Set<string>();
  const objectFns = new Set<string>();
  const strictObjectFns = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    const isZodSource =
      binding.source === "zod" || binding.source.startsWith("zod/");
    if (!isZodSource) {
      continue;
    }
    if (
      binding.importedName === "z" ||
      binding.importedName === "*" ||
      binding.importedName === "default"
    ) {
      namespaces.add(binding.localName);
    } else if (binding.importedName === "object") {
      objectFns.add(binding.localName);
    } else if (binding.importedName === "strictObject") {
      strictObjectFns.add(binding.localName);
    }
  }

  return { namespaces, objectFns, strictObjectFns };
}

function inspectZodSchemaChain(
  initNode: unknown,
  bindings: ZodImportBindings,
): SchemaChainInspection {
  let current = unwrapExpression(initNode);
  let hasStrict = false;
  let hasPassthrough = false;

  while (current !== undefined && current.type === "CallExpression") {
    const callee = unwrapExpression(current["callee"]);
    if (callee === undefined) {
      break;
    }

    if (callee.type === "Identifier" && typeof callee["name"] === "string") {
      const fnName = callee["name"];
      if (bindings.strictObjectFns.has(fnName)) {
        return {
          isZodObjectChain: true,
          isStrictObjectRoot: true,
          hasStrict: true,
          hasPassthrough,
        };
      }
      if (bindings.objectFns.has(fnName)) {
        return {
          isZodObjectChain: true,
          isStrictObjectRoot: false,
          hasStrict,
          hasPassthrough,
        };
      }
      break;
    }

    if (callee.type === "MemberExpression") {
      const propName =
        callee["computed"] === true
          ? undefined
          : getPropertyName(callee["property"]);
      const objectNode = unwrapExpression(callee["object"]);

      if (
        objectNode !== undefined &&
        objectNode.type === "Identifier" &&
        typeof objectNode["name"] === "string" &&
        bindings.namespaces.has(objectNode["name"])
      ) {
        if (propName === "strictObject") {
          return {
            isZodObjectChain: true,
            isStrictObjectRoot: true,
            hasStrict: true,
            hasPassthrough,
          };
        }
        if (propName === "object") {
          return {
            isZodObjectChain: true,
            isStrictObjectRoot: false,
            hasStrict,
            hasPassthrough,
          };
        }
        break;
      }

      if (propName === "strict") {
        hasStrict = true;
      } else if (propName === "passthrough") {
        hasPassthrough = true;
      }

      current = objectNode;
      continue;
    }

    const calleeName = getCalleeName(current);
    if (calleeName === undefined) {
      break;
    }
    break;
  }

  return {
    isZodObjectChain: false,
    isStrictObjectRoot: false,
    hasStrict,
    hasPassthrough,
  };
}

function isTargetRequestSchemaName(name: string): boolean {
  return (
    REQUEST_SCHEMA_NAME_PATTERN.test(name) &&
    !EXCLUDED_SCHEMA_NAME_PATTERN.test(name)
  );
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: RuleContext["severity"],
): readonly Violation[] {
  if (!hasRuntimeImport(parsed, ["zod"])) {
    return [];
  }

  const bindings = collectZodBindings(parsed);
  if (
    bindings.namespaces.size === 0 &&
    bindings.objectFns.size === 0 &&
    bindings.strictObjectFns.size === 0
  ) {
    return [];
  }

  const topLevelDeclarators = new Map<string, AstNode>();
  const exportedDeclarators: Array<{ name: string; node: AstNode }> = [];
  const seenOffsets = new Set<number>();

  for (const stmt of parsed.program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    if (stmt.type === "VariableDeclaration") {
      const declarations = stmt["declarations"];
      if (!Array.isArray(declarations)) {
        continue;
      }
      for (const decl of declarations) {
        if (!isAstNode(decl) || decl.type !== "VariableDeclarator") {
          continue;
        }
        const id = decl["id"];
        if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
          topLevelDeclarators.set(id["name"], decl);
        }
      }
    }
  }

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "ExportNamedDeclaration") {
        return;
      }
      const declaration = node["declaration"];
      if (isAstNode(declaration) && declaration.type === "VariableDeclaration") {
        const declarations = declaration["declarations"];
        if (Array.isArray(declarations)) {
          for (const decl of declarations) {
            if (!isAstNode(decl) || decl.type !== "VariableDeclarator") {
              continue;
            }
            const id = decl["id"];
            if (
              isAstNode(id) &&
              id.type === "Identifier" &&
              typeof id["name"] === "string"
            ) {
              const offset = typeof decl.start === "number" ? decl.start : 0;
              if (!seenOffsets.has(offset)) {
                seenOffsets.add(offset);
                exportedDeclarators.push({ name: id["name"], node: decl });
              }
            }
          }
        }
      }

      const specifiers = node["specifiers"];
      if (node["source"] === null || node["source"] === undefined) {
        if (Array.isArray(specifiers)) {
          for (const spec of specifiers) {
            if (!isAstNode(spec) || spec.type !== "ExportSpecifier") {
              continue;
            }
            const localName = getPropertyName(spec["local"]);
            const exportedName = getPropertyName(spec["exported"]) ?? localName;
            if (localName === undefined || exportedName === undefined) {
              continue;
            }
            const decl = topLevelDeclarators.get(localName);
            if (decl !== undefined) {
              const offset = typeof decl.start === "number" ? decl.start : 0;
              if (!seenOffsets.has(offset)) {
                seenOffsets.add(offset);
                exportedDeclarators.push({ name: exportedName, node: decl });
              }
            }
          }
        }
      }
    },
  });

  const violations: Violation[] = [];
  for (const { name, node: decl } of exportedDeclarators) {
    if (!isTargetRequestSchemaName(name)) {
      continue;
    }
    const inspection = inspectZodSchemaChain(decl["init"], bindings);
    if (!inspection.isZodObjectChain) {
      continue;
    }
    if (inspection.hasPassthrough) {
      const offset = typeof decl.start === "number" ? decl.start : 0;
      violations.push({
        code: SEC_006_CODE,
        severity,
        file: relPath,
        line: lineNumberFromOffset(parsed.lineStarts, offset),
        message: `Exported request schema \`${name}\` calls \`.passthrough()\`, allowing unknown properties through the boundary.`,
        fix: SEC_006_REMEDIATION,
        docsUrl: SEC_006_DOCS_URL,
      });
      continue;
    }
    if (!inspection.isStrictObjectRoot && !inspection.hasStrict) {
      const offset = typeof decl.start === "number" ? decl.start : 0;
      violations.push({
        code: SEC_006_CODE,
        severity,
        file: relPath,
        line: lineNumberFromOffset(parsed.lineStarts, offset),
        message: `Exported request schema \`${name}\` uses \`z.object(...)\` without \`.strict()\` or \`z.strictObject(...)\`.`,
        fix: SEC_006_REMEDIATION,
        docsUrl: SEC_006_DOCS_URL,
      });
    }
  }

  return violations;
}

export const secStrictZodRequestsRule: Rule = {
  code: SEC_006_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require strict Zod request boundary schemas",
  description:
    "Opt-in BOPLA guard (`security.requireStrictZodRequests: true`) that flags exported Zod request boundary schemas (`*RequestSchema`, `*BodySchema`, `*QuerySchema`, `*ParamsSchema`, excluding `*Webhook*`, `*Callback*`, `*OAuth*`, `*Response*`) built with `z.object(...)` unless `.strict()` or `z.strictObject(...)` is used without `.passthrough()`.",
  remediation: SEC_006_REMEDIATION,
  configKeys: [
    "security.requireStrictZodRequests",
    "tiers.static",
    "rules.SEC-006",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      'import { z } from "zod";',
      "",
      "export const CreateUserRequestSchema = z.object({",
      "  email: z.string().email(),",
      "  name: z.string(),",
      "});",
    ].join("\n"),
    good: [
      'import { z } from "zod";',
      "",
      "export const CreateUserRequestSchema = z.strictObject({",
      "  email: z.string().email(),",
      "  name: z.string(),",
      "});",
    ].join("\n"),
  },
  docsUrl: SEC_006_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    if (context.config.security?.requireStrictZodRequests !== true) {
      return [];
    }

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
