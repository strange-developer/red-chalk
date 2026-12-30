import path from "node:path";
import {
  type AstNode,
  getAstCache,
  getMemberChain,
  getNumericLiteralValue,
  getObjectProperty,
  getStringLiteralValue,
  hasRuntimeImport,
  isAstNode,
  lineNumberFromOffset,
  type ParsedFile,
  unwrapExpression,
  walkAst,
} from "../../core/ast.ts";
import {
  isCodeFile,
  isTestFile,
  resolveSafePathWithinCwd,
  resolveTargetFiles,
  toPosixPath,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";
import { DEFAULT_API_PATH_PREFIX } from "../../core/ux-session.ts";

const TEST_004_CODE = "TEST-004";
const TEST_004_DOCS_URL = formatRuleDocsUrl(TEST_004_CODE);

const TEST_004_REMEDIATION =
  "Run Playwright E2E tests against your real first-party backend instead of stubbing 2xx API responses with `page.route`/`context.route`. Reserve `route.fulfill(...)` on first-party APIs for fault-injection/error testing (4xx/5xx) or third-party external APIs, or use `route.fetch()`/`route.continue()` to observe real responses.";

const E2E_FILE_PATH_PATTERN =
  /(?:(?:^|\/)(?:e2e|playwright)\/|(?:\.e2e\.(?:spec|test)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$))/i;

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MUTATION_REGEX_PATTERN = /\b(?:POST|PUT|PATCH|DELETE)\b/i;
const MUTATION_URL_SEGMENT_PATTERN =
  /\/(?:create|update|delete|remove|submit|checkout|mutate)(?:[/?#*$'"]|$)/i;

const LOCALHOST_HOST_PATTERN =
  /^(?:localhost|127\.0\.0\.1|127\\\.0\\\.0\\\.1|\[::1\]|\\\[::1\\\]|0\.0\.0\.0|__expr__)(?:[:/?#]|$)/i;

const PLAYWRIGHT_PACKAGES = ["@playwright/test", "playwright", "playwright-core"] as const;

export function isE2eSpecPath(relPath: string): boolean {
  return E2E_FILE_PATH_PATTERN.test(toPosixPath(relPath));
}

function isCandidateFile(relPath: string): boolean {
  return isCodeFile(relPath) && (isE2eSpecPath(relPath) || isTestFile(relPath));
}

function normalizeApiPathPrefix(rawPrefix: string): string {
  const trimmed = rawPrefix.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed === "/") {
    return "/api";
  }
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, "");
}

function isExternalThirdPartyUrl(pattern: string): boolean {
  const schemeIdx = pattern.indexOf("://");
  if (schemeIdx === -1) {
    return false;
  }
  const afterScheme = pattern.slice(schemeIdx + 3);
  if (afterScheme.length === 0) {
    return false;
  }
  if (LOCALHOST_HOST_PATTERN.test(afterScheme)) {
    return false;
  }
  return true;
}

function matchesApiPathPrefix(rawPattern: string, normalizedPrefix: string): boolean {
  if (isExternalThirdPartyUrl(rawPattern)) {
    return false;
  }
  const lower = rawPattern.toLowerCase();
  let searchFrom = 0;
  while (searchFrom <= lower.length - normalizedPrefix.length) {
    const idx = lower.indexOf(normalizedPrefix, searchFrom);
    if (idx === -1) {
      return false;
    }
    const afterIdx = idx + normalizedPrefix.length;
    if (afterIdx === lower.length) {
      return true;
    }
    const nextChar = lower[afterIdx];
    if (
      nextChar === "/" ||
      nextChar === "*" ||
      nextChar === "?" ||
      nextChar === "#" ||
      nextChar === ")" ||
      nextChar === "$" ||
      nextChar === "\\" ||
      nextChar === "'" ||
      nextChar === '"' ||
      nextChar === "`" ||
      lower.startsWith("__expr__", afterIdx)
    ) {
      return true;
    }
    searchFrom = idx + 1;
  }
  return false;
}

function indexLocalBindings(program: ParsedFile["program"]): ReadonlyMap<string, AstNode> {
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
      } else if (node.type === "FunctionDeclaration") {
        const id = node["id"];
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          !bindings.has(id["name"])
        ) {
          bindings.set(id["name"], node);
        }
      }
      return undefined;
    },
  });
  return bindings;
}

function extractTemplatePatternText(node: AstNode): string | undefined {
  if (node.type !== "TemplateLiteral") {
    return undefined;
  }
  const quasis = node["quasis"];
  if (!Array.isArray(quasis) || quasis.length === 0) {
    return undefined;
  }
  const parts: string[] = [];
  for (let i = 0; i < quasis.length; i += 1) {
    const quasi = quasis[i];
    if (isAstNode(quasi)) {
      const val = quasi["value"];
      if (typeof val === "object" && val !== null) {
        const rec = val as Record<string, unknown>;
        const cooked = rec["cooked"];
        const raw = rec["raw"];
        if (typeof cooked === "string") {
          parts.push(cooked);
        } else if (typeof raw === "string") {
          parts.push(raw);
        }
      }
    }
    if (i < quasis.length - 1) {
      parts.push("__EXPR__");
    }
  }
  return parts.join("");
}

function extractRegexLiteralPattern(node: AstNode): string | undefined {
  if (node.type !== "Literal") {
    return undefined;
  }
  const regex = node["regex"];
  if (typeof regex === "object" && regex !== null) {
    const pattern = (regex as Record<string, unknown>)["pattern"];
    if (typeof pattern === "string") {
      return pattern.replaceAll("\\/", "/");
    }
  }
  return undefined;
}

function extractRouteUrlPattern(
  argNode: unknown,
  bindings: ReadonlyMap<string, AstNode>,
): string | undefined {
  const expr = unwrapExpression(argNode);
  if (expr === undefined) {
    return undefined;
  }
  const str = getStringLiteralValue(expr);
  if (str !== undefined) {
    return str;
  }
  if (expr.type === "TemplateLiteral") {
    return extractTemplatePatternText(expr);
  }
  const regexPattern = extractRegexLiteralPattern(expr);
  if (regexPattern !== undefined) {
    return regexPattern;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const bound = bindings.get(expr["name"]);
    if (bound !== undefined && bound !== expr) {
      return extractRouteUrlPattern(bound, bindings);
    }
  }
  if (
    expr.type === "ArrowFunctionExpression" ||
    expr.type === "FunctionExpression"
  ) {
    let foundString: string | undefined;
    walkAst(expr["body"], {
      enter(cur) {
        if (foundString !== undefined) {
          return false;
        }
        const lit = getStringLiteralValue(cur);
        if (lit !== undefined && lit.includes("/")) {
          foundString = lit;
          return false;
        }
        const rx = extractRegexLiteralPattern(cur);
        if (rx !== undefined && rx.includes("/")) {
          foundString = rx;
          return false;
        }
        return undefined;
      },
    });
    return foundString;
  }
  return undefined;
}

function isPlaywrightRouteCall(callNode: AstNode): boolean {
  const chain = getMemberChain(callNode["callee"]);
  if (chain === undefined || chain.length < 2) {
    return false;
  }
  const method = chain[chain.length - 1];
  const receiver = chain[chain.length - 2];
  return method === "route" && (receiver === "page" || receiver === "context");
}

function getRouteParamName(handlerNode: AstNode): string {
  const params = handlerNode["params"];
  if (Array.isArray(params) && params.length > 0) {
    const first = params[0];
    if (isAstNode(first) && first.type === "Identifier" && typeof first["name"] === "string") {
      return first["name"];
    }
  }
  return "route";
}

interface HandlerAnalysis {
  readonly hasPassthrough: boolean;
  readonly has2xxFulfill: boolean;
  readonly hasMutation2xxStatus: boolean;
  readonly hasMutationMethodCheck: boolean;
}

function analyzeFulfillCall(
  callNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
): { readonly is2xx: boolean; readonly isCreationOrNoContent: boolean } {
  const args = callNode["arguments"];
  if (!Array.isArray(args) || args.length === 0) {
    // Playwright route.fulfill() with no options defaults to HTTP 200.
    return { is2xx: true, isCreationOrNoContent: false };
  }

  let optNode = unwrapExpression(args[0]);
  if (optNode?.type === "Identifier" && typeof optNode["name"] === "string") {
    const bound = bindings.get(optNode["name"]);
    if (bound !== undefined) {
      optNode = unwrapExpression(bound);
    }
  }

  if (optNode === undefined || optNode.type !== "ObjectExpression") {
    return { is2xx: false, isCreationOrNoContent: false };
  }

  const statusProp = getObjectProperty(optNode, "status");
  if (statusProp === undefined) {
    // Omitted status defaults to 200 in Playwright route.fulfill.
    return { is2xx: true, isCreationOrNoContent: false };
  }

  const statusVal = getNumericLiteralValue(statusProp["value"]);
  if (statusVal === undefined) {
    return { is2xx: false, isCreationOrNoContent: false };
  }

  return {
    is2xx: statusVal >= 200 && statusVal <= 299,
    isCreationOrNoContent: statusVal === 201 || statusVal === 204,
  };
}

function isMutationMethodLiteral(node: unknown): boolean {
  const str = getStringLiteralValue(node);
  return str !== undefined && MUTATION_METHODS.has(str.toUpperCase());
}

function analyzeRouteHandler(
  handlerArg: unknown,
  bindings: ReadonlyMap<string, AstNode>,
): HandlerAnalysis | null {
  let handler = unwrapExpression(handlerArg);
  if (handler?.type === "Identifier" && typeof handler["name"] === "string") {
    const bound = bindings.get(handler["name"]);
    if (bound !== undefined) {
      handler = unwrapExpression(bound);
    }
  }

  if (
    handler === undefined ||
    (handler.type !== "ArrowFunctionExpression" &&
      handler.type !== "FunctionExpression" &&
      handler.type !== "FunctionDeclaration")
  ) {
    return null;
  }

  const routeParam = getRouteParamName(handler);
  let hasPassthrough = false;
  let has2xxFulfill = false;
  let hasMutation2xxStatus = false;
  let hasMutationMethodCheck = false;

  walkAst(handler["body"], {
    enter(node) {
      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain !== undefined && chain.length >= 2) {
          const obj = chain[0];
          const method = chain[chain.length - 1];
          if (obj === routeParam) {
            if (
              method === "fetch" ||
              method === "continue" ||
              method === "fallback"
            ) {
              hasPassthrough = true;
            } else if (method === "fulfill") {
              const res = analyzeFulfillCall(node, bindings);
              if (res.is2xx) {
                has2xxFulfill = true;
              }
              if (res.isCreationOrNoContent) {
                hasMutation2xxStatus = true;
              }
            }
          }
        }
      } else if (node.type === "BinaryExpression") {
        const op = node["operator"];
        if (op === "===" || op === "==" || op === "!==" || op === "!=") {
          if (
            isMutationMethodLiteral(node["left"]) ||
            isMutationMethodLiteral(node["right"])
          ) {
            hasMutationMethodCheck = true;
          }
        }
      } else if (node.type === "SwitchCase") {
        if (isMutationMethodLiteral(node["test"])) {
          hasMutationMethodCheck = true;
        }
      } else if (node.type === "ArrayExpression") {
        const elements = node["elements"];
        if (
          Array.isArray(elements) &&
          elements.some((el) => isMutationMethodLiteral(el))
        ) {
          hasMutationMethodCheck = true;
        }
      } else if (node.type === "Literal") {
        const rx = extractRegexLiteralPattern(node);
        if (rx !== undefined && MUTATION_REGEX_PATTERN.test(rx)) {
          hasMutationMethodCheck = true;
        }
      }
      return undefined;
    },
  });

  return {
    hasPassthrough,
    has2xxFulfill,
    hasMutation2xxStatus,
    hasMutationMethodCheck,
  };
}

interface Pure2xxApiRouteHit {
  readonly line: number;
  readonly pattern: string;
  readonly isMutationStub: boolean;
}

export function scanTestNoMockedApiE2eFile(
  absPath: string,
  relPath: string,
  context: RuleContext,
  severity: Severity,
): readonly Violation[] {
  const parsed = getAstCache(context).parseFile(absPath, relPath);
  if (parsed === null) {
    return [];
  }

  const normalizedPrefix = normalizeApiPathPrefix(
    context.config.ux.apiPathPrefix ?? DEFAULT_API_PATH_PREFIX,
  );
  const bindings = indexLocalBindings(parsed.program);
  const isE2e =
    isE2eSpecPath(relPath) || hasRuntimeImport(parsed, PLAYWRIGHT_PACKAGES);

  const hits: Pure2xxApiRouteHit[] = [];

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "CallExpression" || !isPlaywrightRouteCall(node)) {
        return undefined;
      }

      const args = node["arguments"];
      if (!Array.isArray(args) || args.length < 2) {
        return undefined;
      }

      const urlPattern = extractRouteUrlPattern(args[0], bindings);
      if (
        urlPattern === undefined ||
        !matchesApiPathPrefix(urlPattern, normalizedPrefix)
      ) {
        return undefined;
      }

      const analysis = analyzeRouteHandler(args[1], bindings);
      if (analysis === null || analysis.hasPassthrough || !analysis.has2xxFulfill) {
        return undefined;
      }

      const isMutationStub =
        analysis.hasMutationMethodCheck ||
        analysis.hasMutation2xxStatus ||
        MUTATION_URL_SEGMENT_PATTERN.test(urlPattern);

      const offset = typeof node.start === "number" ? node.start : 0;
      hits.push({
        line: lineNumberFromOffset(parsed.lineStarts, offset),
        pattern: urlPattern,
        isMutationStub,
      });

      return undefined;
    },
  });

  if (hits.length === 0) {
    return [];
  }

  // Only emit for E2E specs, Playwright-importing test files, or test files calling page.route/context.route.
  if (!isE2e && !isTestFile(relPath)) {
    return [];
  }

  const violations: Violation[] = [];

  // Check A: 2xx mutation stubs on first-party API routes
  for (const hit of hits) {
    if (hit.isMutationStub) {
      violations.push({
        code: TEST_004_CODE,
        severity,
        file: relPath,
        line: hit.line,
        message: `E2E test stubs first-party API mutation route \`${hit.pattern}\` with a 2xx \`route.fulfill(...)\` response without \`route.fetch()\`/\`route.continue()\`.`,
        fix: REMEDIATION_MUTATION,
        docsUrl: TEST_004_DOCS_URL,
      });
    }
  }

  // Check B: Multi-route full-spec first-party API stubbing (>= 2 distinct route calls)
  if (hits.length >= 2) {
    const anchorHit =
      hits.find((h) => !h.isMutationStub) ?? hits[1] ?? hits[0];
    if (anchorHit !== undefined) {
      const patternsList = [...new Set(hits.map((h) => `\`${h.pattern}\``))]
        .slice(0, 4)
        .join(", ");
      violations.push({
        code: TEST_004_CODE,
        severity,
        file: relPath,
        line: anchorHit.line,
        message: `E2E spec stubs ${hits.length} first-party API routes (${patternsList}) with 2xx \`route.fulfill(...)\` responses instead of testing against the real backend.`,
        fix: TEST_004_REMEDIATION,
        docsUrl: TEST_004_DOCS_URL,
      });
    }
  }

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

const REMEDIATION_MUTATION =
  "Exercise the real first-party API endpoint for mutations in E2E tests instead of returning a synthetic 2xx response via `route.fulfill(...)`. Use `route.fetch()`/`route.continue()` to inspect real traffic, or reserve `route.fulfill(...)` for 4xx/5xx fault injection.";

export const testNoMockedApiE2eRule: Rule = {
  code: TEST_004_CODE,
  tier: "static",
  defaultSeverity: "warn",
  title: "Disallow mocked first-party APIs in Playwright E2E specs",
  description:
    "Flags Playwright E2E tests that stub first-party API routes (matching `ux.apiPathPrefix`, default `\"/api/\"`) with 2xx `route.fulfill(...)` responses without `route.fetch()`/`route.continue()` — either on mutation routes (`POST`/`PUT`/`PATCH`/`DELETE` or `201`/`204`) or across `>= 2` mocked first-party API routes in the same spec file. Allows 4xx/5xx fault injection, `route.fetch()`/`route.continue()` passthroughs, and third-party external API mocks.",
  remediation: TEST_004_REMEDIATION,
  configKeys: ["ux.apiPathPrefix", "tiers.static", "rules.TEST-004", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'await page.route("**/api/orders", async (route) => {',
      '  if (route.request().method() === "POST") {',
      "    await route.fulfill({ status: 201, json: { id: 'order-1' } });",
      "  }",
      "});",
    ].join("\n"),
    good: [
      "// Fault-injection (5xx) and real backend passthrough are allowed:",
      'await page.route("**/api/orders", (route) =>',
      '  route.fulfill({ status: 500, json: { error: "boom" } }),',
      ");",
    ].join("\n"),
  },
  docsUrl: TEST_004_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isCandidateFile });
    if (files.length === 0) {
      return [];
    }

    const violations: Violation[] = [];
    for (const relPath of files) {
      const absPath = resolveSafePathWithinCwd(context.cwd, relPath);
      if (absPath === null) {
        continue;
      }
      violations.push(
        ...scanTestNoMockedApiE2eFile(absPath, relPath, context, context.severity),
      );
    }

    return violations.sort((a, b) => {
      const fileCmp = a.file.localeCompare(b.file);
      if (fileCmp !== 0) {
        return fileCmp;
      }
      return (a.line ?? 0) - (b.line ?? 0);
    });
  },
};
