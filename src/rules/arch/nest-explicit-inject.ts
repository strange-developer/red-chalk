import { existsSync, realpathSync, statSync } from "node:fs";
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
  discoverPackageJsonFiles,
  isTestFile,
  isTypeScriptFile,
  isWithinDirectory,
  readTextFileSafe,
  resolveSafePathWithinCwd,
  toPosixPath,
  walkFiles,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const NEST_002_CODE = "NEST-002";
const NEST_002_DOCS_URL = formatRuleDocsUrl(NEST_002_CODE);

const NEST_COMMON_PKG = "@nestjs/common";
const NEST_DI_CLASS_DECORATORS = new Set([
  "Controller",
  "Injectable",
  "Module",
  "Catch",
]);

export const NEST_002_REMEDIATION =
  "Add explicit `@Inject(<Token>)` decorators to every constructor parameter in NestJS `@Controller`, `@Injectable`, `@Module`, and `@Catch` classes when `tsconfig.json` does not set `compilerOptions.emitDecoratorMetadata: true` (for example under `esbuild`, `swc`, `tsdown`, or `tsx`), or enable `emitDecoratorMetadata: true` when compiling with `tsc`.";

interface NestPackageInfo {
  readonly pkgRelPath: string;
  readonly appRootRel: string;
}

interface NestAppTarget {
  readonly appRootRel: string;
  readonly tsconfigStartDir: string;
  readonly files: readonly string[];
}

interface NestCommonBindings {
  readonly classDecoratorLocals: ReadonlySet<string>;
  readonly injectLocals: ReadonlySet<string>;
  readonly namespaceLocals: ReadonlySet<string>;
  readonly nonNestInjectShadowed: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNestCoreDep(section: unknown): boolean {
  return isPlainRecord(section) && typeof section["@nestjs/core"] === "string";
}

function isDirectorySafe(absPath: string): boolean {
  try {
    return existsSync(absPath) && statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function isFileSafe(absPath: string): boolean {
  try {
    return existsSync(absPath) && statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isNonTestTsFile(relPath: string): boolean {
  return isTypeScriptFile(relPath) && !isTestFile(relPath);
}

function inspectPackageJsonForNest(
  cwd: string,
  pkgRelPath: string,
): NestPackageInfo | undefined {
  const safePkgPath = resolveSafePathWithinCwd(cwd, pkgRelPath);
  if (safePkgPath === null) {
    return undefined;
  }
  const raw = readTextFileSafe(safePkgPath);
  if (raw === undefined) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    return undefined;
  }

  const hasCore =
    hasNestCoreDep(parsed["dependencies"]) ||
    hasNestCoreDep(parsed["devDependencies"]) ||
    hasNestCoreDep(parsed["peerDependencies"]) ||
    hasNestCoreDep(parsed["optionalDependencies"]);

  if (!hasCore) {
    return undefined;
  }

  const dir = path.posix.dirname(pkgRelPath);
  return {
    pkgRelPath,
    appRootRel: dir === "." ? "" : dir,
  };
}

function collectFilesForDirs(
  realCwd: string,
  ignore: readonly string[],
  dirs: readonly string[],
  changedSet: ReadonlySet<string> | undefined,
): readonly string[] {
  const fileSet = new Set<string>();
  for (const dir of dirs) {
    const safeDir = resolveSafePathWithinCwd(realCwd, dir);
    if (safeDir === null || !isDirectorySafe(safeDir)) {
      continue;
    }
    const found = walkFiles(safeDir, {
      cwd: realCwd,
      ignore,
      predicate: isNonTestTsFile,
    });
    for (const file of found) {
      if (changedSet === undefined || changedSet.has(file)) {
        fileSet.add(file);
      }
    }
  }
  return [...fileSet].sort((a, b) => a.localeCompare(b));
}

function discoverNestAppTargets(
  context: RuleContext,
  realCwd: string,
): readonly NestAppTarget[] {
  const { config, changedOnly, changedFiles } = context;
  const nestConfig = config.nestjs;
  if (nestConfig.enabled === false) {
    return [];
  }

  const changedSet = changedOnly
    ? new Set((changedFiles ?? []).map((file) => toPosixPath(file)))
    : undefined;

  const pkgPaths = discoverPackageJsonFiles(realCwd, config.ignore);
  const nestPkgs: NestPackageInfo[] = [];
  for (const pkgPath of pkgPaths) {
    const info = inspectPackageJsonForNest(realCwd, pkgPath);
    if (info !== undefined) {
      nestPkgs.push(info);
    }
  }

  const configuredSrcDir = nestConfig.srcDir;
  const configuredModulesDir = nestConfig.modulesDir;
  const extraDirs: string[] = [];
  if (configuredModulesDir !== undefined) {
    extraDirs.push(configuredModulesDir);
  }

  if (configuredSrcDir !== undefined) {
    const safeConfiguredSrc = resolveSafePathWithinCwd(realCwd, configuredSrcDir);
    if (safeConfiguredSrc !== null && isDirectorySafe(safeConfiguredSrc)) {
      if (nestPkgs.length === 0 && nestConfig.enabled !== true) {
        return [];
      }
      const files = collectFilesForDirs(
        realCwd,
        config.ignore,
        [configuredSrcDir, ...extraDirs],
        changedSet,
      );
      const normalizedSrc = toPosixPath(configuredSrcDir);
      return [
        {
          appRootRel: normalizedSrc,
          tsconfigStartDir: normalizedSrc,
          files,
        },
      ];
    }
  }

  if (nestPkgs.length === 0) {
    if (nestConfig.enabled !== true) {
      return [];
    }
    const safeDefaultSrc = resolveSafePathWithinCwd(realCwd, "src");
    const defaultSrc =
      safeDefaultSrc !== null && isDirectorySafe(safeDefaultSrc) ? "src" : ".";
    const files = collectFilesForDirs(
      realCwd,
      config.ignore,
      [defaultSrc, ...extraDirs],
      changedSet,
    );
    return [
      {
        appRootRel: ".",
        tsconfigStartDir: ".",
        files,
      },
    ];
  }

  const hasNestedNestApps = nestPkgs.some((pkg) => pkg.appRootRel.length > 0);
  const filteredPkgs = hasNestedNestApps
    ? nestPkgs.filter((pkg) => {
        if (pkg.appRootRel.length > 0) {
          return true;
        }
        const safeRootSrc = resolveSafePathWithinCwd(realCwd, "src");
        return safeRootSrc !== null && isDirectorySafe(safeRootSrc);
      })
    : nestPkgs;

  const targets: NestAppTarget[] = [];
  for (const pkg of filteredPkgs) {
    const appDir = pkg.appRootRel.length > 0 ? pkg.appRootRel : ".";
    const candidateSrc =
      configuredSrcDir !== undefined
        ? path.posix.join(appDir, configuredSrcDir)
        : path.posix.join(appDir, "src");
    const safeCandidateSrc = resolveSafePathWithinCwd(realCwd, candidateSrc);
    const scanDir =
      safeCandidateSrc !== null && isDirectorySafe(safeCandidateSrc)
        ? candidateSrc
        : appDir;

    const appExtraDirs =
      configuredModulesDir !== undefined
        ? [path.posix.join(appDir, configuredModulesDir)]
        : [];

    const files = collectFilesForDirs(
      realCwd,
      config.ignore,
      [scanDir, ...appExtraDirs],
      changedSet,
    );

    targets.push({
      appRootRel: appDir,
      tsconfigStartDir: appDir,
      files,
    });
  }

  return targets;
}

/** Strips // and /* *\/ JSONC comments while preserving string literals verbatim. */
function stripJsoncComments(raw: string): string {
  let out = "";
  let i = 0;
  let inString = false;

  while (i < raw.length) {
    const ch = raw[i] ?? "";
    const next = raw[i + 1] ?? "";

    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < raw.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length) {
        if (raw[i] === "*" && raw[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
      }
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/** Strips JSONC trailing commas before `}` or `]` while preserving string literals. */
function stripJsoncTrailingCommas(raw: string): string {
  let out = "";
  let i = 0;
  let inString = false;

  while (i < raw.length) {
    const ch = raw[i] ?? "";
    const next = raw[i + 1] ?? "";

    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < raw.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === ",") {
      let lookahead = i + 1;
      while (lookahead < raw.length) {
        const ws = raw[lookahead];
        if (ws === " " || ws === "\t" || ws === "\r" || ws === "\n") {
          lookahead += 1;
        } else {
          break;
        }
      }
      const nextNonWs = raw[lookahead];
      if (nextNonWs === "}" || nextNonWs === "]") {
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function parseJsoncRecord(raw: string): Record<string, unknown> | undefined {
  const withoutComments = stripJsoncComments(raw);
  const cleaned = stripJsoncTrailingCommas(withoutComments);
  try {
    const parsed: unknown = JSON.parse(cleaned);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function findNearestTsconfig(
  realCwd: string,
  startDirRel: string,
): string | null {
  const safeStart = resolveSafePathWithinCwd(realCwd, startDirRel);
  if (safeStart === null) {
    return null;
  }
  let currentDir = isDirectorySafe(safeStart)
    ? safeStart
    : path.dirname(safeStart);

  while (isWithinDirectory(currentDir, realCwd)) {
    const candidate = resolveSafePathWithinCwd(
      realCwd,
      path.join(currentDir, "tsconfig.json"),
    );
    if (candidate !== null && isFileSafe(candidate)) {
      return candidate;
    }
    if (currentDir === realCwd) {
      break;
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }

  return null;
}

function tryResolveTsconfigFile(
  realCwd: string,
  absCandidate: string,
): string | null {
  const exact = resolveSafePathWithinCwd(realCwd, absCandidate);
  if (exact !== null && isFileSafe(exact)) {
    return exact;
  }
  if (!absCandidate.endsWith(".json")) {
    const withJson = resolveSafePathWithinCwd(realCwd, `${absCandidate}.json`);
    if (withJson !== null && isFileSafe(withJson)) {
      return withJson;
    }
  }
  const nested = resolveSafePathWithinCwd(
    realCwd,
    path.join(absCandidate, "tsconfig.json"),
  );
  if (nested !== null && isFileSafe(nested)) {
    return nested;
  }
  return null;
}

function resolveTsconfigExtendsPath(
  realCwd: string,
  fromDir: string,
  specifier: string,
): string | null {
  const trimmed = specifier.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const direct = tryResolveTsconfigFile(realCwd, path.resolve(fromDir, trimmed));
  if (direct !== null) {
    return direct;
  }

  if (trimmed.startsWith(".") || path.isAbsolute(trimmed)) {
    return null;
  }

  let currentDir = fromDir;
  while (isWithinDirectory(currentDir, realCwd)) {
    const inNodeModules = tryResolveTsconfigFile(
      realCwd,
      path.join(currentDir, "node_modules", trimmed),
    );
    if (inNodeModules !== null) {
      return inNodeModules;
    }
    if (currentDir === realCwd) {
      break;
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }

  return null;
}

function resolveEmitDecoratorMetadata(
  realCwd: string,
  tsconfigAbsPath: string,
  visited: Set<string>,
): boolean | undefined {
  if (visited.has(tsconfigAbsPath)) {
    return undefined;
  }
  visited.add(tsconfigAbsPath);

  try {
    const raw = readTextFileSafe(tsconfigAbsPath);
    if (raw === undefined) {
      return undefined;
    }
    const parsed = parseJsoncRecord(raw);
    if (parsed === undefined) {
      return undefined;
    }

    let inherited: boolean | undefined;
    const extendsField = parsed["extends"];
    const extendsList: readonly string[] =
      typeof extendsField === "string"
        ? [extendsField]
        : Array.isArray(extendsField)
          ? extendsField.filter(
              (entry): entry is string => typeof entry === "string",
            )
          : [];

    const fromDir = path.dirname(tsconfigAbsPath);
    for (const parentSpec of extendsList) {
      const parentPath = resolveTsconfigExtendsPath(realCwd, fromDir, parentSpec);
      if (parentPath === null) {
        continue;
      }
      const parentValue = resolveEmitDecoratorMetadata(
        realCwd,
        parentPath,
        visited,
      );
      if (parentValue !== undefined) {
        inherited = parentValue;
      }
    }

    const compilerOptions = parsed["compilerOptions"];
    if (
      isPlainRecord(compilerOptions) &&
      typeof compilerOptions["emitDecoratorMetadata"] === "boolean"
    ) {
      return compilerOptions["emitDecoratorMetadata"];
    }

    return inherited;
  } finally {
    visited.delete(tsconfigAbsPath);
  }
}

function getNestCommonBindings(parsed: ParsedFile): NestCommonBindings {
  const classDecoratorLocals = new Set<string>();
  const injectLocals = new Set<string>();
  const namespaceLocals = new Set<string>();
  let nonNestInjectShadowed = false;

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    if (matchesPackageSpecifier(binding.source, NEST_COMMON_PKG)) {
      if (NEST_DI_CLASS_DECORATORS.has(binding.importedName)) {
        classDecoratorLocals.add(binding.localName);
      } else if (binding.importedName === "Inject") {
        injectLocals.add(binding.localName);
      } else if (
        binding.importedName === "*" ||
        binding.importedName === "default"
      ) {
        namespaceLocals.add(binding.localName);
      }
    } else if (binding.localName === "Inject") {
      nonNestInjectShadowed = true;
    }
  }

  return {
    classDecoratorLocals,
    injectLocals,
    namespaceLocals,
    nonNestInjectShadowed,
  };
}

function getDecoratorNodes(node: AstNode): readonly AstNode[] {
  const raw = node["decorators"];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(isAstNode);
}

function getDecoratorCalleeChain(
  decoratorNode: AstNode,
): readonly string[] | undefined {
  if (decoratorNode.type !== "Decorator") {
    return undefined;
  }
  const expr = unwrapExpression(decoratorNode["expression"]);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "CallExpression") {
    return getMemberChain(expr["callee"]);
  }
  return getMemberChain(expr);
}

function isNestDiClassDecorator(
  decoratorNode: AstNode,
  bindings: NestCommonBindings,
): boolean {
  const chain = getDecoratorCalleeChain(decoratorNode);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  if (chain.length === 1) {
    const first = chain[0];
    return first !== undefined && bindings.classDecoratorLocals.has(first);
  }
  if (chain.length === 2) {
    const ns = chain[0];
    const prop = chain[1];
    return (
      ns !== undefined &&
      prop !== undefined &&
      bindings.namespaceLocals.has(ns) &&
      NEST_DI_CLASS_DECORATORS.has(prop)
    );
  }
  return false;
}

function isInjectDecorator(
  decoratorNode: AstNode,
  bindings: NestCommonBindings,
): boolean {
  const chain = getDecoratorCalleeChain(decoratorNode);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  if (chain.length === 1) {
    const first = chain[0];
    if (first === undefined) {
      return false;
    }
    if (bindings.injectLocals.has(first)) {
      return true;
    }
    if (
      first === "InjectRepository" ||
      first === "InjectModel" ||
      first === "InjectQueue" ||
      first === "InjectConnection" ||
      first === "InjectDataSource" ||
      first === "InjectRedis" ||
      first === "InjectMetric"
    ) {
      return true;
    }
    return first === "Inject" && !bindings.nonNestInjectShadowed;
  }
  if (chain.length === 2) {
    const ns = chain[0];
    const prop = chain[1];
    return (
      ns !== undefined &&
      prop === "Inject" &&
      bindings.namespaceLocals.has(ns)
    );
  }
  return false;
}

function collectParamDecorators(paramNode: AstNode): readonly AstNode[] {
  const decorators: AstNode[] = [...getDecoratorNodes(paramNode)];

  if (paramNode.type === "TSParameterProperty") {
    const inner = paramNode["parameter"];
    if (isAstNode(inner)) {
      decorators.push(...getDecoratorNodes(inner));
      if (inner.type === "AssignmentPattern" && isAstNode(inner["left"])) {
        decorators.push(...getDecoratorNodes(inner["left"]));
      }
    }
  } else if (
    paramNode.type === "AssignmentPattern" &&
    isAstNode(paramNode["left"])
  ) {
    decorators.push(...getDecoratorNodes(paramNode["left"]));
  }

  return decorators;
}

function getParamName(paramNode: AstNode): string {
  if (paramNode.type === "TSParameterProperty" && isAstNode(paramNode["parameter"])) {
    return getParamName(paramNode["parameter"]);
  }
  if (paramNode.type === "AssignmentPattern" && isAstNode(paramNode["left"])) {
    return getParamName(paramNode["left"]);
  }
  if (paramNode.type === "RestElement" && isAstNode(paramNode["argument"])) {
    return getParamName(paramNode["argument"]);
  }
  if (paramNode.type === "Identifier" && typeof paramNode["name"] === "string") {
    return paramNode["name"];
  }
  if (paramNode.type === "ObjectPattern") {
    return "{...}";
  }
  if (paramNode.type === "ArrayPattern") {
    return "[...]";
  }
  return "(parameter)";
}

function scanFileForMissingInject(
  parsed: ParsedFile,
  relPath: string,
  severity: RuleContext["severity"],
  violations: Violation[],
): void {
  if (!hasRuntimeImport(parsed, [NEST_COMMON_PKG])) {
    return;
  }

  const bindings = getNestCommonBindings(parsed);
  if (
    bindings.classDecoratorLocals.size === 0 &&
    bindings.namespaceLocals.size === 0
  ) {
    return;
  }

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "ClassDeclaration" && node.type !== "ClassExpression") {
        return;
      }

      const classDecorators = getDecoratorNodes(node);
      const isNestDiClass = classDecorators.some((dec) =>
        isNestDiClassDecorator(dec, bindings),
      );
      if (!isNestDiClass) {
        return;
      }

      const idNode = node["id"];
      const className =
        isAstNode(idNode) &&
        idNode.type === "Identifier" &&
        typeof idNode["name"] === "string"
          ? idNode["name"]
          : "(anonymous class)";

      const classBody = node["body"];
      const bodyMembers =
        isAstNode(classBody) && Array.isArray(classBody["body"])
          ? classBody["body"]
          : [];

      for (const member of bodyMembers) {
        if (
          !isAstNode(member) ||
          member.type !== "MethodDefinition" ||
          member["kind"] !== "constructor"
        ) {
          continue;
        }

        const fnNode = member["value"];
        // Skip TypeScript constructor overload declarations (TSEmptyBodyFunctionExpression).
        if (!isAstNode(fnNode) || fnNode.type !== "FunctionExpression") {
          continue;
        }

        const params = Array.isArray(fnNode["params"]) ? fnNode["params"] : [];
        const ctorOffset = typeof member.start === "number" ? member.start : 0;

        for (const rawParam of params) {
          if (!isAstNode(rawParam)) {
            continue;
          }

          const paramName = getParamName(rawParam);
          if (paramName === "this") {
            continue;
          }

          const paramDecorators = collectParamDecorators(rawParam);
          const hasExplicitInject = paramDecorators.some((dec) =>
            isInjectDecorator(dec, bindings),
          );
          if (hasExplicitInject) {
            continue;
          }

          const paramOffset =
            typeof rawParam.start === "number" ? rawParam.start : ctorOffset;
          const line = lineNumberFromOffset(parsed.lineStarts, paramOffset);

          violations.push({
            code: NEST_002_CODE,
            severity,
            file: relPath,
            line,
            message: `Constructor parameter \`${paramName}\` in NestJS class \`${className}\` is missing an explicit \`@Inject(...)\` decorator while \`emitDecoratorMetadata\` is disabled.`,
            fix: `Add \`@Inject(<Token>)\` to constructor parameter \`${paramName}\` in \`${className}\` (or set \`"emitDecoratorMetadata": true\` in \`tsconfig.json\` when compiling with \`tsc\`).`,
            docsUrl: NEST_002_DOCS_URL,
          });
        }
      }
    },
  });
}

export const nestExplicitInjectRule: Rule = {
  code: NEST_002_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title: "Require explicit @Inject(...) when emitDecoratorMetadata is disabled",
  description:
    "Auto-enabled when `@nestjs/core` is found in a non-ignored `package.json` (or when `nestjs.enabled` is `true`). Resolves each NestJS app's `tsconfig.json` `extends` chain and, whenever `compilerOptions.emitDecoratorMetadata` is not `true` (common with `esbuild`, `swc`, `tsdown`, or `tsx`), flags constructor parameters on `@Controller`, `@Injectable`, `@Module`, and `@Catch` classes that omit an explicit `@Inject(...)` decorator.",
  remediation: NEST_002_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "nestjs.enabled",
    "nestjs.srcDir",
    "nestjs.modulesDir",
    "rules.NEST-002",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      "import { Injectable } from '@nestjs/common';",
      "import { UsersRepository } from './users.repository';",
      "",
      "@Injectable()",
      "export class UsersService {",
      "  constructor(private readonly usersRepo: UsersRepository) {}",
      "}",
    ].join("\n"),
    good: [
      "import { Inject, Injectable } from '@nestjs/common';",
      "import { UsersRepository } from './users.repository';",
      "",
      "@Injectable()",
      "export class UsersService {",
      "  constructor(@Inject(UsersRepository) private readonly usersRepo: UsersRepository) {}",
      "}",
    ].join("\n"),
  },
  docsUrl: NEST_002_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    if (context.config.nestjs.enabled === false) {
      return [];
    }

    let realCwd: string;
    try {
      realCwd = realpathSync(context.cwd);
    } catch {
      return [];
    }

    const targets = discoverNestAppTargets(context, realCwd);
    if (targets.length === 0) {
      return [];
    }

    const astCache = getAstCache(context);
    const violations: Violation[] = [];
    const scannedFiles = new Set<string>();

    for (const target of targets) {
      const tsconfigPath = findNearestTsconfig(realCwd, target.tsconfigStartDir);
      if (tsconfigPath !== null) {
        const emitDecoratorMetadata = resolveEmitDecoratorMetadata(
          realCwd,
          tsconfigPath,
          new Set<string>(),
        );
        if (emitDecoratorMetadata === true) {
          continue;
        }
      }

      for (const relPath of target.files) {
        if (scannedFiles.has(relPath)) {
          continue;
        }
        scannedFiles.add(relPath);

        const safePath = resolveSafePathWithinCwd(realCwd, relPath);
        if (safePath === null) {
          continue;
        }
        const parsed = astCache.parseFile(safePath, relPath);
        if (parsed !== null) {
          scanFileForMissingInject(parsed, relPath, context.severity, violations);
        }
      }
    }

    return violations;
  },
};
