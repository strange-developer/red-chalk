import {
  getAstCache,
  getCalleeName,
  getMemberChain,
  getStringLiteralValue,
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
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const NEST_004_CODE = "NEST-004";
const NEST_004_DOCS_URL = formatRuleDocsUrl(NEST_004_CODE);

const NEST_COMMON_PKG = "@nestjs/common";

export const FORBIDDEN_CONTROLLER_ORM_PACKAGES = [
  "drizzle-orm",
  "pg",
  "pg-pool",
  "postgres",
  "@prisma/client",
  "kysely",
  "typeorm",
] as const;

export const NEST_004_REMEDIATION =
  "Keep NestJS `@Controller` classes thin and isolated from database/ORM runtime packages (`drizzle-orm`, `pg`, `pg-pool`, `postgres`, `@prisma/client`, `kysely`, `typeorm`) by delegating queries to `@Injectable()` services or repositories. Optionally configure `nestjs.maxControllerLines` to cap controller file length.";

interface NestControllerBindings {
  readonly controllerLocals: ReadonlySet<string>;
  readonly namespaceLocals: ReadonlySet<string>;
}

interface ControllerAnchor {
  readonly className: string;
  readonly line: number;
}

interface ForbiddenImportFinding {
  readonly source: string;
  readonly line: number;
}

function getNestControllerBindings(parsed: ParsedFile): NestControllerBindings {
  const controllerLocals = new Set<string>();
  const namespaceLocals = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    if (!matchesPackageSpecifier(binding.source, NEST_COMMON_PKG)) {
      continue;
    }
    if (binding.importedName === "Controller") {
      controllerLocals.add(binding.localName);
    } else if (
      binding.importedName === "*" ||
      binding.importedName === "default"
    ) {
      namespaceLocals.add(binding.localName);
    }
  }

  return {
    controllerLocals,
    namespaceLocals,
  };
}

function getDecoratorNodes(node: AstNode): readonly AstNode[] {
  const raw = node["decorators"];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(isAstNode);
}

function isNestControllerDecorator(
  decoratorNode: AstNode,
  bindings: NestControllerBindings,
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
    return first !== undefined && bindings.controllerLocals.has(first);
  }
  if (chain.length === 2) {
    const ns = chain[0];
    const prop = chain[1];
    return (
      ns !== undefined &&
      prop === "Controller" &&
      bindings.namespaceLocals.has(ns)
    );
  }
  return false;
}

function findControllerAnchor(
  parsed: ParsedFile,
  bindings: NestControllerBindings,
): ControllerAnchor | undefined {
  let anchor: ControllerAnchor | undefined;

  walkAst(parsed.program, {
    enter(node) {
      if (anchor !== undefined) {
        return false;
      }
      if (node.type !== "ClassDeclaration" && node.type !== "ClassExpression") {
        return;
      }
      const decorators = getDecoratorNodes(node);
      const controllerDec = decorators.find((dec) =>
        isNestControllerDecorator(dec, bindings),
      );
      if (controllerDec === undefined) {
        return;
      }

      const idNode = node["id"];
      const className =
        isAstNode(idNode) &&
        idNode.type === "Identifier" &&
        typeof idNode["name"] === "string"
          ? idNode["name"]
          : "(anonymous controller)";
      const start =
        typeof node.start === "number"
          ? node.start
          : typeof controllerDec.start === "number"
            ? controllerDec.start
            : 0;
      anchor = {
        className,
        line: lineNumberFromOffset(parsed.lineStarts, start),
      };
      return false;
    },
  });

  return anchor;
}

function isForbiddenOrmSpecifier(source: string): boolean {
  return FORBIDDEN_CONTROLLER_ORM_PACKAGES.some((pkg) =>
    matchesPackageSpecifier(source, pkg),
  );
}

function collectForbiddenRuntimeOrmImports(
  parsed: ParsedFile,
): readonly ForbiddenImportFinding[] {
  if (!hasRuntimeImport(parsed, FORBIDDEN_CONTROLLER_ORM_PACKAGES)) {
    return [];
  }

  const findings: ForbiddenImportFinding[] = [];
  const seen = new Set<string>();

  const recordFinding = (source: string, offset: number): void => {
    const line = lineNumberFromOffset(parsed.lineStarts, offset);
    const key = `${source}:${line}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    findings.push({ source, line });
  };

  for (const stmt of parsed.program.body) {
    if (!isAstNode(stmt) || stmt.type !== "ImportDeclaration") {
      continue;
    }
    if (stmt["importKind"] === "type") {
      continue;
    }
    const source = getStringLiteralValue(stmt["source"]);
    if (source === undefined || !isForbiddenOrmSpecifier(source)) {
      continue;
    }

    const specifiers = stmt["specifiers"];
    let hasRuntimeSpecifier = true;
    if (Array.isArray(specifiers) && specifiers.length > 0) {
      hasRuntimeSpecifier = specifiers.some(
        (spec) => isAstNode(spec) && spec["importKind"] !== "type",
      );
    }
    if (!hasRuntimeSpecifier) {
      continue;
    }

    const start = typeof stmt.start === "number" ? stmt.start : 0;
    recordFinding(source, start);
  }

  if (parsed.requireSources.size > 0) {
    walkAst(parsed.program, {
      enter(node) {
        if (node.type !== "CallExpression" || getCalleeName(node) !== "require") {
          return;
        }
        const args = node["arguments"];
        if (!Array.isArray(args) || args.length === 0) {
          return;
        }
        const source = getStringLiteralValue(args[0]);
        if (source === undefined || !isForbiddenOrmSpecifier(source)) {
          return;
        }
        const start = typeof node.start === "number" ? node.start : 0;
        recordFinding(source, start);
      },
    });
  }

  return findings;
}

function countFileLines(parsed: ParsedFile): number {
  if (parsed.source.length === 0) {
    return 0;
  }
  return parsed.source.endsWith("\n")
    ? parsed.lineStarts.length - 1
    : parsed.lineStarts.length;
}

function scanControllerFile(
  parsed: ParsedFile,
  relPath: string,
  maxControllerLines: number | undefined,
  severity: RuleContext["severity"],
  violations: Violation[],
): void {
  if (!hasRuntimeImport(parsed, [NEST_COMMON_PKG])) {
    return;
  }

  const bindings = getNestControllerBindings(parsed);
  if (
    bindings.controllerLocals.size === 0 &&
    bindings.namespaceLocals.size === 0
  ) {
    return;
  }

  const controller = findControllerAnchor(parsed, bindings);
  if (controller === undefined) {
    return;
  }

  const ormFindings = collectForbiddenRuntimeOrmImports(parsed);
  for (const finding of ormFindings) {
    violations.push({
      code: NEST_004_CODE,
      severity,
      file: relPath,
      line: finding.line,
      message: `NestJS controller \`${controller.className}\` directly imports ORM/database package \`${finding.source}\`.`,
      fix: `Move database queries behind an \`@Injectable()\` service or repository and inject it into \`${controller.className}\` instead of importing \`${finding.source}\` in the controller.`,
      docsUrl: NEST_004_DOCS_URL,
    });
  }

  if (maxControllerLines !== undefined) {
    const lineCount = countFileLines(parsed);
    if (lineCount > maxControllerLines) {
      violations.push({
        code: NEST_004_CODE,
        severity,
        file: relPath,
        line: controller.line,
        message: `NestJS controller \`${controller.className}\` file has ${lineCount} lines, exceeding \`nestjs.maxControllerLines\` (${maxControllerLines}).`,
        fix: `Extract business logic and orchestration out of \`${controller.className}\` into dedicated \`@Injectable()\` services or split the controller into smaller domain controllers.`,
        docsUrl: NEST_004_DOCS_URL,
      });
    }
  }
}

export const nestControllerOrmIsolationRule: Rule = {
  code: NEST_004_CODE,
  tier: "arch",
  defaultSeverity: "warn",
  title: "Isolate NestJS controllers from ORM drivers and cap controller size",
  description:
    "Scans non-test files containing a NestJS `@Controller` class (import-gated on `@nestjs/common`) and flags direct runtime imports of database/ORM driver packages (`drizzle-orm`, `pg`, `pg-pool`, `postgres`, `@prisma/client`, `kysely`, `typeorm`). Type-only imports are allowed. When `nestjs.maxControllerLines` is configured, also flags controller files exceeding that line cap.",
  remediation: NEST_004_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "nestjs.enabled",
    "nestjs.maxControllerLines",
    "rules.NEST-004",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      "import { Controller, Get } from '@nestjs/common';",
      "import { eq } from 'drizzle-orm';",
      "",
      "@Controller('users')",
      "export class UsersController {",
      "  @Get()",
      "  list() {",
      "    return eq;",
      "  }",
      "}",
    ].join("\n"),
    good: [
      "import { Controller, Get, Inject } from '@nestjs/common';",
      "import { UsersService } from './users.service';",
      "",
      "@Controller('users')",
      "export class UsersController {",
      "  constructor(@Inject(UsersService) private readonly usersService: UsersService) {}",
      "",
      "  @Get()",
      "  list() {",
      "    return this.usersService.list();",
      "  }",
      "}",
    ].join("\n"),
  },
  docsUrl: NEST_004_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    if (context.config.nestjs.enabled === false) {
      return [];
    }

    const files = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
    });
    if (files.length === 0) {
      return [];
    }

    const maxControllerLines = context.config.nestjs.maxControllerLines;
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const safePath = resolveSafePathWithinCwd(context.cwd, relPath);
      if (safePath === null) {
        continue;
      }
      const parsed = astCache.parseFile(safePath, relPath);
      if (parsed !== null) {
        scanControllerFile(
          parsed,
          relPath,
          maxControllerLines,
          context.severity,
          violations,
        );
      }
    }

    return violations;
  },
};
