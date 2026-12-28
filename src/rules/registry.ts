import {
  formatRuleDocsUrl,
  type Rule,
  type TierSelection,
} from "../core/types.ts";
import { tsNoEscapeHatchesRule } from "./static/ts-no-escape-hatches.ts";

export { formatRuleDocsUrl };

export const RULE_REGISTRY: readonly Rule[] = [tsNoEscapeHatchesRule];

export function getRuleByCode(code: string): Rule | undefined {
  return RULE_REGISTRY.find((rule) => rule.code === code);
}

export function getRulesByTier(tier: TierSelection): readonly Rule[] {
  if (tier === "all") {
    return RULE_REGISTRY;
  }
  return RULE_REGISTRY.filter((rule) => rule.tier === tier);
}
