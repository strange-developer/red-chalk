export const TIERS = ["static", "arch", "ux"] as const;
export type Tier = (typeof TIERS)[number];
export type TierSelection = Tier | "all";

export const OUTPUT_FORMATS = ["agent", "human", "json"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

export type Severity = "error" | "warn";
export type RuleSetting = Severity | "off";

export interface RuleExamples {
  readonly bad: string;
  readonly good: string;
}

export interface RuleMeta {
  readonly code: string;
  readonly tier: Tier;
  readonly defaultSeverity: Severity;
  readonly title: string;
  readonly description: string;
  readonly remediation: string;
  readonly configKeys: readonly string[];
  readonly examples: RuleExamples;
  readonly docsUrl: string;
}

export interface Violation {
  readonly code: string;
  readonly severity: Severity;
  readonly file: string;
  readonly line?: number;
  readonly message: string;
  readonly fix: string;
  readonly docsUrl: string;
}

export interface DatabaseConfig {
  readonly schemaPath?: string;
  readonly migrationsDir?: string;
  readonly dialect?: "postgres" | "mysql" | "sqlite";
}

export interface QueuesConfig {
  readonly provider?: "bullmq" | "pg-boss" | "sqs" | "custom";
  readonly dir?: string;
}

export interface NestjsConfig {
  readonly enabled?: boolean;
  readonly srcDir?: string;
  readonly modulesDir?: string;
}

export interface UxViewport {
  readonly width: number;
  readonly height: number;
}

export interface UxConfig {
  readonly baseUrl?: string;
  readonly viewports?: readonly UxViewport[];
  readonly routes?: readonly string[];
  readonly headless?: boolean;
}

export interface RedChalkConfig {
  readonly tiers?: Partial<Record<Tier, boolean>>;
  readonly rules?: Readonly<Record<string, RuleSetting>>;
  readonly ignore?: readonly string[];
  readonly database?: DatabaseConfig;
  readonly queues?: QueuesConfig;
  readonly nestjs?: NestjsConfig;
  readonly ux?: UxConfig;
  readonly localRulesDir?: string;
}

export interface ResolvedRedChalkConfig {
  readonly tiers: Readonly<Record<Tier, boolean>>;
  readonly rules: Readonly<Record<string, RuleSetting>>;
  readonly ignore: readonly string[];
  readonly database: DatabaseConfig;
  readonly queues: QueuesConfig;
  readonly nestjs: NestjsConfig;
  readonly ux: UxConfig;
  readonly localRulesDir?: string;
}

export interface RuleContext {
  readonly cwd: string;
  readonly config: ResolvedRedChalkConfig;
  readonly changedOnly: boolean;
  readonly changedFiles?: readonly string[];
  readonly severity: Severity;
}

export interface Rule extends RuleMeta {
  run(context: RuleContext): Promise<readonly Violation[]> | readonly Violation[];
}

export interface CheckResult {
  readonly tier: TierSelection;
  readonly violations: readonly Violation[];
  readonly errorCount: number;
  readonly warningCount: number;
  readonly rulesRun: number;
  readonly exitCode: 0 | 1;
}

export function formatRuleDocsUrl(code: string): string {
  return `docs/rules.md#${code.toLowerCase()}`;
}

export function isTier(value: string): value is Tier {
  return value === "static" || value === "arch" || value === "ux";
}

export function isTierSelection(value: string): value is TierSelection {
  return value === "all" || isTier(value);
}

export function isOutputFormat(value: string): value is OutputFormat {
  return value === "agent" || value === "human" || value === "json";
}

export function isRuleSetting(value: unknown): value is RuleSetting {
  return value === "error" || value === "warn" || value === "off";
}
