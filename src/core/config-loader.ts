import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { RedChalkError } from "./errors.ts";
import {
  isRuleSetting,
  type DatabaseConfig,
  type NestjsConfig,
  type QueuesConfig,
  type RedChalkConfig,
  type ResolvedRedChalkConfig,
  type RuleSetting,
  type Tier,
  type UxConfig,
  type UxViewport,
} from "./types.ts";

export const DEFAULT_CONFIG_FILE = "red-chalk.config.ts";

export const DEFAULT_IGNORE = [
  "node_modules",
  "dist",
  ".git",
  "coverage",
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
};

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  "tiers",
  "rules",
  "ignore",
  "database",
  "queues",
  "nestjs",
  "ux",
  "localRulesDir",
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
    new Set(["schemaPath", "migrationsDir", "dialect"]),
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

  return {
    ...(schemaPath !== undefined ? { schemaPath } : {}),
    ...(migrationsDir !== undefined ? { migrationsDir } : {}),
    ...(dialect === "postgres" || dialect === "mysql" || dialect === "sqlite"
      ? { dialect }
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
  assertAllowedKeys(raw, new Set(["provider", "dir"]), "queues", configPath);

  const provider = readOptionalString(raw, "provider", "queues", configPath);
  if (provider !== undefined && !QUEUE_PROVIDERS.has(provider)) {
    throw new RedChalkError(
      `Invalid value for queues.provider in ${configPath}: expected "bullmq", "pg-boss", "sqs", or "custom".`,
    );
  }
  const dir = readOptionalString(raw, "dir", "queues", configPath);

  return {
    ...(provider === "bullmq" ||
    provider === "pg-boss" ||
    provider === "sqs" ||
    provider === "custom"
      ? { provider }
      : {}),
    ...(dir !== undefined ? { dir } : {}),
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
    new Set(["enabled", "srcDir", "modulesDir"]),
    "nestjs",
    configPath,
  );

  const enabled = readOptionalBoolean(raw, "enabled", "nestjs", configPath);
  const srcDir = readOptionalString(raw, "srcDir", "nestjs", configPath);
  const modulesDir = readOptionalString(raw, "modulesDir", "nestjs", configPath);

  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(srcDir !== undefined ? { srcDir } : {}),
    ...(modulesDir !== undefined ? { modulesDir } : {}),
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
    new Set(["baseUrl", "viewports", "routes", "headless"]),
    "ux",
    configPath,
  );

  const baseUrl = readOptionalString(raw, "baseUrl", "ux", configPath);
  const headless = readOptionalBoolean(raw, "headless", "ux", configPath);

  let routes: readonly string[] | undefined;
  if (raw["routes"] !== undefined) {
    const rawRoutes = raw["routes"];
    if (!Array.isArray(rawRoutes) || rawRoutes.some((r) => typeof r !== "string")) {
      throw new RedChalkError(
        `Invalid value for ux.routes in ${configPath}: expected an array of strings.`,
      );
    }
    routes = rawRoutes;
  }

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

  const base: ResolvedRedChalkConfig = {
    tiers: validateTiers(raw["tiers"], configPath),
    rules: validateRules(raw["rules"], configPath),
    ignore: validateIgnore(raw["ignore"], configPath),
    database: validateDatabase(raw["database"], configPath),
    queues: validateQueues(raw["queues"], configPath),
    nestjs: validateNestjs(raw["nestjs"], configPath),
    ux: validateUx(raw["ux"], configPath),
  };

  if (localRulesDir !== undefined) {
    return { ...base, localRulesDir };
  }
  return base;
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
