import { existsSync, realpathSync, statSync } from "node:fs";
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
import {
  discoverPackageJsonFiles,
  isTestFile,
  isTypeScriptFile,
  readTextFileSafe,
  resolveSafePathWithinCwd,
  toPosixPath,
  toPosixRelative,
  walkFiles,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const NEST_001_CODE = "NEST-001";
const NEST_001_DOCS_URL = formatRuleDocsUrl(NEST_001_CODE);

const DEFAULT_PUBLIC_DECORATORS = [
  "Public",
  "IsPublic",
  "AllowAnonymous",
  "SkipAuth",
] as const;

const NEST_ROUTE_DECORATORS = new Set([
  "Get",
  "Post",
  "Put",
  "Patch",
  "Delete",
  "All",
  "Head",
  "Options",
  "Sse",
]);

export const NEST_001_REMEDIATION =
  "Ensure every NestJS application enables `app.enableShutdownHooks()`, registers a global strict `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` (or custom validation `APP_PIPE`, `nestjs.customValidationDecorators`, or `nestjs.customValidationProviders`), registers a global exception filter (`useGlobalFilters` or `APP_FILTER`), and registers a global auth guard (`useGlobalGuards` or `APP_GUARD`, or per-controller `@UseGuards(...)` with `nestjs.customAuthGuards` plus `nestjs.publicDecorators`/`nestjs.publicControllers`, unless `nestjs.requireGlobalAuthGuard: false`).";

interface NestPackageInfo {
  readonly pkgRelPath: string;
  readonly appRootRel: string;
  readonly hasCoreInDeps: boolean;
  readonly hasCoreAnywhere: boolean;
}

interface NestAppTarget {
  readonly label: string;
  readonly files: readonly string[];
  readonly fallbackFile: string;
  readonly configuredMainFile?: string;
}

interface ValidationPipeCheck {
  readonly strict: boolean;
  readonly reason?: string;
}

interface ValidationPipeFinding {
  readonly file: string;
  readonly line: number;
  readonly reason: string;
}

interface NestScanOptions {
  readonly customValidationDecorators: ReadonlySet<string>;
  readonly customValidationProviders: ReadonlySet<string>;
  readonly customValidationFunctions: ReadonlySet<string>;
  readonly customAuthGuards: ReadonlySet<string>;
  readonly publicDecorators: ReadonlySet<string>;
  readonly publicControllers: readonly string[];
}

interface RouteHandlerInfo {
  readonly name: string;
  readonly line: number;
  readonly isCovered: boolean;
}

interface ControllerScanInfo {
  readonly file: string;
  readonly line: number;
  readonly className: string;
  readonly isClassCovered: boolean;
  readonly routeHandlers: readonly RouteHandlerInfo[];
}

interface AppScanResult {
  hasNestFactoryCreate: boolean;
  anchorFile?: string;
  anchorLine?: number;
  hasShutdownHooks: boolean;
  hasStrictGlobalValidationPipe: boolean;
  hasAnyGlobalValidationPipe: boolean;
  nonStrictValidationPipes: ValidationPipeFinding[];
  hasGlobalFilter: boolean;
  hasGlobalGuard: boolean;
  controllers: ControllerScanInfo[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNestCoreDep(section: unknown): boolean {
  return isPlainRecord(section) && typeof section["@nestjs/core"] === "string";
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

  const hasCoreInDeps = hasNestCoreDep(parsed["dependencies"]);
  const hasCoreAnywhere =
    hasCoreInDeps ||
    hasNestCoreDep(parsed["devDependencies"]) ||
    hasNestCoreDep(parsed["peerDependencies"]) ||
    hasNestCoreDep(parsed["optionalDependencies"]);

  if (!hasCoreAnywhere) {
    return undefined;
  }

  const dir = path.posix.dirname(pkgRelPath);
  return {
    pkgRelPath,
    appRootRel: dir === "." ? "" : dir,
    hasCoreInDeps,
    hasCoreAnywhere,
  };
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

function collectFilesForDirs(
  cwd: string,
  ignore: readonly string[],
  dirs: readonly string[],
  extraFiles: readonly string[],
): readonly string[] {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return [];
  }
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
      fileSet.add(file);
    }
  }
  for (const file of extraFiles) {
    const safeFile = resolveSafePathWithinCwd(realCwd, file);
    if (safeFile !== null && isFileSafe(safeFile)) {
      fileSet.add(toPosixRelative(realCwd, safeFile));
    }
  }
  return [...fileSet].sort((a, b) => a.localeCompare(b));
}

function discoverNestAppTargets(
  context: RuleContext,
): readonly { readonly target: NestAppTarget; readonly requireFactoryIfNotDep: boolean }[] {
  const { cwd, config } = context;
  const nestConfig = config.nestjs;
  if (nestConfig.enabled === false) {
    return [];
  }

  const pkgPaths = discoverPackageJsonFiles(cwd, config.ignore);
  const nestPkgs: NestPackageInfo[] = [];
  for (const pkgPath of pkgPaths) {
    const info = inspectPackageJsonForNest(cwd, pkgPath);
    if (info !== undefined) {
      nestPkgs.push(info);
    }
  }

  // Filter out root monorepo package.json if sub-packages declare @nestjs/core and root has no srcDir/mainFile
  const configuredSrcDir = nestConfig.srcDir;
  const configuredModulesDir = nestConfig.modulesDir;
  const configuredMainFile = nestConfig.mainFile;

  const extraDirs: string[] = [];
  if (configuredModulesDir !== undefined) {
    extraDirs.push(configuredModulesDir);
  }
  const extraFiles: string[] = [];
  if (configuredMainFile !== undefined) {
    extraFiles.push(configuredMainFile);
  }

  if (configuredSrcDir !== undefined) {
    const safeConfiguredSrc = resolveSafePathWithinCwd(cwd, configuredSrcDir);
    if (safeConfiguredSrc !== null && isDirectorySafe(safeConfiguredSrc)) {
      if (nestPkgs.length === 0 && nestConfig.enabled !== true) {
        return [];
      }
      const files = collectFilesForDirs(
        cwd,
        config.ignore,
        [configuredSrcDir, ...extraDirs],
        extraFiles,
      );
      return [
        {
          target: {
            label: toPosixPath(configuredSrcDir),
            files,
            fallbackFile:
              configuredMainFile !== undefined
                ? toPosixPath(configuredMainFile)
                : files[0] ?? nestPkgs[0]?.pkgRelPath ?? "package.json",
            ...(configuredMainFile !== undefined
              ? { configuredMainFile: toPosixPath(configuredMainFile) }
              : {}),
          },
          requireFactoryIfNotDep: false,
        },
      ];
    }
  }

  if (nestPkgs.length === 0) {
    if (nestConfig.enabled !== true) {
      return [];
    }
    const safeDefaultSrc = resolveSafePathWithinCwd(cwd, "src");
    const defaultSrc =
      safeDefaultSrc !== null && isDirectorySafe(safeDefaultSrc) ? "src" : ".";
    const files = collectFilesForDirs(
      cwd,
      config.ignore,
      [defaultSrc, ...extraDirs],
      extraFiles,
    );
    return [
      {
        target: {
          label: defaultSrc,
          files,
          fallbackFile:
            configuredMainFile !== undefined
              ? toPosixPath(configuredMainFile)
              : files[0] ?? "package.json",
          ...(configuredMainFile !== undefined
            ? { configuredMainFile: toPosixPath(configuredMainFile) }
            : {}),
        },
        requireFactoryIfNotDep: false,
      },
    ];
  }

  // If multiple NestJS package.json files exist and one is root while children are sub-apps,
  // avoid double-scanning child apps from the root package.json.
  const hasNestedNestApps = nestPkgs.some((pkg) => pkg.appRootRel.length > 0);
  const filteredPkgs = hasNestedNestApps
    ? nestPkgs.filter((pkg) => {
        if (pkg.appRootRel.length > 0) {
          return true;
        }
        const safeRootSrc = resolveSafePathWithinCwd(cwd, "src");
        return safeRootSrc !== null && isDirectorySafe(safeRootSrc);
      })
    : nestPkgs;

  const targets: { readonly target: NestAppTarget; readonly requireFactoryIfNotDep: boolean }[] = [];

  for (const pkg of filteredPkgs) {
    const appDir = pkg.appRootRel.length > 0 ? pkg.appRootRel : ".";
    const candidateSrc =
      configuredSrcDir !== undefined
        ? path.posix.join(appDir, configuredSrcDir)
        : path.posix.join(appDir, "src");
    const safeCandidateSrc = resolveSafePathWithinCwd(cwd, candidateSrc);
    const scanDir =
      safeCandidateSrc !== null && isDirectorySafe(safeCandidateSrc)
        ? candidateSrc
        : appDir;

    const appExtraDirs =
      configuredModulesDir !== undefined
        ? [path.posix.join(appDir, configuredModulesDir)]
        : [];
    const appExtraFiles =
      configuredMainFile !== undefined
        ? [path.posix.join(appDir, configuredMainFile)]
        : [];

    const files = collectFilesForDirs(
      cwd,
      config.ignore,
      [scanDir, ...appExtraDirs],
      appExtraFiles,
    );

    targets.push({
      target: {
        label: appDir,
        files,
        fallbackFile:
          configuredMainFile !== undefined
            ? toPosixPath(path.posix.join(appDir, configuredMainFile))
            : files[0] ?? pkg.pkgRelPath,
        ...(configuredMainFile !== undefined
          ? { configuredMainFile: toPosixPath(path.posix.join(appDir, configuredMainFile)) }
          : {}),
      },
      // Library packages declaring @nestjs/core only in peerDependencies/devDependencies are skipped
      // unless they actually call NestFactory.create(...) or nestjs.enabled === true.
      requireFactoryIfNotDep: !pkg.hasCoreInDeps && nestConfig.enabled !== true,
    });
  }

  return targets;
}

function collectLocalConstBindings(program: AstNode): Map<string, AstNode> {
  const bindings = new Map<string, AstNode>();
  walkAst(program, {
    enter(node) {
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          !bindings.has(id["name"])
        ) {
          bindings.set(id["name"], init);
        }
      }
    },
  });
  return bindings;
}

function resolveIdentifierExpr(
  node: unknown,
  bindings: ReadonlyMap<string, AstNode>,
): AstNode | undefined {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return bindings.get(expr["name"]) ?? expr;
  }
  return expr;
}

function isBuiltInValidationPipeCallee(callee: unknown): boolean {
  const chain = getMemberChain(callee);
  if (chain === undefined || chain.length === 0) {
    return false;
  }
  return chain[chain.length - 1] === "ValidationPipe";
}

function evaluateValidationPipeOptions(
  optionsArg: unknown,
  bindings: ReadonlyMap<string, AstNode>,
): ValidationPipeCheck {
  if (optionsArg === undefined) {
    return {
      strict: false,
      reason:
        "`new ValidationPipe()` is missing `{ whitelist: true, forbidNonWhitelisted: true }`",
    };
  }

  const resolved = resolveIdentifierExpr(optionsArg, bindings);
  if (resolved === undefined) {
    return { strict: true };
  }

  if (resolved.type !== "ObjectExpression") {
    // Dynamically constructed options (e.g. from imported helper) — cannot prove non-strict.
    return { strict: true };
  }

  const hasSpread = hasSpreadElement(resolved);
  const whitelistProp = getObjectProperty(resolved, "whitelist");
  const forbidProp = getObjectProperty(resolved, "forbidNonWhitelisted");

  const whitelistVal =
    whitelistProp !== undefined
      ? getBooleanLiteralValue(whitelistProp["value"])
      : undefined;
  const forbidVal =
    forbidProp !== undefined
      ? getBooleanLiteralValue(forbidProp["value"])
      : undefined;

  if (whitelistVal === false) {
    return {
      strict: false,
      reason: "`ValidationPipe` disables `whitelist` (`whitelist: false`)",
    };
  }
  if (forbidVal === false) {
    return {
      strict: false,
      reason:
        "`ValidationPipe` disables `forbidNonWhitelisted` (`forbidNonWhitelisted: false`)",
    };
  }

  if (hasSpread) {
    // Spread options may supply missing keys unless explicitly set to false above.
    return { strict: true };
  }

  const missing: string[] = [];
  if (whitelistProp === undefined) {
    missing.push("`whitelist: true`");
  }
  if (forbidProp === undefined) {
    missing.push("`forbidNonWhitelisted: true`");
  }

  if (missing.length > 0) {
    return {
      strict: false,
      reason: `\`ValidationPipe\` is missing ${missing.join(" and ")}`,
    };
  }

  return { strict: true };
}

function inspectValidationPipeExpression(
  rawExpr: unknown,
  bindings: ReadonlyMap<string, AstNode>,
  parsed: ParsedFile,
  relPath: string,
  result: AppScanResult,
): void {
  const expr = resolveIdentifierExpr(rawExpr, bindings);
  if (expr === undefined) {
    return;
  }

  result.hasAnyGlobalValidationPipe = true;

  if (expr.type === "NewExpression" && isBuiltInValidationPipeCallee(expr["callee"])) {
    const args = Array.isArray(expr["arguments"]) ? expr["arguments"] : [];
    const check = evaluateValidationPipeOptions(args[0], bindings);
    if (check.strict) {
      result.hasStrictGlobalValidationPipe = true;
    } else {
      const start = typeof expr.start === "number" ? expr.start : 0;
      result.nonStrictValidationPipes.push({
        file: relPath,
        line: lineNumberFromOffset(parsed.lineStarts, start),
        reason:
          check.reason ??
          "`ValidationPipe` must set `whitelist: true` and `forbidNonWhitelisted: true`",
      });
    }
    return;
  }

  // Custom validation pipe class/instance/factory (e.g. ZodValidationPipe, CustomValidationPipe)
  result.hasStrictGlobalValidationPipe = true;
}

function getProviderTokenName(valueNode: unknown): string | undefined {
  const expr = unwrapExpression(valueNode);
  if (expr === undefined) {
    return undefined;
  }
  const str = getStringLiteralValue(expr);
  if (str !== undefined) {
    return str;
  }
  const chain = getMemberChain(expr);
  if (chain !== undefined && chain.length > 0) {
    return chain[chain.length - 1];
  }
  return undefined;
}

function normalizeDecoratorName(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

function normalizeNameSet(
  values: readonly string[] | undefined,
  stripAt = false,
): ReadonlySet<string> {
  const out = new Set<string>();
  if (values === undefined) {
    return out;
  }
  for (const raw of values) {
    const normalized = stripAt ? normalizeDecoratorName(raw) : raw.trim();
    if (normalized.length > 0) {
      out.add(normalized);
    }
  }
  return out;
}

function getDecoratorNodes(node: AstNode): readonly AstNode[] {
  const raw = node["decorators"];
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(isAstNode);
}

function getDecoratorName(decoratorNode: AstNode): string | undefined {
  if (decoratorNode.type !== "Decorator") {
    return undefined;
  }
  const expr = unwrapExpression(decoratorNode["expression"]);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "CallExpression") {
    const chain = getMemberChain(expr["callee"]);
    return chain !== undefined && chain.length > 0
      ? chain[chain.length - 1]
      : undefined;
  }
  const chain = getMemberChain(expr);
  return chain !== undefined && chain.length > 0
    ? chain[chain.length - 1]
    : undefined;
}

function getDecoratorArgs(decoratorNode: AstNode): readonly unknown[] {
  if (decoratorNode.type !== "Decorator") {
    return [];
  }
  const expr = unwrapExpression(decoratorNode["expression"]);
  if (
    expr !== undefined &&
    expr.type === "CallExpression" &&
    Array.isArray(expr["arguments"])
  ) {
    return expr["arguments"];
  }
  return [];
}

function matchesConfiguredReference(
  rawExpr: unknown,
  targetNames: ReadonlySet<string>,
  bindings: ReadonlyMap<string, AstNode>,
  visited = new Set<string>(),
): boolean {
  if (targetNames.size === 0) {
    return false;
  }
  if (isAstNode(rawExpr) && rawExpr.type === "SpreadElement") {
    return matchesConfiguredReference(
      rawExpr["argument"],
      targetNames,
      bindings,
      visited,
    );
  }
  const expr = unwrapExpression(rawExpr);
  if (expr === undefined) {
    return false;
  }

  if (expr.type === "ArrayExpression" && Array.isArray(expr["elements"])) {
    return expr["elements"].some((el) =>
      matchesConfiguredReference(el, targetNames, bindings, visited),
    );
  }

  if (expr.type === "NewExpression" || expr.type === "CallExpression") {
    const calleeChain = getMemberChain(expr["callee"]);
    if (
      calleeChain !== undefined &&
      calleeChain.length > 0 &&
      targetNames.has(calleeChain[calleeChain.length - 1] ?? "")
    ) {
      return true;
    }
  }

  const directChain = getMemberChain(expr);
  if (directChain !== undefined && directChain.length > 0) {
    const leaf = directChain[directChain.length - 1] ?? "";
    if (targetNames.has(leaf)) {
      return true;
    }
    if (
      expr.type === "Identifier" &&
      typeof expr["name"] === "string" &&
      !visited.has(expr["name"])
    ) {
      const bound = bindings.get(expr["name"]);
      if (bound !== undefined) {
        visited.add(expr["name"]);
        return matchesConfiguredReference(bound, targetNames, bindings, visited);
      }
    }
  }

  return false;
}

function subtreeReferencesConfiguredName(
  root: unknown,
  targetNames: ReadonlySet<string>,
  bindings: ReadonlyMap<string, AstNode>,
): boolean {
  if (targetNames.size === 0) {
    return false;
  }
  let matched = false;
  walkAst(root, {
    enter(inner) {
      if (matched) {
        return false;
      }
      if (
        inner.type === "NewExpression" ||
        inner.type === "Identifier" ||
        inner.type === "MemberExpression"
      ) {
        if (matchesConfiguredReference(inner, targetNames, bindings)) {
          matched = true;
          return false;
        }
      }
      return undefined;
    },
  });
  return matched;
}

function matchesAnyConfiguredGuard(
  decoratorNode: AstNode,
  customAuthGuards: ReadonlySet<string>,
  bindings: ReadonlyMap<string, AstNode>,
): boolean {
  if (customAuthGuards.size === 0 || getDecoratorName(decoratorNode) !== "UseGuards") {
    return false;
  }
  const args = getDecoratorArgs(decoratorNode);
  return args.some((arg) =>
    matchesConfiguredReference(arg, customAuthGuards, bindings),
  );
}

function matchesPublicController(
  className: string | undefined,
  relPath: string,
  publicControllers: readonly string[],
): boolean {
  const normalizedRel = toPosixPath(relPath);
  for (const rawEntry of publicControllers) {
    const entry = toPosixPath(rawEntry.trim());
    if (entry.length === 0) {
      continue;
    }
    if (className !== undefined && entry === className) {
      return true;
    }
    if (
      normalizedRel === entry ||
      normalizedRel.endsWith(`/${entry}`) ||
      ((entry.startsWith("/") || entry.startsWith(".")) &&
        normalizedRel.endsWith(entry))
    ) {
      return true;
    }
  }
  return false;
}

function inspectModuleDecoratorProviders(
  decoratorNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
  options: NestScanOptions,
  result: AppScanResult,
): void {
  if (options.customValidationProviders.size === 0) {
    return;
  }
  const args = getDecoratorArgs(decoratorNode);
  if (args.length === 0) {
    return;
  }
  const metaObj = resolveIdentifierExpr(args[0], bindings);
  if (metaObj === undefined || metaObj.type !== "ObjectExpression") {
    return;
  }
  const providersProp = getObjectProperty(metaObj, "providers");
  if (providersProp === undefined) {
    return;
  }
  const providersArr = resolveIdentifierExpr(providersProp["value"], bindings);
  if (
    providersArr === undefined ||
    providersArr.type !== "ArrayExpression" ||
    !Array.isArray(providersArr["elements"])
  ) {
    return;
  }

  for (const el of providersArr["elements"]) {
    if (
      matchesConfiguredReference(
        el,
        options.customValidationProviders,
        bindings,
      )
    ) {
      result.hasStrictGlobalValidationPipe = true;
      return;
    }
  }
}

function inspectControllerClass(
  classNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
  parsed: ParsedFile,
  relPath: string,
  options: NestScanOptions,
  result: AppScanResult,
): void {
  if (options.customAuthGuards.size === 0) {
    return;
  }
  const classDecorators = getDecoratorNodes(classNode);
  const controllerDec = classDecorators.find(
    (dec) => getDecoratorName(dec) === "Controller",
  );
  if (controllerDec === undefined) {
    return;
  }

  const idNode = classNode["id"];
  const rawClassName =
    isAstNode(idNode) &&
    idNode.type === "Identifier" &&
    typeof idNode["name"] === "string"
      ? idNode["name"]
      : undefined;
  const className = rawClassName ?? "(anonymous controller)";
  const classStart = typeof classNode.start === "number" ? classNode.start : 0;
  const classLine = lineNumberFromOffset(parsed.lineStarts, classStart);

  const isPublicByConfig = matchesPublicController(
    rawClassName,
    relPath,
    options.publicControllers,
  );
  const isPublicByDecorator = classDecorators.some((dec) => {
    const name = getDecoratorName(dec);
    return name !== undefined && options.publicDecorators.has(name);
  });
  const isGuardedAtClass = classDecorators.some((dec) =>
    matchesAnyConfiguredGuard(dec, options.customAuthGuards, bindings),
  );

  const isClassCovered =
    isPublicByConfig || isPublicByDecorator || isGuardedAtClass;

  const routeHandlers: RouteHandlerInfo[] = [];
  const classBody = classNode["body"];
  const bodyItems =
    isAstNode(classBody) && Array.isArray(classBody["body"])
      ? classBody["body"]
      : [];

  for (const member of bodyItems) {
    if (!isAstNode(member) || member.type !== "MethodDefinition") {
      continue;
    }
    const methodDecorators = getDecoratorNodes(member);
    const hasRouteDecorator = methodDecorators.some((dec) => {
      const name = getDecoratorName(dec);
      return name !== undefined && NEST_ROUTE_DECORATORS.has(name);
    });
    if (!hasRouteDecorator) {
      continue;
    }

    const methodName = getPropertyName(member["key"]) ?? "(anonymous)";
    const keyNode = isAstNode(member["key"]) ? member["key"] : member;
    const methodOffset =
      typeof keyNode.start === "number"
        ? keyNode.start
        : typeof member.start === "number"
          ? member.start
          : classStart;
    const methodLine = lineNumberFromOffset(parsed.lineStarts, methodOffset);

    const isMethodPublic = methodDecorators.some((dec) => {
      const name = getDecoratorName(dec);
      return name !== undefined && options.publicDecorators.has(name);
    });
    const isMethodGuarded = methodDecorators.some((dec) =>
      matchesAnyConfiguredGuard(dec, options.customAuthGuards, bindings),
    );

    routeHandlers.push({
      name: methodName,
      line: methodLine,
      isCovered: isMethodPublic || isMethodGuarded,
    });
  }

  result.controllers.push({
    file: relPath,
    line: classLine,
    className,
    isClassCovered,
    routeHandlers,
  });
}

function inspectProviderObject(
  objNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
  parsed: ParsedFile,
  relPath: string,
  options: NestScanOptions,
  result: AppScanResult,
): void {
  const provideProp = getObjectProperty(objNode, "provide");
  if (provideProp === undefined) {
    return;
  }
  const token = getProviderTokenName(provideProp["value"]);
  if (token === undefined) {
    return;
  }

  const useClassProp = getObjectProperty(objNode, "useClass");
  const useValueProp = getObjectProperty(objNode, "useValue");
  const useFactoryProp = getObjectProperty(objNode, "useFactory");
  const useExistingProp = getObjectProperty(objNode, "useExisting");

  const hasBinding =
    useClassProp !== undefined ||
    useValueProp !== undefined ||
    useFactoryProp !== undefined ||
    useExistingProp !== undefined;

  if (!hasBinding) {
    return;
  }

  if (options.customValidationProviders.size > 0) {
    const matchesCustomValidationProvider =
      options.customValidationProviders.has(token) ||
      (useClassProp !== undefined &&
        matchesConfiguredReference(
          useClassProp["value"],
          options.customValidationProviders,
          bindings,
        )) ||
      (useExistingProp !== undefined &&
        matchesConfiguredReference(
          useExistingProp["value"],
          options.customValidationProviders,
          bindings,
        )) ||
      (useValueProp !== undefined &&
        matchesConfiguredReference(
          useValueProp["value"],
          options.customValidationProviders,
          bindings,
        )) ||
      (useFactoryProp !== undefined &&
        subtreeReferencesConfiguredName(
          useFactoryProp["value"],
          options.customValidationProviders,
          bindings,
        ));

    if (matchesCustomValidationProvider) {
      result.hasStrictGlobalValidationPipe = true;
    }
  }

  if (token === "APP_FILTER") {
    result.hasGlobalFilter = true;
    return;
  }

  if (token === "APP_GUARD") {
    result.hasGlobalGuard = true;
    return;
  }

  if (token === "APP_PIPE") {
    result.hasAnyGlobalValidationPipe = true;

    if (useValueProp !== undefined) {
      inspectValidationPipeExpression(
        useValueProp["value"],
        bindings,
        parsed,
        relPath,
        result,
      );
      return;
    }

    if (useClassProp !== undefined) {
      const classExpr = unwrapExpression(useClassProp["value"]);
      if (classExpr !== undefined && isBuiltInValidationPipeCallee(classExpr)) {
        const start = typeof objNode.start === "number" ? objNode.start : 0;
        result.nonStrictValidationPipes.push({
          file: relPath,
          line: lineNumberFromOffset(parsed.lineStarts, start),
          reason:
            "`APP_PIPE` registered with bare `useClass: ValidationPipe` does not enable `whitelist: true` and `forbidNonWhitelisted: true`",
        });
      } else {
        result.hasStrictGlobalValidationPipe = true;
      }
      return;
    }

    if (useFactoryProp !== undefined) {
      let foundBuiltInPipe = false;
      walkAst(useFactoryProp["value"], {
        enter(inner) {
          if (
            inner.type === "NewExpression" &&
            isBuiltInValidationPipeCallee(inner["callee"])
          ) {
            foundBuiltInPipe = true;
            inspectValidationPipeExpression(inner, bindings, parsed, relPath, result);
          }
        },
      });
      if (!foundBuiltInPipe) {
        result.hasStrictGlobalValidationPipe = true;
      }
      return;
    }

    if (useExistingProp !== undefined) {
      result.hasStrictGlobalValidationPipe = true;
    }
  }
}

function scanNestFile(
  parsed: ParsedFile,
  relPath: string,
  options: NestScanOptions,
  result: AppScanResult,
): void {
  if (!isAstNode(parsed.program)) {
    return;
  }
  const programNode = parsed.program;
  const bindings = collectLocalConstBindings(programNode);

  walkAst(programNode, {
    enter(node) {
      if (node.type === "Decorator") {
        const decName = getDecoratorName(node);
        if (
          decName !== undefined &&
          options.customValidationDecorators.has(decName)
        ) {
          result.hasStrictGlobalValidationPipe = true;
        }
        if (decName === "Module") {
          inspectModuleDecoratorProviders(node, bindings, options, result);
        }
      } else if (
        node.type === "ClassDeclaration" ||
        node.type === "ClassExpression"
      ) {
        inspectControllerClass(node, bindings, parsed, relPath, options, result);
      } else if (node.type === "CallExpression") {
        const calleeName = getCalleeName(node);
        const chain = getMemberChain(node["callee"]);
        const methodName =
          chain !== undefined && chain.length > 0
            ? chain[chain.length - 1]
            : undefined;
        const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];

        if (
          calleeName !== undefined &&
          (calleeName === "NestFactory.create" ||
            calleeName === "NestFactory.createMicroservice" ||
            calleeName === "NestFactory.createApplicationContext" ||
            calleeName.endsWith(".NestFactory.create"))
        ) {
          result.hasNestFactoryCreate = true;
          if (result.anchorFile === undefined) {
            const start = typeof node.start === "number" ? node.start : 0;
            result.anchorFile = relPath;
            result.anchorLine = lineNumberFromOffset(parsed.lineStarts, start);
          }
        }

        if (methodName === "enableShutdownHooks") {
          result.hasShutdownHooks = true;
        }

        if (methodName === "useGlobalPipes" && args.length > 0) {
          for (const arg of args) {
            inspectValidationPipeExpression(arg, bindings, parsed, relPath, result);
          }
        }

        if (
          methodName === "useGlobalInterceptors" &&
          args.length > 0 &&
          options.customValidationProviders.size > 0
        ) {
          for (const arg of args) {
            if (
              matchesConfiguredReference(
                arg,
                options.customValidationProviders,
                bindings,
              )
            ) {
              result.hasStrictGlobalValidationPipe = true;
            }
          }
        }

        if (methodName === "useGlobalFilters" && args.length > 0) {
          result.hasGlobalFilter = true;
        }

        if (methodName === "useGlobalGuards" && args.length > 0) {
          result.hasGlobalGuard = true;
        }

        if (
          options.customValidationFunctions.size > 0 &&
          ((calleeName !== undefined &&
            options.customValidationFunctions.has(calleeName)) ||
            (methodName !== undefined &&
              options.customValidationFunctions.has(methodName)))
        ) {
          result.hasStrictGlobalValidationPipe = true;
        }
      } else if (node.type === "ObjectExpression") {
        inspectProviderObject(node, bindings, parsed, relPath, options, result);
      }
    },
  });
}

export const nestBootstrapInvariantsRule: Rule = {
  code: NEST_001_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title: "Enforce NestJS bootstrap safety invariants",
  description:
    "Auto-enabled when `@nestjs/core` is found in any non-ignored `package.json` (or when `nestjs.enabled` is `true`). Scans non-test TypeScript files in each NestJS app's source directory to verify `enableShutdownHooks()`, global strict `ValidationPipe` (`whitelist: true` and `forbidNonWhitelisted: true`) or custom `APP_PIPE` / `nestjs.customValidationDecorators` / `nestjs.customValidationProviders` / `nestjs.customValidationFunctions`, global exception filter, and global auth guard (or per-controller `@UseGuards(...)` coverage when `nestjs.customAuthGuards` is configured, respecting `nestjs.publicDecorators` and `nestjs.publicControllers`).",
  remediation: NEST_001_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "nestjs.enabled",
    "nestjs.srcDir",
    "nestjs.modulesDir",
    "nestjs.mainFile",
    "nestjs.requireGlobalAuthGuard",
    "nestjs.customValidationDecorators",
    "nestjs.customValidationProviders",
    "nestjs.customValidationFunctions",
    "nestjs.customAuthGuards",
    "nestjs.publicDecorators",
    "nestjs.publicControllers",
    "rules.NEST-001",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      "",
      "async function bootstrap() {",
      "  const app = await NestFactory.create(AppModule);",
      "  await app.listen(3000);",
      "}",
      "bootstrap();",
    ].join("\n"),
    good: [
      "import { ValidationPipe } from '@nestjs/common';",
      "import { NestFactory } from '@nestjs/core';",
      "import { AppModule } from './app.module';",
      "import { GlobalExceptionFilter } from './filters/global-exception.filter';",
      "import { JwtAuthGuard } from './guards/jwt-auth.guard';",
      "",
      "async function bootstrap() {",
      "  const app = await NestFactory.create(AppModule);",
      "  app.enableShutdownHooks();",
      "  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));",
      "  app.useGlobalFilters(new GlobalExceptionFilter());",
      "  app.useGlobalGuards(new JwtAuthGuard());",
      "  await app.listen(3000);",
      "}",
      "bootstrap();",
    ].join("\n"),
  },
  docsUrl: NEST_001_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const discovered = discoverNestAppTargets(context);
    if (discovered.length === 0) {
      return [];
    }

    const astCache = getAstCache(context);
    const nestConfig = context.config.nestjs;
    const requireGlobalAuthGuard = nestConfig.requireGlobalAuthGuard ?? true;

    const scanOptions: NestScanOptions = {
      customValidationDecorators: normalizeNameSet(
        nestConfig.customValidationDecorators,
        true,
      ),
      customValidationProviders: normalizeNameSet(
        nestConfig.customValidationProviders,
        false,
      ),
      customValidationFunctions: normalizeNameSet(
        nestConfig.customValidationFunctions,
        false,
      ),
      customAuthGuards: normalizeNameSet(nestConfig.customAuthGuards, false),
      publicDecorators: normalizeNameSet(
        nestConfig.publicDecorators ?? DEFAULT_PUBLIC_DECORATORS,
        true,
      ),
      publicControllers: nestConfig.publicControllers ?? [],
    };

    const guardListLabel = [...scanOptions.customAuthGuards].join(", ");
    const firstGuardName = [...scanOptions.customAuthGuards][0] ?? "AuthGuard";
    const firstPublicName = [...scanOptions.publicDecorators][0] ?? "Public";

    const violations: Violation[] = [];

    for (const { target, requireFactoryIfNotDep } of discovered) {
      const scan: AppScanResult = {
        hasNestFactoryCreate: false,
        hasShutdownHooks: false,
        hasStrictGlobalValidationPipe: false,
        hasAnyGlobalValidationPipe: false,
        nonStrictValidationPipes: [],
        hasGlobalFilter: false,
        hasGlobalGuard: false,
        controllers: [],
      };

      for (const relPath of target.files) {
        const safePath = resolveSafePathWithinCwd(context.cwd, relPath);
        if (safePath === null) {
          continue;
        }
        const parsed = astCache.parseFile(safePath, relPath);
        if (parsed !== null) {
          scanNestFile(parsed, relPath, scanOptions, scan);
        }
      }

      if (requireFactoryIfNotDep && !scan.hasNestFactoryCreate) {
        continue;
      }

      const mainCandidate = target.files.find(
        (file) => file === "main.ts" || file.endsWith("/main.ts"),
      );
      const reportFile =
        target.configuredMainFile ??
        scan.anchorFile ??
        mainCandidate ??
        target.fallbackFile;
      const reportLine =
        reportFile === scan.anchorFile && scan.anchorLine !== undefined
          ? scan.anchorLine
          : 1;

      if (!scan.hasShutdownHooks) {
        violations.push({
          code: NEST_001_CODE,
          severity: context.severity,
          file: reportFile,
          line: reportLine,
          message:
            "NestJS application is missing `app.enableShutdownHooks()` for graceful shutdown.",
          fix: "Call `app.enableShutdownHooks()` during application bootstrap (or inside your shared `setupApp(app)` helper).",
          docsUrl: NEST_001_DOCS_URL,
        });
      }

      if (scan.nonStrictValidationPipes.length > 0) {
        for (const finding of scan.nonStrictValidationPipes) {
          violations.push({
            code: NEST_001_CODE,
            severity: context.severity,
            file: finding.file,
            line: finding.line,
            message: `NestJS global validation pipe is not strict: ${finding.reason}.`,
            fix: "Configure `new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` (or register a custom strict validation pipe via `useGlobalPipes` / `APP_PIPE`).",
            docsUrl: NEST_001_DOCS_URL,
          });
        }
      } else if (!scan.hasStrictGlobalValidationPipe) {
        violations.push({
          code: NEST_001_CODE,
          severity: context.severity,
          file: reportFile,
          line: reportLine,
          message:
            "NestJS application is missing a global validation pipe (`useGlobalPipes` or `APP_PIPE`).",
          fix: "Register `app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))` or provide a strict `APP_PIPE` (or use/register a configured `nestjs.customValidationDecorators` / `nestjs.customValidationProviders` validator).",
          docsUrl: NEST_001_DOCS_URL,
        });
      }

      if (!scan.hasGlobalFilter) {
        violations.push({
          code: NEST_001_CODE,
          severity: context.severity,
          file: reportFile,
          line: reportLine,
          message:
            "NestJS application is missing a global exception filter (`useGlobalFilters` or `APP_FILTER`).",
          fix: "Register a global exception filter via `app.useGlobalFilters(new AllExceptionsFilter())` or `{ provide: APP_FILTER, useClass: AllExceptionsFilter }`.",
          docsUrl: NEST_001_DOCS_URL,
        });
      }

      if (requireGlobalAuthGuard && !scan.hasGlobalGuard) {
        if (scanOptions.customAuthGuards.size === 0) {
          violations.push({
            code: NEST_001_CODE,
            severity: context.severity,
            file: reportFile,
            line: reportLine,
            message:
              "NestJS application is missing a global auth guard (`useGlobalGuards` or `APP_GUARD`).",
            fix: "Register a default-deny auth guard via `app.useGlobalGuards(...)` or `{ provide: APP_GUARD, useClass: ... }` (or configure `nestjs.customAuthGuards` for per-controller guard enforcement, or set `nestjs.requireGlobalAuthGuard: false` if intentionally opted out).",
            docsUrl: NEST_001_DOCS_URL,
          });
        } else {
          for (const ctrl of scan.controllers) {
            if (ctrl.isClassCovered) {
              continue;
            }
            if (ctrl.routeHandlers.length === 0) {
              violations.push({
                code: NEST_001_CODE,
                severity: context.severity,
                file: ctrl.file,
                line: ctrl.line,
                message: `NestJS controller \`${ctrl.className}\` is missing an auth guard (\`${guardListLabel}\`) or public decorator.`,
                fix: `Add \`@UseGuards(${firstGuardName})\` to \`${ctrl.className}\` (or mark it public with \`@${firstPublicName}()\` or \`nestjs.publicControllers\`).`,
                docsUrl: NEST_001_DOCS_URL,
              });
              continue;
            }
            const uncoveredHandlers = ctrl.routeHandlers.filter(
              (handler) => !handler.isCovered,
            );
            if (uncoveredHandlers.length === 0) {
              continue;
            }
            if (uncoveredHandlers.length === ctrl.routeHandlers.length) {
              violations.push({
                code: NEST_001_CODE,
                severity: context.severity,
                file: ctrl.file,
                line: ctrl.line,
                message: `NestJS controller \`${ctrl.className}\` is missing an auth guard (\`${guardListLabel}\`) or public decorator on the class or its route handlers.`,
                fix: `Add \`@UseGuards(${firstGuardName})\` to \`${ctrl.className}\` or each route handler (or mark intentionally public endpoints with \`@${firstPublicName}()\` or \`nestjs.publicControllers\`).`,
                docsUrl: NEST_001_DOCS_URL,
              });
            } else {
              for (const handler of uncoveredHandlers) {
                violations.push({
                  code: NEST_001_CODE,
                  severity: context.severity,
                  file: ctrl.file,
                  line: handler.line,
                  message: `NestJS route handler \`${ctrl.className}.${handler.name}\` is missing an auth guard (\`${guardListLabel}\`) or public decorator.`,
                  fix: `Add \`@UseGuards(${firstGuardName})\` or \`@${firstPublicName}()\` to \`${ctrl.className}.${handler.name}\` (or guard the \`${ctrl.className}\` class).`,
                  docsUrl: NEST_001_DOCS_URL,
                });
              }
            }
          }
        }
      }
    }

    return violations;
  },
};
