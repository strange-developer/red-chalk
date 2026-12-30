import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  hasRuntimeImport,
  isAstNode,
  lineNumberFromOffset,
  matchesPackageSpecifier,
  unwrapExpression,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import {
  isNonTestCodeFile,
  resolveSafePathWithinCwd,
  resolveTargetFiles,
  toPosixPath,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const NEST_003_CODE = "NEST-003";
const NEST_003_DOCS_URL = formatRuleDocsUrl(NEST_003_CODE);

const NEST_COMMON_PKG = "@nestjs/common";

export const DEFAULT_GLOBAL_ALLOWED_PATHS = [
  "core",
  "infra",
  "common",
  "config",
  "db",
  "database",
  "redis",
  "telemetry",
] as const;

export const NEST_003_REMEDIATION =
  "Eliminate NestJS `forwardRef()` calls by extracting shared logic into a lower-level service or domain event bus, and restrict `@Global()` modules to foundational infrastructure directories (by default `core`, `infra`, `common`, `config`, `db`, `database`, `redis`, `telemetry`, or configure `nestjs.globalAllowedPaths`).";

interface NestForwardRefGlobalBindings {
  readonly forwardRefLocals: ReadonlySet<string>;
  readonly globalLocals: ReadonlySet<string>;
  readonly namespaceLocals: ReadonlySet<string>;
}

function getNestCommonBindings(parsed: ParsedFile): NestForwardRefGlobalBindings {
  const forwardRefLocals = new Set<string>();
  const globalLocals = new Set<string>();
  const namespaceLocals = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    if (!matchesPackageSpecifier(binding.source, NEST_COMMON_PKG)) {
      continue;
    }
    if (binding.importedName === "forwardRef") {
      forwardRefLocals.add(binding.localName);
    } else if (binding.importedName === "Global") {
      globalLocals.add(binding.localName);
    } else if (
      binding.importedName === "*" ||
      binding.importedName === "default"
    ) {
      namespaceLocals.add(binding.localName);
    }
  }

  return {
    forwardRefLocals,
    globalLocals,
    namespaceLocals,
  };
}

function isNestForwardRefCall(
  callNode: AstNode,
  bindings: NestForwardRefGlobalBindings,
): boolean {
  const chain = getMemberChain(callNode["callee"]);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  if (chain.length === 1) {
    const first = chain[0];
    return first !== undefined && bindings.forwardRefLocals.has(first);
  }
  if (chain.length === 2) {
    const ns = chain[0];
    const prop = chain[1];
    return (
      ns !== undefined &&
      prop === "forwardRef" &&
      bindings.namespaceLocals.has(ns)
    );
  }
  return false;
}

function getDecoratorNodes(node: AstNode): readonly AstNode[] {
  const raw = node["decorators"];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(isAstNode);
}

function isNestGlobalDecorator(
  decoratorNode: AstNode,
  bindings: NestForwardRefGlobalBindings,
): boolean {
  if (decoratorNode.type !== "Decorator") {
    return false;
  }
  const expr = unwrapExpression(decoratorNode["expression"]);
  if (expr === undefined) {
    return false;
  }
  const chain =
    expr.type === "CallExpression"
      ? getMemberChain(expr["callee"])
      : getMemberChain(expr);

  if (chain === undefined || chain.length === 0) {
    return false;
  }
  if (chain.length === 1) {
    const first = chain[0];
    return first !== undefined && bindings.globalLocals.has(first);
  }
  if (chain.length === 2) {
    const ns = chain[0];
    const prop = chain[1];
    return (
      ns !== undefined &&
      prop === "Global" &&
      bindings.namespaceLocals.has(ns)
    );
  }
  return false;
}

function getFileBasenameStem(relPath: string): string {
  const base = path.posix.basename(relPath).toLowerCase();
  const withoutExt = base.replace(/\.(?:[cm]?[tj]sx?)$/, "");
  return withoutExt.replace(/\.module$/, "");
}

function isPathAllowedForGlobal(
  relPath: string,
  allowedPaths: readonly string[],
): boolean {
  const normalizedRel = toPosixPath(relPath);
  const dirPart = path.posix.dirname(normalizedRel);
  const dirSegments =
    dirPart === "."
      ? []
      : dirPart.split("/").filter((segment) => segment.length > 0);
  const fileStem = getFileBasenameStem(normalizedRel);

  for (const rawEntry of allowedPaths) {
    const entry = toPosixPath(rawEntry.trim()).replace(/^\/+|\/+$/g, "");
    if (entry.length === 0) {
      continue;
    }
    if (!entry.includes("/")) {
      const lowerEntry = entry.toLowerCase();
      if (
        dirSegments.some((segment) => segment.toLowerCase() === lowerEntry) ||
        fileStem === lowerEntry
      ) {
        return true;
      }
      continue;
    }
    if (
      normalizedRel === entry ||
      normalizedRel.startsWith(`${entry}/`) ||
      normalizedRel.includes(`/${entry}/`) ||
      normalizedRel.endsWith(`/${entry}`)
    ) {
      return true;
    }
  }

  return false;
}

function scanFileForForwardRefAndGlobal(
  parsed: ParsedFile,
  relPath: string,
  allowedPaths: readonly string[],
  severity: RuleContext["severity"],
  violations: Violation[],
): void {
  if (!hasRuntimeImport(parsed, [NEST_COMMON_PKG])) {
    return;
  }

  const bindings = getNestCommonBindings(parsed);
  if (
    bindings.forwardRefLocals.size === 0 &&
    bindings.globalLocals.size === 0 &&
    bindings.namespaceLocals.size === 0
  ) {
    return;
  }

  const globalAllowed = isPathAllowedForGlobal(relPath, allowedPaths);

  walkAst(parsed.program, {
    enter(node) {
      if (
        node.type === "CallExpression" &&
        (bindings.forwardRefLocals.size > 0 || bindings.namespaceLocals.size > 0) &&
        isNestForwardRefCall(node, bindings)
      ) {
        const start = typeof node.start === "number" ? node.start : 0;
        const line = lineNumberFromOffset(parsed.lineStarts, start);
        violations.push({
          code: NEST_003_CODE,
          severity,
          file: relPath,
          line,
          message:
            "Avoid NestJS `forwardRef()` circular dependency injection.",
          fix: "Break the circular dependency by extracting shared logic into a lower-level service/module or decoupling via domain events instead of `forwardRef()`.",
          docsUrl: NEST_003_DOCS_URL,
        });
        return;
      }

      if (
        !globalAllowed &&
        (node.type === "ClassDeclaration" || node.type === "ClassExpression") &&
        (bindings.globalLocals.size > 0 || bindings.namespaceLocals.size > 0)
      ) {
        const decorators = getDecoratorNodes(node);
        const globalDec = decorators.find((dec) =>
          isNestGlobalDecorator(dec, bindings),
        );
        if (globalDec === undefined) {
          return;
        }

        const idNode = node["id"];
        const className =
          isAstNode(idNode) &&
          idNode.type === "Identifier" &&
          typeof idNode["name"] === "string"
            ? idNode["name"]
            : "(anonymous class)";
        const start =
          typeof globalDec.start === "number"
            ? globalDec.start
            : typeof node.start === "number"
              ? node.start
              : 0;
        const line = lineNumberFromOffset(parsed.lineStarts, start);

        violations.push({
          code: NEST_003_CODE,
          severity,
          file: relPath,
          line,
          message: `NestJS class \`${className}\` uses \`@Global()\` outside allowed infrastructure paths (\`${relPath}\`).`,
          fix: `Import \`${className}\` explicitly in consumer modules, move foundational infrastructure modules under an allowed path (e.g. \`core/\`, \`infra/\`, \`db/\`, \`config/\`), or configure \`nestjs.globalAllowedPaths\`.`,
          docsUrl: NEST_003_DOCS_URL,
        });
      }
    },
  });
}

export const nestForwardRefAndGlobalRule: Rule = {
  code: NEST_003_CODE,
  tier: "arch",
  defaultSeverity: "warn",
  title: "Flag NestJS forwardRef() cycles and @Global() module sprawl",
  description:
    "Strictly import-gated on `@nestjs/common` (avoiding `React.forwardRef` collisions). Flags calls to NestJS `forwardRef()` indicating circular DI graphs, and flags `@Global()` decorators on classes outside allowed infrastructure paths (`core`, `infra`, `common`, `config`, `db`, `database`, `redis`, `telemetry` by default, or `nestjs.globalAllowedPaths`).",
  remediation: NEST_003_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "nestjs.enabled",
    "nestjs.globalAllowedPaths",
    "rules.NEST-003",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      "import { Global, Module, forwardRef } from '@nestjs/common';",
      "import { OrdersModule } from '../orders/orders.module';",
      "",
      "@Global()",
      "@Module({ imports: [forwardRef(() => OrdersModule)] })",
      "export class BillingModule {}",
    ].join("\n"),
    good: [
      "import { Module } from '@nestjs/common';",
      "import { SharedPricingModule } from '../shared/pricing.module';",
      "",
      "@Module({ imports: [SharedPricingModule] })",
      "export class BillingModule {}",
    ].join("\n"),
  },
  docsUrl: NEST_003_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    if (context.config.nestjs.enabled === false) {
      return [];
    }

    const allowedPaths =
      context.config.nestjs.globalAllowedPaths ?? DEFAULT_GLOBAL_ALLOWED_PATHS;
    const files = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
    });
    if (files.length === 0) {
      return [];
    }

    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const safePath = resolveSafePathWithinCwd(context.cwd, relPath);
      if (safePath === null) {
        continue;
      }
      const parsed = astCache.parseFile(safePath, relPath);
      if (parsed !== null) {
        scanFileForForwardRefAndGlobal(
          parsed,
          relPath,
          allowedPaths,
          context.severity,
          violations,
        );
      }
    }

    return violations;
  },
};
