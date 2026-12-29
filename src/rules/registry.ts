import {
  formatRuleDocsUrl,
  type Rule,
  type TierSelection,
} from "../core/types.ts";
import { nestBootstrapInvariantsRule } from "./arch/nest-bootstrap-invariants.ts";
import { nestControllerOrmIsolationRule } from "./arch/nest-controller-orm-isolation.ts";
import { nestExplicitInjectRule } from "./arch/nest-explicit-inject.ts";
import { nestForwardRefAndGlobalRule } from "./arch/nest-forward-ref-and-global.ts";
import { pgFkAndRedundantIndexesRule } from "./arch/pg-fk-and-redundant-indexes.ts";
import { pgRlsCoverageRule } from "./arch/pg-rls-coverage.ts";
import { pgRlsPredicateSafetyRule } from "./arch/pg-rls-predicate-safety.ts";
import { pgSecurityDefinerRule } from "./arch/pg-security-definer.ts";
import { pwaManifestAndIconsRule } from "./arch/pwa-manifest-and-icons.ts";
import { perfBlockingSyncIoRule } from "./static/perf-blocking-sync-io.ts";
import { perfCallStackSpreadRule } from "./static/perf-call-stack-spread.ts";
import { perfLlmMaxTokensRule } from "./static/perf-llm-max-tokens.ts";
import { perfLoopAllocationsRule } from "./static/perf-loop-allocations.ts";
import { perfUnabortedUseEffectRule } from "./static/perf-unaborted-use-effect.ts";
import { perfUnboundedCacheRule } from "./static/perf-unbounded-cache.ts";
import { perfUnguardedPollingRule } from "./static/perf-unguarded-polling.ts";
import { pgDestructiveGuardRule } from "./static/pg-destructive-guard.ts";
import { pgFinancialAndSkipLockedRule } from "./static/pg-financial-and-skip-locked.ts";
import { pwaSwSafetyRule } from "./static/pwa-sw-safety.ts";
import { relHttpTimeoutRule } from "./static/rel-http-timeout.ts";
import { relNoIoInTxRule } from "./static/rel-no-io-in-tx.ts";
import { relPgRollbackAndHealthRule } from "./static/rel-pg-rollback-and-health.ts";
import { relPoolBoundsRule } from "./static/rel-pool-bounds.ts";
import { relQueueBoundsRule } from "./static/rel-queue-bounds.ts";
import { relZlibMaxOutputRule } from "./static/rel-zlib-max-output.ts";
import { secBrowserStorageHygieneRule } from "./static/sec-browser-storage-hygiene.ts";
import { secCryptoAndRedosRule } from "./static/sec-crypto-and-redos.ts";
import { secDomXssSinksRule } from "./static/sec-dom-xss-sinks.ts";
import { secEnvSecretFallbackRule } from "./static/sec-env-secret-fallback.ts";
import { secFetchRedirectRule } from "./static/sec-fetch-redirect.ts";
import { secOpenRedirectRule } from "./static/sec-open-redirect.ts";
import { secSecretScannerGuardRule } from "./static/sec-secret-scanner-guard.ts";
import { secServerCookieFlagsRule } from "./static/sec-server-cookie-flags.ts";
import { secStrictZodRequestsRule } from "./static/sec-strict-zod-requests.ts";
import { secTimingSafeCompareRule } from "./static/sec-timing-safe-compare.ts";
import { testNoMockedDbIntegrationRule } from "./static/test-no-mocked-db-integration.ts";
import { testNoSleepRule } from "./static/test-no-sleep.ts";
import { tsNoEscapeHatchesRule } from "./static/ts-no-escape-hatches.ts";
import { pwaLiveHeadersAndCacheRule } from "./ux/pwa-live-headers-and-cache.ts";
import { uxClsAndMediaDimensionsRule } from "./ux/ux-cls-and-media-dimensions.ts";
import { uxMobileTouchTargetsRule } from "./ux/ux-mobile-touch-targets.ts";
import { uxNoHorizontalOverflowRule } from "./ux/ux-no-horizontal-overflow.ts";
import { uxNoRuntimeErrorsRule } from "./ux/ux-no-runtime-errors.ts";
import { uxSecurityHeadersRule } from "./ux/ux-security-headers.ts";

export { formatRuleDocsUrl };

export const RULE_REGISTRY: readonly Rule[] = [
  nestBootstrapInvariantsRule,
  nestExplicitInjectRule,
  nestForwardRefAndGlobalRule,
  nestControllerOrmIsolationRule,
  perfLoopAllocationsRule,
  perfLlmMaxTokensRule,
  perfUnguardedPollingRule,
  perfCallStackSpreadRule,
  perfUnboundedCacheRule,
  perfBlockingSyncIoRule,
  perfUnabortedUseEffectRule,
  pgDestructiveGuardRule,
  pgSecurityDefinerRule,
  pgFkAndRedundantIndexesRule,
  pgRlsCoverageRule,
  pgFinancialAndSkipLockedRule,
  pgRlsPredicateSafetyRule,
  pwaManifestAndIconsRule,
  pwaSwSafetyRule,
  pwaLiveHeadersAndCacheRule,
  relHttpTimeoutRule,
  relPoolBoundsRule,
  relNoIoInTxRule,
  relQueueBoundsRule,
  relZlibMaxOutputRule,
  relPgRollbackAndHealthRule,
  secTimingSafeCompareRule,
  secFetchRedirectRule,
  secBrowserStorageHygieneRule,
  secOpenRedirectRule,
  secServerCookieFlagsRule,
  secStrictZodRequestsRule,
  secEnvSecretFallbackRule,
  secSecretScannerGuardRule,
  secDomXssSinksRule,
  secCryptoAndRedosRule,
  testNoSleepRule,
  testNoMockedDbIntegrationRule,
  tsNoEscapeHatchesRule,
  uxNoRuntimeErrorsRule,
  uxNoHorizontalOverflowRule,
  uxMobileTouchTargetsRule,
  uxClsAndMediaDimensionsRule,
  uxSecurityHeadersRule,
];

export function getRuleByCode(code: string): Rule | undefined {
  return RULE_REGISTRY.find((rule) => rule.code === code);
}

export function getRulesByTier(tier: TierSelection): readonly Rule[] {
  if (tier === "all") {
    return RULE_REGISTRY;
  }
  return RULE_REGISTRY.filter((rule) => rule.tier === tier);
}
