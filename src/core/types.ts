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
  readonly lang?: string;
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

export type RlsForcePolicy = "no-force" | "force";

export interface DatabaseConfig {
  readonly schemaPath?: string;
  readonly migrationsDir?: string;
  readonly dialect?: "postgres" | "mysql" | "sqlite";
  readonly tenantColumns?: readonly string[];
  readonly rlsExemptTables?: readonly string[];
  readonly financialColumnPattern?: string;
  readonly financialColumnIgnore?: readonly string[];
  readonly rlsForcePolicy?: RlsForcePolicy;
}

export interface QueuesConfig {
  readonly provider?: "bullmq" | "pg-boss" | "sqs" | "custom";
  readonly dir?: string;
  readonly requireBackoff?: boolean;
}

export interface NestjsConfig {
  readonly enabled?: boolean;
  readonly srcDir?: string;
  readonly modulesDir?: string;
  readonly mainFile?: string;
  readonly requireGlobalAuthGuard?: boolean;
  readonly customValidationDecorators?: readonly string[];
  readonly customValidationProviders?: readonly string[];
  readonly customValidationFunctions?: readonly string[];
  readonly customAuthGuards?: readonly string[];
  readonly publicDecorators?: readonly string[];
  readonly publicControllers?: readonly string[];
  readonly globalAllowedPaths?: readonly string[];
  readonly maxControllerLines?: number;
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
  readonly navigationTimeoutMs?: number;
  readonly maxCls?: number;
  readonly minTouchTargetPx?: number;
  readonly allowedErrorStatuses?: readonly number[];
  readonly apiPathPrefix?: string;
}

export interface PwaConfig {
  readonly enabled?: boolean;
  readonly manifestPath?: string;
  readonly swPath?: string;
  readonly htmlFiles?: readonly string[];
  readonly publicDir?: string;
  readonly apiPathPrefix?: string;
}

export interface SecurityConfig {
  readonly requireCsp?: boolean;
  readonly allowUnsafeInlineScript?: boolean;
  readonly requireHsts?: boolean;
  readonly timingSafeHelper?: string;
  readonly forbiddenStorageKeyPattern?: string;
  readonly requireStrictZodRequests?: boolean;
  readonly secretCanaryPaths?: readonly string[];
}

export interface FinopsConfig {
  readonly llmClients?: readonly string[];
}

export interface UxConsoleError {
  readonly text: string;
  readonly locationUrl?: string;
  readonly lineNumber?: number;
}

export interface UxResponseRecord {
  readonly url: string;
  readonly status: number;
  readonly resourceType: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly isDocument: boolean;
}

export interface UxTouchTarget {
  readonly selector: string;
  readonly tag: string;
  readonly text: string;
  readonly width: number;
  readonly height: number;
  readonly isInlineProseLink: boolean;
}

export interface UxMediaElement {
  readonly tag: "img" | "video";
  readonly src: string;
  readonly selector: string;
  readonly hasWidthAttr: boolean;
  readonly hasHeightAttr: boolean;
  readonly hasAspectRatio: boolean;
  readonly hasExplicitCssDimensions: boolean;
  readonly isAbsoluteOrFixed: boolean;
  readonly renderedWidth: number;
  readonly renderedHeight: number;
}

export interface UxCacheEntry {
  readonly cacheName: string;
  readonly urls: readonly string[];
}

export interface UxFetchedResource {
  readonly kind: "manifest" | "service-worker";
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}

export interface UxErrorProbe {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}

export interface UxAxeViolation {
  readonly id: string;
  readonly impact?: string;
  readonly description: string;
  readonly help: string;
  readonly helpUrl?: string;
  readonly nodes: readonly {
    readonly target: readonly string[];
    readonly html?: string;
  }[];
}

export interface UxUnlabeledControl {
  readonly selector: string;
  readonly tag: string;
  readonly role?: string;
}

export interface UxA11ySnapshot {
  readonly htmlLang?: string;
  readonly mainLandmarkCount: number;
  readonly visibleH1Count: number;
  readonly unlabeledControls: readonly UxUnlabeledControl[];
  readonly axeAvailable: boolean;
  readonly axeViolations: readonly UxAxeViolation[];
}

export interface UxPageSnapshot {
  readonly route: string;
  readonly url: string;
  readonly viewport: UxViewport;
  readonly documentStatus: number;
  readonly documentHeaders: Readonly<Record<string, string>>;
  readonly consoleErrors: readonly UxConsoleError[];
  readonly pageErrors: readonly string[];
  readonly responses: readonly UxResponseRecord[];
  readonly scrollWidth: number;
  readonly innerWidth: number;
  readonly touchTargets: readonly UxTouchTarget[];
  readonly cls: number;
  readonly mediaElements: readonly UxMediaElement[];
  readonly manifestHref?: string;
  readonly serviceWorkerScriptUrls: readonly string[];
  readonly cacheEntries: readonly UxCacheEntry[];
  readonly a11y?: UxA11ySnapshot;
}

export interface UxRunSnapshot {
  readonly baseUrl: string;
  readonly pages: readonly UxPageSnapshot[];
  readonly pwaResources: readonly UxFetchedResource[];
  readonly errorProbe?: UxErrorProbe;
}

export interface RedChalkConfig {
  readonly tiers?: Partial<Record<Tier, boolean>>;
  readonly rules?: Readonly<Record<string, RuleSetting>>;
  readonly ignore?: readonly string[];
  readonly database?: DatabaseConfig;
  readonly queues?: QueuesConfig;
  readonly nestjs?: NestjsConfig;
  readonly ux?: UxConfig;
  readonly pwa?: PwaConfig;
  readonly security?: SecurityConfig;
  readonly finops?: FinopsConfig;
  readonly localRulesDir?: string;
  readonly statsFile?: string;
}

export interface ResolvedRedChalkConfig {
  readonly tiers: Readonly<Record<Tier, boolean>>;
  readonly rules: Readonly<Record<string, RuleSetting>>;
  readonly ignore: readonly string[];
  readonly database: DatabaseConfig;
  readonly queues: QueuesConfig;
  readonly nestjs: NestjsConfig;
  readonly ux: UxConfig;
  readonly pwa?: PwaConfig;
  readonly security?: SecurityConfig;
  readonly finops?: FinopsConfig;
  readonly localRulesDir?: string;
  readonly statsFile?: string;
}

export interface RuleContext {
  readonly cwd: string;
  readonly config: ResolvedRedChalkConfig;
  readonly changedOnly: boolean;
  readonly changedFiles?: readonly string[];
  readonly severity: Severity;
  readonly uxSnapshot?: UxRunSnapshot;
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

export interface RuleStatsEntry {
  readonly errors: number;
  readonly warnings: number;
  readonly durationMs: number;
}

export interface StatsRecord {
  readonly schemaVersion: 1;
  readonly timestamp: string;
  readonly project: string;
  readonly version: string;
  readonly tier: TierSelection;
  readonly changedOnly: boolean;
  readonly durationMs: number;
  readonly exitCode: 0 | 1;
  readonly rulesRun: number;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly disabledRules: readonly string[];
  readonly byRule: Readonly<Record<string, RuleStatsEntry>>;
}

export interface RuleStatsRollup {
  readonly code: string;
  readonly runs: number;
  readonly hits: number;
  readonly errors: number;
  readonly warnings: number;
  readonly timesDisabled: number;
  readonly avgDurationMs: number;
}

export interface StatsSummary {
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly passRate: number;
  readonly avgDurationMs: number;
  readonly projects: readonly string[];
  readonly skippedLines: number;
  readonly rules: readonly RuleStatsRollup[];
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
