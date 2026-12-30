import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { RuleContext } from "./types.ts";

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const JS_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs"]);
const JSX_EXTENSIONS = new Set([".tsx", ".jsx"]);
const HTML_EXTENSIONS = new Set([".html", ".htm"]);

const DECLARATION_FILE_PATTERN = /\.d\.(ts|mts|cts)$/i;
const TEST_FILE_PATTERN =
  /(?:\.(?:spec|test|bench)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$|(?:^|\/)(?:__tests__|tests?|e2e)\/.*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$|(?:^|\/)[^/]*(?:test-helpers?|test-harness|test-utils|test-fixtures?)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$)/i;
const INTEGRATION_TEST_PATTERN =
  /(?:\.integration\.(?:spec|test)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$|(?:^|\/)(?:tests?|__tests__)\/integration\/.*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$|(?:^|\/)integration\/.*\.(?:spec|test)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$)/i;
const ROLLBACK_SQL_PATTERN =
  /(?:^|\/)(?:[^/]+\.down\.sql|down\.sql|(?:.*\/)?(?:rollback|rollbacks|down)\/[^/]+\.sql)$/i;
const MANIFEST_BUILD_EXCLUDED_SEGMENTS = new Set([
  ".vite",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  "build",
  "out",
  "dist",
  "node_modules",
]);
const MIGRATION_DIR_NAMES = new Set(["migrations", "drizzle"]);

export function toPosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function toPosixRelative(cwd: string, absPath: string): string {
  return toPosixPath(path.relative(cwd, absPath));
}

export function isWithinDirectory(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function resolveSafePathWithinCwd(
  cwd: string,
  targetPath: string,
): string | null {
  try {
    const realCwd = realpathSync(cwd);
    const resolvedTarget = path.resolve(cwd, targetPath);
    const realTarget = realpathSync(resolvedTarget);
    if (!isWithinDirectory(realTarget, realCwd)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

export function isIgnoredPath(
  relPath: string,
  ignorePatterns: readonly string[],
): boolean {
  const normalizedRel = toPosixPath(relPath);
  const segments = normalizedRel.split("/");
  for (const pattern of ignorePatterns) {
    const normalized = pattern.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (normalized.length === 0) {
      continue;
    }
    if (
      normalizedRel === normalized ||
      normalizedRel.startsWith(`${normalized}/`) ||
      (!normalized.includes("/") && segments.includes(normalized))
    ) {
      return true;
    }
  }
  return false;
}

export function isDeclarationFile(relPath: string): boolean {
  return DECLARATION_FILE_PATTERN.test(toPosixPath(relPath));
}

export function isTestFile(relPath: string): boolean {
  return TEST_FILE_PATTERN.test(toPosixPath(relPath));
}

export function isIntegrationTestFile(relPath: string): boolean {
  return INTEGRATION_TEST_PATTERN.test(toPosixPath(relPath));
}

export function isTypeScriptFile(relPath: string): boolean {
  const normalized = toPosixPath(relPath);
  if (isDeclarationFile(normalized)) {
    return false;
  }
  return TS_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase());
}

export function isJavaScriptFile(relPath: string): boolean {
  const normalized = toPosixPath(relPath);
  return JS_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase());
}

export function isCodeFile(relPath: string): boolean {
  return isTypeScriptFile(relPath) || isJavaScriptFile(relPath);
}

export function isNonTestCodeFile(relPath: string): boolean {
  return isCodeFile(relPath) && !isTestFile(relPath);
}

export function isJsxFile(relPath: string): boolean {
  return JSX_EXTENSIONS.has(path.posix.extname(toPosixPath(relPath)).toLowerCase());
}

export function isSqlFile(relPath: string): boolean {
  return path.posix.extname(toPosixPath(relPath)).toLowerCase() === ".sql";
}

export function isRollbackSqlFile(relPath: string): boolean {
  return ROLLBACK_SQL_PATTERN.test(toPosixPath(relPath));
}

export function isForwardSqlMigrationFile(relPath: string): boolean {
  return isSqlFile(relPath) && !isRollbackSqlFile(relPath);
}

export function isHtmlFile(relPath: string): boolean {
  return HTML_EXTENSIONS.has(path.posix.extname(toPosixPath(relPath)).toLowerCase());
}

export function isWebManifestCandidateFile(relPath: string): boolean {
  const normalized = toPosixPath(relPath);
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg !== undefined && MANIFEST_BUILD_EXCLUDED_SEGMENTS.has(seg)) {
      return false;
    }
  }
  const base = path.posix.basename(normalized).toLowerCase();
  return (
    base === "manifest.webmanifest" ||
    base === "site.webmanifest" ||
    base === "manifest.json"
  );
}

export function isWebAppManifestJson(rawContent: string): boolean {
  try {
    const parsed: unknown = JSON.parse(rawContent);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    // Browser extensions (Chrome/Firefox WebExtensions) use manifest_version.
    if ("manifest_version" in parsed) {
      return false;
    }
    return true;
  } catch {
    // Malformed JSON should still be reported by PWA-001 when explicitly a manifest candidate.
    return !/"manifest_version"\s*:/.test(rawContent);
  }
}

export function readTextFileSafe(absPath: string): string | undefined {
  try {
    if (!statSync(absPath).isFile()) {
      return undefined;
    }
    return readFileSync(absPath, "utf8");
  } catch {
    return undefined;
  }
}

export interface WalkFilesOptions {
  readonly cwd?: string;
  readonly ignore?: readonly string[];
  readonly predicate?: (relPath: string) => boolean;
}

function walkDirRecursive(
  dir: string,
  baseCwd: string,
  ignore: readonly string[],
  predicate: ((relPath: string) => boolean) | undefined,
  out: string[],
): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = toPosixRelative(baseCwd, fullPath);
    if (isIgnoredPath(relPath, ignore)) {
      continue;
    }
    if (entry.isDirectory()) {
      walkDirRecursive(fullPath, baseCwd, ignore, predicate, out);
    } else if (entry.isFile()) {
      if (predicate === undefined || predicate(relPath)) {
        out.push(relPath);
      }
    }
  }
}

export function walkFiles(
  rootDir: string,
  options: WalkFilesOptions = {},
): readonly string[] {
  const baseCwd = options.cwd ?? rootDir;
  let realBaseCwd: string;
  try {
    realBaseCwd = realpathSync(baseCwd);
  } catch {
    return [];
  }
  const realRoot = resolveSafePathWithinCwd(realBaseCwd, rootDir);
  if (realRoot === null) {
    return [];
  }
  const ignore = options.ignore ?? [];
  const out: string[] = [];
  walkDirRecursive(realRoot, realBaseCwd, ignore, options.predicate, out);
  return out.sort((a, b) => a.localeCompare(b));
}

export interface ResolveTargetFilesOptions {
  readonly predicate?: (relPath: string) => boolean;
  readonly rootDir?: string;
  readonly respectChangedOnly?: boolean;
}

export function resolveTargetFiles(
  context: RuleContext,
  options: ResolveTargetFilesOptions = {},
): readonly string[] {
  const { cwd, config, changedOnly, changedFiles } = context;
  const respectChangedOnly = options.respectChangedOnly ?? true;
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return [];
  }
  const safeRoot = resolveSafePathWithinCwd(realCwd, options.rootDir ?? ".");
  if (safeRoot === null) {
    return [];
  }
  const relRootPrefix =
    options.rootDir !== undefined ? toPosixRelative(realCwd, safeRoot) : "";

  if (respectChangedOnly && changedOnly) {
    const files = changedFiles ?? [];
    const results: string[] = [];
    for (const rawFile of files) {
      const safeFile = resolveSafePathWithinCwd(realCwd, rawFile);
      if (safeFile === null || !isWithinDirectory(safeFile, safeRoot)) {
        continue;
      }
      try {
        if (!statSync(safeFile).isFile()) {
          continue;
        }
      } catch {
        continue;
      }
      const canonicalRelPath = toPosixRelative(realCwd, safeFile);
      const rawRelPath = toPosixPath(rawFile);
      const relPath =
        rawRelPath.startsWith("..") || path.isAbsolute(rawFile)
          ? canonicalRelPath
          : rawRelPath;
      if (
        isIgnoredPath(relPath, config.ignore) ||
        isIgnoredPath(canonicalRelPath, config.ignore)
      ) {
        continue;
      }
      if (
        relRootPrefix.length > 0 &&
        relRootPrefix !== "." &&
        relPath !== relRootPrefix &&
        !relPath.startsWith(`${relRootPrefix}/`)
      ) {
        continue;
      }
      if (options.predicate !== undefined && !options.predicate(relPath)) {
        continue;
      }
      results.push(relPath);
    }
    return results.sort((a, b) => a.localeCompare(b));
  }

  return walkFiles(safeRoot, {
    cwd: realCwd,
    ignore: config.ignore,
    ...(options.predicate !== undefined ? { predicate: options.predicate } : {}),
  });
}

export interface MigrationGroup {
  readonly root: string;
  readonly files: readonly string[];
}

export interface DiscoverSqlMigrationsOptions {
  readonly respectChangedOnly?: boolean;
}

function collectMigrationRoots(
  dir: string,
  cwd: string,
  ignore: readonly string[],
  roots: string[],
): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    const relPath = toPosixRelative(cwd, fullPath);
    if (isIgnoredPath(relPath, ignore)) {
      continue;
    }
    if (MIGRATION_DIR_NAMES.has(entry.name.toLowerCase())) {
      roots.push(relPath);
      // Do not descend into child folders for nested root detection; all
      // forward SQL files under this migration root belong to this single group.
      continue;
    }
    collectMigrationRoots(fullPath, cwd, ignore, roots);
  }
}

export function discoverSqlMigrations(
  context: RuleContext,
  options: DiscoverSqlMigrationsOptions = {},
): readonly MigrationGroup[] {
  const { cwd, config, changedOnly, changedFiles } = context;
  const respectChangedOnly = options.respectChangedOnly ?? false;
  const changedSet =
    respectChangedOnly && changedOnly
      ? new Set((changedFiles ?? []).map((file) => toPosixPath(file)))
      : undefined;

  const filterFiles = (files: readonly string[]): readonly string[] => {
    if (changedSet === undefined) {
      return files;
    }
    return files.filter((file) => changedSet.has(file));
  };

  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return [];
  }

  if (config.database.migrationsDir !== undefined) {
    const safeMigrationsDir = resolveSafePathWithinCwd(
      realCwd,
      config.database.migrationsDir,
    );
    if (safeMigrationsDir === null) {
      return [];
    }
    const files = filterFiles(
      walkFiles(safeMigrationsDir, {
        cwd: realCwd,
        ignore: config.ignore,
        predicate: isForwardSqlMigrationFile,
      }),
    );
    if (files.length === 0) {
      return [];
    }
    return [
      {
        root: toPosixRelative(realCwd, safeMigrationsDir) || ".",
        files,
      },
    ];
  }

  const discoveredRoots: string[] = [];
  collectMigrationRoots(realCwd, realCwd, config.ignore, discoveredRoots);
  discoveredRoots.sort((a, b) => a.localeCompare(b));

  const groups: MigrationGroup[] = [];
  for (const root of discoveredRoots) {
    const safeRoot = resolveSafePathWithinCwd(realCwd, root);
    if (safeRoot === null) {
      continue;
    }
    const files = filterFiles(
      walkFiles(safeRoot, {
        cwd: realCwd,
        ignore: config.ignore,
        predicate: isForwardSqlMigrationFile,
      }),
    );
    if (files.length > 0) {
      groups.push({ root, files });
    }
  }

  return groups;
}

export function flattenMigrationGroups(
  groups: readonly MigrationGroup[],
): readonly string[] {
  const out: string[] = [];
  for (const group of groups) {
    out.push(...group.files);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export function discoverPackageJsonFiles(
  cwd: string,
  ignore: readonly string[],
): readonly string[] {
  return walkFiles(cwd, {
    cwd,
    ignore,
    predicate: (relPath) => path.posix.basename(relPath) === "package.json",
  });
}
