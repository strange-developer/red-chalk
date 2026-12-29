import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
  getCalleeName,
  getMemberChain,
  getObjectProperty,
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

export const NEST_001_REMEDIATION =
  "Ensure every NestJS application enables `app.enableShutdownHooks()`, registers a global strict `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })` (or custom validation `APP_PIPE`), registers a global exception filter (`useGlobalFilters` or `APP_FILTER`), and registers a global auth guard (`useGlobalGuards` or `APP_GUARD`, unless `nestjs.requireGlobalAuthGuard: false`).";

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

function inspectProviderObject(
  objNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
  parsed: ParsedFile,
  relPath: string,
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
  result: AppScanResult,
): void {
  const programNode = parsed.program as unknown as AstNode;
  const bindings = collectLocalConstBindings(programNode);

  walkAst(programNode, {
    enter(node) {
      if (node.type === "CallExpression") {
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

        if (methodName === "useGlobalFilters" && args.length > 0) {
          result.hasGlobalFilter = true;
        }

        if (methodName === "useGlobalGuards" && args.length > 0) {
          result.hasGlobalGuard = true;
        }
      } else if (node.type === "ObjectExpression") {
        inspectProviderObject(node, bindings, parsed, relPath, result);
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
    "Auto-enabled when `@nestjs/core` is found in any non-ignored `package.json` (or when `nestjs.enabled` is `true`). Scans non-test TypeScript files in each NestJS app's source directory to verify `enableShutdownHooks()`, global strict `ValidationPipe` (`whitelist: true` and `forbidNonWhitelisted: true`) or custom `APP_PIPE`, global exception filter, and global auth guard.",
  remediation: NEST_001_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "nestjs.enabled",
    "nestjs.srcDir",
    "nestjs.modulesDir",
    "nestjs.mainFile",
    "nestjs.requireGlobalAuthGuard",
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
    const requireGlobalAuthGuard =
      context.config.nestjs.requireGlobalAuthGuard ?? true;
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
      };

      for (const relPath of target.files) {
        const safePath = resolveSafePathWithinCwd(context.cwd, relPath);
        if (safePath === null) {
          continue;
        }
        const parsed = astCache.parseFile(safePath, relPath);
        if (parsed !== null) {
          scanNestFile(parsed, relPath, scan);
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
          fix: "Register `app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }))` or provide a strict `APP_PIPE` in your root module.",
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
        violations.push({
          code: NEST_001_CODE,
          severity: context.severity,
          file: reportFile,
          line: reportLine,
          message:
            "NestJS application is missing a global auth guard (`useGlobalGuards` or `APP_GUARD`).",
          fix: "Register a default-deny auth guard via `app.useGlobalGuards(...)` or `{ provide: APP_GUARD, useClass: ... }` (or set `nestjs.requireGlobalAuthGuard: false` if intentionally opted out).",
          docsUrl: NEST_001_DOCS_URL,
        });
      }
    }

    return violations;
  },
};
