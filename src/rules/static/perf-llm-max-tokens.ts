import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
  getImportedLocalNames,
  getNumericLiteralValue,
  getObjectProperty,
  getPropertyName,
  getStringLiteralValue,
  hasRuntimeImport,
  hasSpreadElement,
  lineNumberFromOffset,
  unwrapExpression,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import { isNonTestCodeFile, resolveTargetFiles } from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const RULE_CODE = "PERF-002";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const BUILTIN_LLM_PACKAGES = [
  "openai",
  "@anthropic-ai/sdk",
  "@google/genai",
  "@google/generative-ai",
  "ai",
] as const;

const MAX_TOKEN_KEYS = [
  "max_tokens",
  "max_completion_tokens",
  "max_output_tokens",
  "maxOutputTokens",
  "maxTokens",
] as const;

const VERCEL_AI_FUNCTIONS = new Set([
  "generateText",
  "streamText",
  "generateObject",
  "streamObject",
]);

const CUSTOM_CLIENT_METHODS = new Set([
  "create",
  "generate",
  "generateText",
  "streamText",
  "generateObject",
  "streamObject",
  "complete",
  "chat",
  "generateContent",
  "generateContentStream",
]);

export const PERF_002_REMEDIATION =
  "Always set an explicit, finite positive output token limit (`max_tokens`, `max_completion_tokens`, `max_output_tokens`, `maxOutputTokens`, or `maxTokens`) on LLM generation requests.";

function isInvalidMaxTokensValue(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "Literal" && node["value"] === null) {
    return true;
  }
  if (node.type === "Identifier" && node["name"] === "undefined") {
    return true;
  }
  if (node.type === "UnaryExpression" && node["operator"] === "void") {
    return true;
  }
  if (getBooleanLiteralValue(node) === false) {
    return true;
  }
  const num = getNumericLiteralValue(node);
  return num !== undefined && (num <= 0 || !Number.isFinite(num));
}

function findTokenProp(obj: AstNode): AstNode | undefined {
  for (const key of MAX_TOKEN_KEYS) {
    const prop = getObjectProperty(obj, key);
    if (prop !== undefined) {
      return prop;
    }
  }
  return undefined;
}

function getMemberChainSuffix(node: unknown): readonly string[] {
  const parts: string[] = [];
  let current = unwrapExpression(node);
  while (current !== undefined) {
    if (current.type === "MemberExpression") {
      const prop =
        current["computed"] === true
          ? getStringLiteralValue(current["property"])
          : getPropertyName(current["property"]);
      if (prop === undefined) {
        break;
      }
      parts.unshift(prop);
      current = unwrapExpression(current["object"]);
      continue;
    }
    if (current.type === "Identifier" && typeof current["name"] === "string") {
      parts.unshift(current["name"]);
    }
    break;
  }
  return parts;
}

function isLlmCallTarget(
  chain: readonly string[],
  parsed: ParsedFile,
  customClients: readonly string[],
): "standard" | "google-config" | "google-gen-config" | undefined {
  const full = chain.join(".");
  const root = chain[0] ?? "";
  const len = chain.length;

  // Vercel AI SDK
  if (hasRuntimeImport(parsed, ["ai"]) && len === 1) {
    const localFns = new Set<string>();
    for (const fn of VERCEL_AI_FUNCTIONS) {
      for (const local of getImportedLocalNames(parsed, ["ai"], fn)) {
        localFns.add(local);
      }
    }
    if (localFns.has(root)) {
      return "standard";
    }
  }

  // OpenAI
  if (hasRuntimeImport(parsed, ["openai"])) {
    if (
      full === "chat.completions.create" ||
      full.endsWith(".chat.completions.create") ||
      full === "completions.create" ||
      full.endsWith(".completions.create") ||
      full === "responses.create" ||
      full.endsWith(".responses.create")
    ) {
      return "standard";
    }
  }

  // Anthropic
  if (hasRuntimeImport(parsed, ["@anthropic-ai/sdk"])) {
    if (
      full === "messages.create" ||
      full.endsWith(".messages.create") ||
      full === "messages.stream" ||
      full.endsWith(".messages.stream")
    ) {
      return "standard";
    }
  }

  // Google GenAI (@google/genai)
  if (hasRuntimeImport(parsed, ["@google/genai"])) {
    if (
      full === "models.generateContent" ||
      full.endsWith(".models.generateContent") ||
      full === "models.generateContentStream" ||
      full.endsWith(".models.generateContentStream")
    ) {
      return "google-config";
    }
  }

  // Google Generative AI (@google/generative-ai)
  if (hasRuntimeImport(parsed, ["@google/generative-ai"])) {
    if (
      full === "generateContent" ||
      full.endsWith(".generateContent") ||
      full === "generateContentStream" ||
      full.endsWith(".generateContentStream")
    ) {
      return "google-gen-config";
    }
  }

  // Custom configured finops.llmClients
  if (customClients.length > 0 && hasRuntimeImport(parsed, customClients)) {
    const locals = getImportedLocalNames(parsed, customClients);
    const last = chain[len - 1] ?? "";
    if (len === 1 && locals.has(root)) {
      return "standard";
    }
    if (len >= 2 && CUSTOM_CLIENT_METHODS.has(last)) {
      return "standard";
    }
  }

  return undefined;
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  customClients: readonly string[],
): readonly Violation[] {
  const allPackages = [...BUILTIN_LLM_PACKAGES, ...customClients];
  if (!hasRuntimeImport(parsed, allPackages)) {
    return [];
  }

  const violations: Violation[] = [];

  const report = (node: AstNode, message: string, fix: string): void => {
    const offset = typeof node.start === "number" ? node.start : 0;
    violations.push({
      code: RULE_CODE,
      severity,
      file: relPath,
      line: lineNumberFromOffset(parsed.lineStarts, offset),
      message,
      fix,
      docsUrl: DOCS_URL,
    });
  };

  const checkTokenObject = (
    targetNode: AstNode,
    obj: AstNode,
    callee: string,
    nestedKey?: string,
  ): void => {
    if (hasSpreadElement(obj)) {
      return;
    }
    const tokenProp = findTokenProp(obj);
    if (tokenProp === undefined) {
      const hint =
        nestedKey !== undefined
          ? `Add \`${nestedKey}: { maxOutputTokens: 1024 }\` (or another positive token cap).`
          : "Add an explicit positive limit such as `max_tokens`, `max_completion_tokens`, `max_output_tokens`, `maxOutputTokens`, or `maxTokens`.";
      report(
        targetNode,
        `LLM call \`${callee}()\` is missing an explicit max output token limit.`,
        hint,
      );
      return;
    }
    const val = unwrapExpression(tokenProp["value"]);
    if (isInvalidMaxTokensValue(val)) {
      report(
        tokenProp,
        `LLM call \`${callee}()\` sets an unbounded or invalid max token limit.`,
        "Set the token limit to a finite positive integer (e.g. `1024`).",
      );
    }
  };

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "CallExpression") {
        return;
      }
      const args = node["arguments"];
      if (!Array.isArray(args) || args.length === 0) {
        return;
      }
      const chain = getMemberChainSuffix(node["callee"]);
      if (chain.length === 0) {
        return;
      }
      const kind = isLlmCallTarget(chain, parsed, customClients);
      if (kind === undefined) {
        return;
      }
      const configArg = unwrapExpression(args[0]);
      if (configArg === undefined || configArg.type !== "ObjectExpression") {
        return;
      }
      if (hasSpreadElement(configArg)) {
        return;
      }

      const callee = chain.join(".");

      if (kind === "standard") {
        checkTokenObject(node, configArg, callee);
        return;
      }

      const nestedKey = kind === "google-config" ? "config" : "generationConfig";
      const topTokenProp = findTokenProp(configArg);
      if (topTokenProp !== undefined) {
        if (isInvalidMaxTokensValue(unwrapExpression(topTokenProp["value"]))) {
          report(
            topTokenProp,
            `LLM call \`${callee}()\` sets an unbounded or invalid max token limit.`,
            "Set the token limit to a finite positive integer (e.g. `1024`).",
          );
        }
        return;
      }
      const nestedProp = getObjectProperty(configArg, nestedKey);
      if (nestedProp === undefined) {
        report(
          node,
          `LLM call \`${callee}()\` is missing \`${nestedKey}.maxOutputTokens\`.`,
          `Add \`${nestedKey}: { maxOutputTokens: 1024 }\` (or another finite positive token cap).`,
        );
        return;
      }
      const nestedObj = unwrapExpression(nestedProp["value"]);
      if (nestedObj === undefined || nestedObj.type !== "ObjectExpression") {
        return;
      }
      checkTokenObject(nestedProp, nestedObj, callee, nestedKey);
    },
  });

  return violations;
}

export const perfLlmMaxTokensRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require explicit max token limits on LLM requests",
  description:
    "Import-gated for `openai`, `@anthropic-ai/sdk`, `@google/genai`, `@google/generative-ai`, `ai`, and configured `finops.llmClients`: flags literal LLM request configs without a spread that omit or invalidate `max_tokens`/`max_completion_tokens`/`max_output_tokens`/`maxOutputTokens`/`maxTokens`.",
  remediation: PERF_002_REMEDIATION,
  configKeys: ["finops.llmClients", "tiers.static", "rules.PERF-002", "ignore"],
  examples: {
    bad: [
      'import OpenAI from "openai";',
      "const openai = new OpenAI();",
      'await openai.chat.completions.create({ model: "gpt-4o", messages: [] });',
    ].join("\n"),
    good: [
      'import OpenAI from "openai";',
      "const openai = new OpenAI();",
      'await openai.chat.completions.create({ model: "gpt-4o", messages: [], max_completion_tokens: 1024 });',
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isNonTestCodeFile });
    const astCache = getAstCache(context);
    const customClients = context.config.finops?.llmClients ?? [];
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(path.resolve(context.cwd, relPath), relPath);
      if (parsed === null) {
        continue;
      }
      violations.push(...scanFile(parsed, relPath, context.severity, customClients));
    }

    return violations;
  },
};
