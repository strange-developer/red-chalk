import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { RedChalkError } from "./errors.ts";
import {
  isRuleSetting,
  type DatabaseConfig,
  type FinopsConfig,
  type NestjsConfig,
  type PwaConfig,
  type QueuesConfig,
  type RedChalkConfig,
  type ResolvedRedChalkConfig,
  type RuleSetting,
  type SecurityConfig,
  type Tier,
  type UxConfig,
  type UxViewport,
} from "./types.ts";

export const DEFAULT_CONFIG_FILE = "red-chalk.config.ts";

export const DEFAULT_IGNORE: readonly string[] = [
  "node_modules",
  "dist",
  ".git",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
  ".output",
  ".vite",
  ".turbo",
  ".vercel",
  ".parcel-cache",
];

const MAX_SAFE_REGEX_LENGTH = 512;

interface QuantifierToken {
  readonly endIdx: number;
  readonly isRepeating: boolean;
}

function readRegexQuantifier(
  pattern: string,
  startIdx: number,
): QuantifierToken | null {
  if (startIdx >= pattern.length) {
    return null;
  }
  const ch = pattern[startIdx];
  if (ch === "+" || ch === "*") {
    const endIdx = pattern[startIdx + 1] === "?" ? startIdx + 2 : startIdx + 1;
    return { endIdx, isRepeating: true };
  }
  if (ch === "?") {
    const endIdx = pattern[startIdx + 1] === "?" ? startIdx + 2 : startIdx + 1;
    return { endIdx, isRepeating: false };
  }
  if (ch === "{") {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(startIdx));
    if (match === null) {
      return null;
    }
    const min = Number(match[1]);
    const max =
      match[2] === undefined
        ? min
        : match[2] === ""
          ? Number.POSITIVE_INFINITY
          : Number(match[2]);
    let endIdx = startIdx + match[0].length;
    if (pattern[endIdx] === "?") {
      endIdx += 1;
    }
    return { endIdx, isRepeating: max > 1 };
  }
  return null;
}

function assertSafeRegexPattern(pattern: string, fieldName: string): void {
  if (pattern.length > MAX_SAFE_REGEX_LENGTH) {
    throw new RedChalkError(
      `Invalid value for ${fieldName}: unsafe regular expression (exceeds maximum length of ${MAX_SAFE_REGEX_LENGTH} characters).`,
    );
  }

  let inCharClass = false;
  const groupStack: Array<{ hasQuantifier: boolean }> = [];

  const markEnclosingGroupsQuantified = (): void => {
    for (const group of groupStack) {
      group.hasQuantifier = true;
    }
  };

  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (inCharClass) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "]") {
        inCharClass = false;
        const quant = readRegexQuantifier(pattern, i + 1);
        if (quant !== null) {
          markEnclosingGroupsQuantified();
          i = quant.endIdx;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next !== undefined && next >= "1" && next <= "9") {
        throw new RedChalkError(
          `Invalid value for ${fieldName}: unsafe regular expression (backreference \`\\${next}\` is not allowed).`,
        );
      }
      if (next === "k" && pattern[i + 2] === "<") {
        throw new RedChalkError(
          `Invalid value for ${fieldName}: unsafe regular expression (named backreferences are not allowed).`,
        );
      }
      i += 2;
      const quant = readRegexQuantifier(pattern, i);
      if (quant !== null) {
        markEnclosingGroupsQuantified();
        i = quant.endIdx;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      i += 1;
      continue;
    }

    if (ch === "(") {
      groupStack.push({ hasQuantifier: false });
      i += 1;
      if (pattern[i] === "?") {
        i += 1;
        const marker = pattern[i];
        if (marker === ":" || marker === "=" || marker === "!") {
          i += 1;
        } else if (marker === "<") {
          if (pattern[i + 1] === "=" || pattern[i + 1] === "!") {
            i += 2;
          } else {
            const closeAngle = pattern.indexOf(">", i + 1);
            if (closeAngle !== -1) {
              i = closeAngle + 1;
            }
          }
        } else {
          const colonIdx = pattern.indexOf(":", i);
          if (
            colonIdx !== -1 &&
            /^[ims-]+$/.test(pattern.slice(i, colonIdx))
          ) {
            i = colonIdx + 1;
          }
        }
      }
      continue;
    }

    if (ch === ")") {
      const closedGroup = groupStack.pop();
      i += 1;
      const quant = readRegexQuantifier(pattern, i);
      if (quant !== null) {
        if (quant.isRepeating && closedGroup?.hasQuantifier === true) {
          throw new RedChalkError(
            `Invalid value for ${fieldName}: unsafe regular expression (nested quantifiers are not allowed).`,
          );
        }
        markEnclosingGroupsQuantified();
        i = quant.endIdx;
      }
      continue;
    }

    if (ch === "|" || ch === "^" || ch === "$") {
      i += 1;
      continue;
    }

    i += 1;
    const quant = readRegexQuantifier(pattern, i);
    if (quant !== null) {
      markEnclosingGroupsQuantified();
      i = quant.endIdx;
    }
  }
}

export function compileSafeRegex(
  pattern: string,
  fieldName: string,
  flags = "i",
): RegExp {
  assertSafeRegexPattern(pattern, fieldName);
  try {
    return new RegExp(pattern, flags);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Invalid value for ${fieldName}: invalid regular expression (${detail}).`,
      { cause: error },
    );
  }
}

export const DEFAULT_TENANT_COLUMNS = [
  "tenant_id",
  "organization_id",
  "org_id",
  "workspace_id",
] as const;

export const DEFAULT_CONFIG: ResolvedRedChalkConfig = {
  tiers: {
    static: true,
    arch: true,
    ux: true,
  },
  rules: {},
  ignore: DEFAULT_IGNORE,
  database: {},
  queues: {},
  nestjs: {},
  ux: {
    headless: true,
  },
  pwa: {},
  security: {},
  finops: {},
};

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "tiers",
  "rules",
  "ignore",
  "database",
  "queues",
  "nestjs",
  "ux",
  "pwa",
  "security",
  "finops",
  "localRulesDir",
  "statsFile",
]);

const DATABASE_DIALECTS = new Set(["postgres", "mysql", "sqlite"]);
const QUEUE_PROVIDERS = new Set(["bullmq", "pg-boss", "sqs", "custom"]);

export function defineConfig(config: RedChalkConfig): RedChalkConfig {
  return config;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  sectionLabel: string,
  configPath: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new RedChalkError(
        `Unknown key "${key}" in ${sectionLabel} of ${configPath}.`,
      );
    }
  }
}

function readOptionalString(
  raw: Record<string, unknown>,
  key: string,
  sectionLabel: string,
  configPath: string,
): string | undefined {
  const value = raw[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new RedChalkError(
      `Invalid value for ${sectionLabel}.${key} in ${configPath}: expected a string.`,
    );
  }
  return value;
}

function readOptionalBoolean(
  raw: Record<string, unknown>,
  key: string,
  sectionLabel: string,
  configPath: string,
): boolean | undefined {
  const value = raw[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new RedChalkError(
      `Invalid value for ${sectionLabel}.${key} in ${configPath}: expected a boolean.`,
    );
  }
  return value;
}

function readOptionalStringArray(
  raw: Record<string, unknown>,
  key: string,
  sectionLabel: string,
  configPath: string,
): readonly string[] | undefined {
  const value = raw[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new RedChalkError(
      `Invalid value for ${sectionLabel}.${key} in ${configPath}: expected an array of strings.`,
    );
  }
  return [...value];
}

function readOptionalNumber(
  raw: Record<string, unknown>,
  key: string,
  sectionLabel: string,
  configPath: string,
  bounds?: { readonly min?: number; readonly positive?: boolean },
): number | undefined {
  const value = raw[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RedChalkError(
      `Invalid value for ${sectionLabel}.${key} in ${configPath}: expected a finite number.`,
    );
  }
  if (bounds?.positive && value <= 0) {
    throw new RedChalkError(
      `Invalid value for ${sectionLabel}.${key} in ${configPath}: expected a positive number.`,
    );
  }
  if (bounds?.min !== undefined && value < bounds.min) {
    throw new RedChalkError(
      `Invalid value for ${sectionLabel}.${key} in ${configPath}: expected a number >= ${bounds.min}.`,
    );
  }
  return value;
}

function readOptionalHttpStatusArray(
  raw: Record<string, unknown>,
  key: string,
  sectionLabel: string,
  configPath: string,
): readonly number[] | undefined {
  const value = raw[key];
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.some(
      (item) =>
        typeof item !== "number" ||
        !Number.isInteger(item) ||
        item < 100 ||
        item > 599,
    )
  ) {
    throw new RedChalkError(
      `Invalid value for ${sectionLabel}.${key} in ${configPath}: expected an array of HTTP status integers (100-599).`,
    );
  }
  return [...value];
}

function validateTiers(
  raw: unknown,
  configPath: string,
): Readonly<Record<Tier, boolean>> {
  const tiers: Record<Tier, boolean> = { ...DEFAULT_CONFIG.tiers };
  if (raw === undefined) {
    return tiers;
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "tiers" section in ${configPath}: expected an object.`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (key !== "static" && key !== "arch" && key !== "ux") {
      throw new RedChalkError(
        `Unknown tier "${key}" in ${configPath}. Valid tiers: static, arch, ux.`,
      );
    }
    const val = raw[key];
    if (val !== undefined) {
      if (typeof val !== "boolean") {
        throw new RedChalkError(
          `Invalid value for tiers.${key} in ${configPath}: expected a boolean.`,
        );
      }
      tiers[key] = val;
    }
  }
  return tiers;
}

function validateRules(
  raw: unknown,
  configPath: string,
): Readonly<Record<string, RuleSetting>> {
  if (raw === undefined) {
    return {};
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "rules" section in ${configPath}: expected an object.`,
    );
  }
  const rules: Record<string, RuleSetting> = {};
  for (const [code, setting] of Object.entries(raw)) {
    if (!isRuleSetting(setting)) {
      throw new RedChalkError(
        `Invalid setting for rule "${code}" in ${configPath}: expected "error", "warn", or "off".`,
      );
    }
    rules[code] = setting;
  }
  return rules;
}

function validateIgnore(raw: unknown, configPath: string): readonly string[] {
  if (raw === undefined) {
    return DEFAULT_CONFIG.ignore;
  }
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new RedChalkError(
      `Invalid "ignore" field in ${configPath}: expected an array of strings.`,
    );
  }
  return [
    ...DEFAULT_IGNORE,
    ...raw.filter((item) => !DEFAULT_IGNORE.includes(item)),
  ];
}

function validateDatabase(raw: unknown, configPath: string): DatabaseConfig {
  if (raw === undefined) {
    return DEFAULT_CONFIG.database;
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "database" section in ${configPath}: expected an object.`,
    );
  }
  assertAllowedKeys(
    raw,
    new Set([
      "schemaPath",
      "migrationsDir",
      "dialect",
      "tenantColumns",
      "rlsExemptTables",
      "financialColumnPattern",
      "financialColumnIgnore",
      "rlsForcePolicy",
    ]),
    "database",
    configPath,
  );

  const schemaPath = readOptionalString(raw, "schemaPath", "database", configPath);
  const migrationsDir = readOptionalString(
    raw,
    "migrationsDir",
    "database",
    configPath,
  );
  const dialect = readOptionalString(raw, "dialect", "database", configPath);
  if (dialect !== undefined && !DATABASE_DIALECTS.has(dialect)) {
    throw new RedChalkError(
      `Invalid value for database.dialect in ${configPath}: expected "postgres", "mysql", or "sqlite".`,
    );
  }
  const tenantColumns = readOptionalStringArray(
    raw,
    "tenantColumns",
    "database",
    configPath,
  );
  const rlsExemptTables = readOptionalStringArray(
    raw,
    "rlsExemptTables",
    "database",
    configPath,
  );
  const financialColumnPattern = readOptionalString(
    raw,
    "financialColumnPattern",
    "database",
    configPath,
  );
  if (financialColumnPattern !== undefined) {
    compileSafeRegex(
      financialColumnPattern,
      `database.financialColumnPattern in ${configPath}`,
    );
  }
  const financialColumnIgnore = readOptionalStringArray(
    raw,
    "financialColumnIgnore",
    "database",
    configPath,
  );
  const rlsForcePolicy = readOptionalString(
    raw,
    "rlsForcePolicy",
    "database",
    configPath,
  );
  if (
    rlsForcePolicy !== undefined &&
    rlsForcePolicy !== "no-force" &&
    rlsForcePolicy !== "force"
  ) {
    throw new RedChalkError(
      `Invalid value for database.rlsForcePolicy in ${configPath}: expected "no-force" or "force".`,
    );
  }

  return {
    ...(schemaPath !== undefined ? { schemaPath } : {}),
    ...(migrationsDir !== undefined ? { migrationsDir } : {}),
    ...(dialect === "postgres" || dialect === "mysql" || dialect === "sqlite"
      ? { dialect }
      : {}),
    ...(tenantColumns !== undefined ? { tenantColumns } : {}),
    ...(rlsExemptTables !== undefined ? { rlsExemptTables } : {}),
    ...(financialColumnPattern !== undefined ? { financialColumnPattern } : {}),
    ...(financialColumnIgnore !== undefined ? { financialColumnIgnore } : {}),
    ...(rlsForcePolicy === "no-force" || rlsForcePolicy === "force"
      ? { rlsForcePolicy }
      : {}),
  };
}

function validateQueues(raw: unknown, configPath: string): QueuesConfig {
  if (raw === undefined) {
    return DEFAULT_CONFIG.queues;
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "queues" section in ${configPath}: expected an object.`,
    );
  }
  assertAllowedKeys(
    raw,
    new Set(["provider", "dir", "requireBackoff"]),
    "queues",
    configPath,
  );

  const provider = readOptionalString(raw, "provider", "queues", configPath);
  if (provider !== undefined && !QUEUE_PROVIDERS.has(provider)) {
    throw new RedChalkError(
      `Invalid value for queues.provider in ${configPath}: expected "bullmq", "pg-boss", "sqs", or "custom".`,
    );
  }
  const dir = readOptionalString(raw, "dir", "queues", configPath);
  const requireBackoff = readOptionalBoolean(
    raw,
    "requireBackoff",
    "queues",
    configPath,
  );

  return {
    ...(provider === "bullmq" ||
    provider === "pg-boss" ||
    provider === "sqs" ||
    provider === "custom"
      ? { provider }
      : {}),
    ...(dir !== undefined ? { dir } : {}),
    ...(requireBackoff !== undefined ? { requireBackoff } : {}),
  };
}

function validateNestjs(raw: unknown, configPath: string): NestjsConfig {
  if (raw === undefined) {
    return DEFAULT_CONFIG.nestjs;
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "nestjs" section in ${configPath}: expected an object.`,
    );
  }
  assertAllowedKeys(
    raw,
    new Set([
      "enabled",
      "srcDir",
      "modulesDir",
      "mainFile",
      "requireGlobalAuthGuard",
      "customValidationDecorators",
      "customValidationProviders",
      "customValidationFunctions",
      "customAuthGuards",
      "publicDecorators",
      "publicControllers",
      "globalAllowedPaths",
      "maxControllerLines",
    ]),
    "nestjs",
    configPath,
  );

  const enabled = readOptionalBoolean(raw, "enabled", "nestjs", configPath);
  const srcDir = readOptionalString(raw, "srcDir", "nestjs", configPath);
  const modulesDir = readOptionalString(raw, "modulesDir", "nestjs", configPath);
  const mainFile = readOptionalString(raw, "mainFile", "nestjs", configPath);
  const requireGlobalAuthGuard = readOptionalBoolean(
    raw,
    "requireGlobalAuthGuard",
    "nestjs",
    configPath,
  );
  const customValidationDecorators = readOptionalStringArray(
    raw,
    "customValidationDecorators",
    "nestjs",
    configPath,
  );
  const customValidationProviders = readOptionalStringArray(
    raw,
    "customValidationProviders",
    "nestjs",
    configPath,
  );
  const customValidationFunctions = readOptionalStringArray(
    raw,
    "customValidationFunctions",
    "nestjs",
    configPath,
  );
  const customAuthGuards = readOptionalStringArray(
    raw,
    "customAuthGuards",
    "nestjs",
    configPath,
  );
  const publicDecorators = readOptionalStringArray(
    raw,
    "publicDecorators",
    "nestjs",
    configPath,
  );
  const publicControllers = readOptionalStringArray(
    raw,
    "publicControllers",
    "nestjs",
    configPath,
  );
  const globalAllowedPaths = readOptionalStringArray(
    raw,
    "globalAllowedPaths",
    "nestjs",
    configPath,
  );
  const maxControllerLines = readOptionalNumber(
    raw,
    "maxControllerLines",
    "nestjs",
    configPath,
    { positive: true },
  );

  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(srcDir !== undefined ? { srcDir } : {}),
    ...(modulesDir !== undefined ? { modulesDir } : {}),
    ...(mainFile !== undefined ? { mainFile } : {}),
    ...(requireGlobalAuthGuard !== undefined ? { requireGlobalAuthGuard } : {}),
    ...(customValidationDecorators !== undefined ? { customValidationDecorators } : {}),
    ...(customValidationProviders !== undefined ? { customValidationProviders } : {}),
    ...(customValidationFunctions !== undefined ? { customValidationFunctions } : {}),
    ...(customAuthGuards !== undefined ? { customAuthGuards } : {}),
    ...(publicDecorators !== undefined ? { publicDecorators } : {}),
    ...(publicControllers !== undefined ? { publicControllers } : {}),
    ...(globalAllowedPaths !== undefined ? { globalAllowedPaths } : {}),
    ...(maxControllerLines !== undefined ? { maxControllerLines } : {}),
  };
}

function validateUx(raw: unknown, configPath: string): UxConfig {
  if (raw === undefined) {
    return DEFAULT_CONFIG.ux;
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "ux" section in ${configPath}: expected an object.`,
    );
  }
  assertAllowedKeys(
    raw,
    new Set([
      "baseUrl",
      "viewports",
      "routes",
      "headless",
      "navigationTimeoutMs",
      "maxCls",
      "minTouchTargetPx",
      "allowedErrorStatuses",
      "apiPathPrefix",
    ]),
    "ux",
    configPath,
  );

  const baseUrl = readOptionalString(raw, "baseUrl", "ux", configPath);
  const headless = readOptionalBoolean(raw, "headless", "ux", configPath);
  const routes = readOptionalStringArray(raw, "routes", "ux", configPath);
  const navigationTimeoutMs = readOptionalNumber(
    raw,
    "navigationTimeoutMs",
    "ux",
    configPath,
    { positive: true },
  );
  const maxCls = readOptionalNumber(raw, "maxCls", "ux", configPath, { min: 0 });
  const minTouchTargetPx = readOptionalNumber(
    raw,
    "minTouchTargetPx",
    "ux",
    configPath,
    { positive: true },
  );
  const allowedErrorStatuses = readOptionalHttpStatusArray(
    raw,
    "allowedErrorStatuses",
    "ux",
    configPath,
  );
  const apiPathPrefix = readOptionalString(
    raw,
    "apiPathPrefix",
    "ux",
    configPath,
  );

  let viewports: readonly UxViewport[] | undefined;
  if (raw["viewports"] !== undefined) {
    const rawViewports = raw["viewports"];
    if (!Array.isArray(rawViewports)) {
      throw new RedChalkError(
        `Invalid value for ux.viewports in ${configPath}: expected an array of { width, height } objects.`,
      );
    }
    const parsed: UxViewport[] = [];
    for (const item of rawViewports) {
      if (
        !isPlainObject(item) ||
        typeof item["width"] !== "number" ||
        typeof item["height"] !== "number" ||
        !Number.isFinite(item["width"]) ||
        !Number.isFinite(item["height"]) ||
        item["width"] <= 0 ||
        item["height"] <= 0
      ) {
        throw new RedChalkError(
          `Invalid entry in ux.viewports of ${configPath}: each viewport must have positive numeric width and height.`,
        );
      }
      parsed.push({ width: item["width"], height: item["height"] });
    }
    viewports = parsed;
  }

  return {
    ...DEFAULT_CONFIG.ux,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(viewports !== undefined ? { viewports } : {}),
    ...(routes !== undefined ? { routes } : {}),
    ...(headless !== undefined ? { headless } : {}),
    ...(navigationTimeoutMs !== undefined ? { navigationTimeoutMs } : {}),
    ...(maxCls !== undefined ? { maxCls } : {}),
    ...(minTouchTargetPx !== undefined ? { minTouchTargetPx } : {}),
    ...(allowedErrorStatuses !== undefined ? { allowedErrorStatuses } : {}),
    ...(apiPathPrefix !== undefined ? { apiPathPrefix } : {}),
  };
}

function validatePwa(raw: unknown, configPath: string): PwaConfig {
  if (raw === undefined) {
    return DEFAULT_CONFIG.pwa ?? {};
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "pwa" section in ${configPath}: expected an object.`,
    );
  }
  assertAllowedKeys(
    raw,
    new Set([
      "enabled",
      "manifestPath",
      "swPath",
      "htmlFiles",
      "publicDir",
      "apiPathPrefix",
    ]),
    "pwa",
    configPath,
  );

  const enabled = readOptionalBoolean(raw, "enabled", "pwa", configPath);
  const manifestPath = readOptionalString(raw, "manifestPath", "pwa", configPath);
  const swPath = readOptionalString(raw, "swPath", "pwa", configPath);
  const htmlFiles = readOptionalStringArray(raw, "htmlFiles", "pwa", configPath);
  const publicDir = readOptionalString(raw, "publicDir", "pwa", configPath);
  const apiPathPrefix = readOptionalString(
    raw,
    "apiPathPrefix",
    "pwa",
    configPath,
  );

  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(manifestPath !== undefined ? { manifestPath } : {}),
    ...(swPath !== undefined ? { swPath } : {}),
    ...(htmlFiles !== undefined ? { htmlFiles } : {}),
    ...(publicDir !== undefined ? { publicDir } : {}),
    ...(apiPathPrefix !== undefined ? { apiPathPrefix } : {}),
  };
}

function validateSecurity(raw: unknown, configPath: string): SecurityConfig {
  if (raw === undefined) {
    return DEFAULT_CONFIG.security ?? {};
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "security" section in ${configPath}: expected an object.`,
    );
  }
  assertAllowedKeys(
    raw,
    new Set([
      "requireCsp",
      "allowUnsafeInlineScript",
      "requireHsts",
      "timingSafeHelper",
      "forbiddenStorageKeyPattern",
      "requireStrictZodRequests",
      "secretCanaryPaths",
    ]),
    "security",
    configPath,
  );

  const requireCsp = readOptionalBoolean(raw, "requireCsp", "security", configPath);
  const allowUnsafeInlineScript = readOptionalBoolean(
    raw,
    "allowUnsafeInlineScript",
    "security",
    configPath,
  );
  const requireHsts = readOptionalBoolean(
    raw,
    "requireHsts",
    "security",
    configPath,
  );
  const timingSafeHelper = readOptionalString(
    raw,
    "timingSafeHelper",
    "security",
    configPath,
  );
  const forbiddenStorageKeyPattern = readOptionalString(
    raw,
    "forbiddenStorageKeyPattern",
    "security",
    configPath,
  );
  if (forbiddenStorageKeyPattern !== undefined) {
    compileSafeRegex(
      forbiddenStorageKeyPattern,
      `security.forbiddenStorageKeyPattern in ${configPath}`,
    );
  }
  const requireStrictZodRequests = readOptionalBoolean(
    raw,
    "requireStrictZodRequests",
    "security",
    configPath,
  );
  const secretCanaryPaths = readOptionalStringArray(
    raw,
    "secretCanaryPaths",
    "security",
    configPath,
  );

  return {
    ...(requireCsp !== undefined ? { requireCsp } : {}),
    ...(allowUnsafeInlineScript !== undefined ? { allowUnsafeInlineScript } : {}),
    ...(requireHsts !== undefined ? { requireHsts } : {}),
    ...(timingSafeHelper !== undefined ? { timingSafeHelper } : {}),
    ...(forbiddenStorageKeyPattern !== undefined
      ? { forbiddenStorageKeyPattern }
      : {}),
    ...(requireStrictZodRequests !== undefined ? { requireStrictZodRequests } : {}),
    ...(secretCanaryPaths !== undefined ? { secretCanaryPaths } : {}),
  };
}

function validateFinops(raw: unknown, configPath: string): FinopsConfig {
  if (raw === undefined) {
    return DEFAULT_CONFIG.finops ?? {};
  }
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid "finops" section in ${configPath}: expected an object.`,
    );
  }
  assertAllowedKeys(raw, new Set(["llmClients"]), "finops", configPath);

  const llmClients = readOptionalStringArray(
    raw,
    "llmClients",
    "finops",
    configPath,
  );

  return {
    ...(llmClients !== undefined ? { llmClients } : {}),
  };
}

function validateConfig(raw: unknown, configPath: string): ResolvedRedChalkConfig {
  if (!isPlainObject(raw)) {
    throw new RedChalkError(
      `Invalid config in ${configPath}: default export must be an object.`,
    );
  }

  assertAllowedKeys(raw, ALLOWED_TOP_LEVEL_KEYS, "config", configPath);

  const localRulesDir = raw["localRulesDir"];
  if (localRulesDir !== undefined && typeof localRulesDir !== "string") {
    throw new RedChalkError(
      `Invalid "localRulesDir" in ${configPath}: expected a string path.`,
    );
  }

  const rawStatsFile = raw["statsFile"];
  let statsFile: string | undefined;
  if (rawStatsFile !== undefined) {
    if (typeof rawStatsFile !== "string" || rawStatsFile.trim().length === 0) {
      throw new RedChalkError(
        `Invalid "statsFile" in ${configPath}: expected a non-empty string path.`,
      );
    }
    statsFile = rawStatsFile.trim();
  }

  const base: ResolvedRedChalkConfig = {
    tiers: validateTiers(raw["tiers"], configPath),
    rules: validateRules(raw["rules"], configPath),
    ignore: validateIgnore(raw["ignore"], configPath),
    database: validateDatabase(raw["database"], configPath),
    queues: validateQueues(raw["queues"], configPath),
    nestjs: validateNestjs(raw["nestjs"], configPath),
    ux: validateUx(raw["ux"], configPath),
    pwa: validatePwa(raw["pwa"], configPath),
    security: validateSecurity(raw["security"], configPath),
    finops: validateFinops(raw["finops"], configPath),
  };

  return {
    ...base,
    ...(localRulesDir !== undefined ? { localRulesDir } : {}),
    ...(statsFile !== undefined ? { statsFile } : {}),
  };
}

export interface LoadConfigOptions {
  readonly cwd: string;
  readonly configPath?: string;
}

export async function loadConfig(
  options: LoadConfigOptions,
): Promise<ResolvedRedChalkConfig> {
  const { cwd, configPath } = options;

  if (configPath !== undefined && configPath.trim().length === 0) {
    throw new RedChalkError(
      "Invalid --config value: path must be a non-empty file path.",
    );
  }

  const resolvedPath = path.resolve(cwd, configPath ?? DEFAULT_CONFIG_FILE);

  if (!existsSync(resolvedPath)) {
    if (configPath !== undefined) {
      throw new RedChalkError(`Config file not found: ${resolvedPath}`);
    }
    return DEFAULT_CONFIG;
  }

  let isFile = false;
  try {
    isFile = statSync(resolvedPath).isFile();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to stat config file ${resolvedPath}: ${detail}`,
      { cause: error },
    );
  }

  if (!isFile) {
    throw new RedChalkError(`Config path is not a file: ${resolvedPath}`);
  }

  try {
    const jiti = createJiti(pathToFileURL(resolvedPath).href, {
      moduleCache: false,
    });
    const mod: unknown = await jiti.import(resolvedPath);
    if (!isPlainObject(mod) || !("default" in mod)) {
      throw new RedChalkError(
        `Invalid config in ${resolvedPath}: expected a default export object.`,
      );
    }
    return validateConfig(mod["default"], resolvedPath);
  } catch (error) {
    if (error instanceof RedChalkError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new RedChalkError(
      `Failed to load config file ${resolvedPath}: ${detail}`,
      { cause: error },
    );
  }
}
