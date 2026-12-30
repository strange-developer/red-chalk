import path from "node:path";
import {
  type AstNode,
  getAstCache,
  getBooleanLiteralValue,
  getCalleeName,
  getObjectProperty,
  getStringLiteralValue,
  hasSpreadElement,
  isAstNode,
  lineNumberFromOffset,
  type ParsedFile,
  unwrapExpression,
  walkAst,
} from "../../core/ast.ts";
import {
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

const TEST_003_CODE = "TEST-003";
const TEST_003_DOCS_URL = formatRuleDocsUrl(TEST_003_CODE);

const TEST_003_REMEDIATION =
  "In Vitest configs, disable `allowOnly` and enable `restoreMocks: true` (or `mockReset: true`) together with `unstubEnvs: true`. In Playwright configs, set `forbidOnly: !!process.env.CI` and avoid unconditional `trace: \"on\"`, `video: \"on\"`, or `screenshot: \"on\"` (use `\"on-first-retry\"`, `\"retain-on-failure\"`, or `\"only-on-failure\"`).";

const VITEST_CONFIG_BASENAME_PATTERN =
  /^vitest(?:\.[^/]+)?\.config\.(?:ts|js|mts|mjs|cts|cjs)$/i;
const PLAYWRIGHT_CONFIG_BASENAME_PATTERN =
  /^playwright(?:\.[^/]+)?\.config\.(?:ts|js|mts|mjs|cts|cjs)$/i;

const CONFIG_WRAPPER_CALLEES = new Set([
  "defineConfig",
  "defineProject",
  "defineWorkspace",
]);

const MERGE_CONFIG_CALLEES = new Set(["mergeConfig"]);

const ARTIFACT_KEYS = ["trace", "video", "screenshot"] as const;

export function isVitestConfigFile(relPath: string): boolean {
  return VITEST_CONFIG_BASENAME_PATTERN.test(
    path.posix.basename(toPosixPath(relPath)),
  );
}

export function isPlaywrightConfigFile(relPath: string): boolean {
  return PLAYWRIGHT_CONFIG_BASENAME_PATTERN.test(
    path.posix.basename(toPosixPath(relPath)),
  );
}

function isTestConfigFile(relPath: string): boolean {
  return isVitestConfigFile(relPath) || isPlaywrightConfigFile(relPath);
}

function indexLocalConstBindings(program: ParsedFile["program"]): ReadonlyMap<string, AstNode> {
  const bindings = new Map<string, AstNode>();
  for (const stmt of program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    const decl =
      stmt.type === "ExportNamedDeclaration" && isAstNode(stmt["declaration"])
        ? stmt["declaration"]
        : stmt;
    if (decl.type !== "VariableDeclaration") {
      continue;
    }
    const declarations = decl["declarations"];
    if (!Array.isArray(declarations)) {
      continue;
    }
    for (const item of declarations) {
      if (!isAstNode(item) || item.type !== "VariableDeclarator") {
        continue;
      }
      const id = item["id"];
      const init = unwrapExpression(item["init"]);
      if (
        isAstNode(id) &&
        id.type === "Identifier" &&
        typeof id["name"] === "string" &&
        init !== undefined
      ) {
        bindings.set(id["name"], init);
      }
    }
  }
  return bindings;
}

function findExportedExpression(program: ParsedFile["program"]): AstNode | undefined {
  for (const stmt of program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      return unwrapExpression(stmt["declaration"]);
    }
    if (stmt.type === "ExpressionStatement") {
      const expr = unwrapExpression(stmt["expression"]);
      if (expr !== undefined && expr.type === "AssignmentExpression") {
        const left = unwrapExpression(expr["left"]);
        if (left !== undefined && left.type === "MemberExpression") {
          const obj = unwrapExpression(left["object"]);
          const prop = unwrapExpression(left["property"]);
          if (
            obj?.type === "Identifier" &&
            obj["name"] === "module" &&
            prop?.type === "Identifier" &&
            prop["name"] === "exports"
          ) {
            return unwrapExpression(expr["right"]);
          }
        }
      }
    }
  }
  return undefined;
}

function containsMergeConfigCall(
  node: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
  visited = new Set<string>(),
): boolean {
  let found = false;
  walkAst(node, {
    enter(cur) {
      if (found) {
        return false;
      }
      if (cur.type === "CallExpression") {
        const callee = getCalleeName(cur);
        if (callee !== undefined) {
          const lastSegment = callee.split(".").pop() ?? callee;
          if (MERGE_CONFIG_CALLEES.has(lastSegment)) {
            found = true;
            return false;
          }
        }
      }
      if (cur.type === "Identifier" && typeof cur["name"] === "string") {
        const name = cur["name"];
        if (!visited.has(name) && bindings.has(name)) {
          visited.add(name);
          const target = bindings.get(name);
          if (target !== undefined && containsMergeConfigCall(target, bindings, visited)) {
            found = true;
            return false;
          }
        }
      }
      return undefined;
    },
  });
  return found;
}

function extractReturnedObject(
  fnNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
  depth: number,
): AstNode | undefined {
  const body = fnNode["body"];
  if (!isAstNode(body)) {
    return undefined;
  }
  if (body.type !== "BlockStatement") {
    return resolveConfigObjectExpression(body, bindings, depth + 1);
  }
  const stmts = body["body"];
  if (!Array.isArray(stmts)) {
    return undefined;
  }
  for (const stmt of stmts) {
    if (isAstNode(stmt) && stmt.type === "ReturnStatement") {
      return resolveConfigObjectExpression(stmt["argument"], bindings, depth + 1);
    }
  }
  return undefined;
}

function resolveConfigObjectExpression(
  node: unknown,
  bindings: ReadonlyMap<string, AstNode>,
  depth = 0,
): AstNode | undefined {
  if (depth > 6) {
    return undefined;
  }
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "ObjectExpression") {
    return expr;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const target = bindings.get(expr["name"]);
    if (target !== undefined) {
      return resolveConfigObjectExpression(target, bindings, depth + 1);
    }
    return undefined;
  }
  if (
    expr.type === "ArrowFunctionExpression" ||
    expr.type === "FunctionExpression"
  ) {
    return extractReturnedObject(expr, bindings, depth + 1);
  }
  if (expr.type === "CallExpression") {
    const callee = getCalleeName(expr);
    if (callee !== undefined) {
      const lastSegment = callee.split(".").pop() ?? callee;
      if (MERGE_CONFIG_CALLEES.has(lastSegment)) {
        return undefined;
      }
      if (CONFIG_WRAPPER_CALLEES.has(lastSegment)) {
        const args = expr["arguments"];
        if (Array.isArray(args) && args.length > 0) {
          return resolveConfigObjectExpression(args[0], bindings, depth + 1);
        }
      }
    }
  }
  return undefined;
}

function nodeLine(parsed: ParsedFile, node: AstNode): number {
  const offset = typeof node.start === "number" ? node.start : 0;
  return lineNumberFromOffset(parsed.lineStarts, offset);
}

function scanVitestConfig(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  violations: Violation[],
): void {
  const bindings = indexLocalConstBindings(parsed.program);
  const exported = findExportedExpression(parsed.program);
  if (exported === undefined) {
    return;
  }

  // Bail cleanly if mergeConfig(...) is used anywhere in the exported config.
  if (containsMergeConfigCall(exported, bindings)) {
    return;
  }

  const rootObj = resolveConfigObjectExpression(exported, bindings);
  if (rootObj === undefined || rootObj.type !== "ObjectExpression") {
    return;
  }

  const hasTopSpread = hasSpreadElement(rootObj);

  // Explicit top-level `allowOnly: true`
  const topAllowOnly = getObjectProperty(rootObj, "allowOnly");
  if (
    topAllowOnly !== undefined &&
    getBooleanLiteralValue(topAllowOnly["value"]) === true
  ) {
    violations.push({
      code: TEST_003_CODE,
      severity,
      file: relPath,
      line: nodeLine(parsed, topAllowOnly),
      message:
        "Vitest config sets `allowOnly: true`, allowing `.only` tests to skip the suite in CI.",
      fix: "Remove `allowOnly: true` (or set `allowOnly: false` / `!process.env.CI`).",
      docsUrl: TEST_003_DOCS_URL,
    });
  }

  const testProp = getObjectProperty(rootObj, "test");
  if (testProp === undefined) {
    if (!hasTopSpread) {
      violations.push({
        code: TEST_003_CODE,
        severity,
        file: relPath,
        line: nodeLine(parsed, rootObj),
        message:
          "Vitest config is missing a `test` block configuring `restoreMocks: true` (or `mockReset: true`) and `unstubEnvs: true`.",
        fix: "Add `test: { restoreMocks: true, unstubEnvs: true }` (or `mockReset: true`) so spies, mocks, and stubbed env vars never leak between tests.",
        docsUrl: TEST_003_DOCS_URL,
      });
    }
    return;
  }

  const testObj = resolveConfigObjectExpression(testProp["value"], bindings);
  if (testObj === undefined || testObj.type !== "ObjectExpression") {
    return;
  }

  // Explicit `test.allowOnly: true`
  const testAllowOnly = getObjectProperty(testObj, "allowOnly");
  if (
    testAllowOnly !== undefined &&
    getBooleanLiteralValue(testAllowOnly["value"]) === true
  ) {
    violations.push({
      code: TEST_003_CODE,
      severity,
      file: relPath,
      line: nodeLine(parsed, testAllowOnly),
      message:
        "Vitest config sets `test.allowOnly: true`, allowing `.only` tests to silently skip the rest of the suite.",
      fix: "Remove `allowOnly: true` (or set `allowOnly: !process.env.CI`).",
      docsUrl: TEST_003_DOCS_URL,
    });
  }

  // Bail cleanly on missing-property checks if root or test object spreads inherited config.
  if (hasTopSpread || hasSpreadElement(testObj)) {
    return;
  }

  const hasRestoreMocks =
    getBooleanLiteralValue(
      getObjectProperty(testObj, "restoreMocks")?.["value"],
    ) === true;
  const hasMockReset =
    getBooleanLiteralValue(
      getObjectProperty(testObj, "mockReset")?.["value"],
    ) === true;
  const hasUnstubEnvs =
    getBooleanLiteralValue(
      getObjectProperty(testObj, "unstubEnvs")?.["value"],
    ) === true;

  const missingMockCleanup = !hasRestoreMocks && !hasMockReset;
  const missingEnvCleanup = !hasUnstubEnvs;

  if (missingMockCleanup && missingEnvCleanup) {
    violations.push({
      code: TEST_003_CODE,
      severity,
      file: relPath,
      line: nodeLine(parsed, testProp),
      message:
        "Vitest `test` config is missing mock cleanup (`restoreMocks: true` or `mockReset: true`) and `unstubEnvs: true`.",
      fix: "Set `restoreMocks: true` (or `mockReset: true`) and `unstubEnvs: true` inside `test: { ... }` to isolate mocks and environment variables across tests.",
      docsUrl: TEST_003_DOCS_URL,
    });
  } else if (missingMockCleanup) {
    violations.push({
      code: TEST_003_CODE,
      severity,
      file: relPath,
      line: nodeLine(parsed, testProp),
      message:
        "Vitest `test` config is missing `restoreMocks: true` (or `mockReset: true`).",
      fix: "Set `restoreMocks: true` (or `mockReset: true`) inside `test: { ... }` so spies and mock implementations are restored between tests.",
      docsUrl: TEST_003_DOCS_URL,
    });
  } else if (missingEnvCleanup) {
    violations.push({
      code: TEST_003_CODE,
      severity,
      file: relPath,
      line: nodeLine(parsed, testProp),
      message: "Vitest `test` config is missing `unstubEnvs: true`.",
      fix: "Set `unstubEnvs: true` inside `test: { ... }` so `vi.stubEnv(...)` calls do not leak into subsequent tests.",
      docsUrl: TEST_003_DOCS_URL,
    });
  }
}

function isUnconditionalArtifactOn(valueNode: unknown): boolean {
  const str = getStringLiteralValue(valueNode);
  if (str === "on") {
    return true;
  }
  const expr = unwrapExpression(valueNode);
  if (expr !== undefined && expr.type === "ObjectExpression") {
    const modeProp = getObjectProperty(expr, "mode");
    if (
      modeProp !== undefined &&
      getStringLiteralValue(modeProp["value"]) === "on"
    ) {
      return true;
    }
  }
  return false;
}

function checkPlaywrightUseObject(
  useObj: AstNode,
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  violations: Violation[],
): void {
  for (const key of ARTIFACT_KEYS) {
    const prop = getObjectProperty(useObj, key);
    if (prop !== undefined && isUnconditionalArtifactOn(prop["value"])) {
      const recommendation =
        key === "trace"
          ? '"on-first-retry" or "retain-on-failure"'
          : key === "video"
            ? '"retain-on-failure" or "on-first-retry"'
            : '"only-on-failure"';
      violations.push({
        code: TEST_003_CODE,
        severity,
        file: relPath,
        line: nodeLine(parsed, prop),
        message: `Playwright config sets unconditional \`${key}: "on"\`, recording artifacts even for passing tests.`,
        fix: `Use ${recommendation} for \`use.${key}\` instead of \`"on"\` to reduce CI runtime, memory, and artifact bloat.`,
        docsUrl: TEST_003_DOCS_URL,
      });
    }
  }
}

function scanPlaywrightConfig(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  violations: Violation[],
): void {
  const bindings = indexLocalConstBindings(parsed.program);
  const exported = findExportedExpression(parsed.program);
  if (exported === undefined) {
    return;
  }

  const rootObj = resolveConfigObjectExpression(exported, bindings);
  if (rootObj === undefined || rootObj.type !== "ObjectExpression") {
    return;
  }

  const hasTopSpread = hasSpreadElement(rootObj);

  // Check `forbidOnly`
  const forbidOnlyProp = getObjectProperty(rootObj, "forbidOnly");
  if (forbidOnlyProp === undefined) {
    if (!hasTopSpread) {
      violations.push({
        code: TEST_003_CODE,
        severity,
        file: relPath,
        line: nodeLine(parsed, rootObj),
        message:
          "Playwright config is missing `forbidOnly`, allowing `test.only` to silently skip E2E specs in CI.",
        fix: "Set `forbidOnly: !!process.env.CI` (or `Boolean(process.env.CI)`) in your Playwright config.",
        docsUrl: TEST_003_DOCS_URL,
      });
    }
  } else if (getBooleanLiteralValue(forbidOnlyProp["value"]) === false) {
    violations.push({
      code: TEST_003_CODE,
      severity,
      file: relPath,
      line: nodeLine(parsed, forbidOnlyProp),
      message:
        "Playwright config explicitly sets `forbidOnly: false`, allowing `test.only` to silently skip E2E specs in CI.",
      fix: "Set `forbidOnly: !!process.env.CI` instead of `forbidOnly: false`.",
      docsUrl: TEST_003_DOCS_URL,
    });
  }

  // Check top-level `use: { ... }` (explicit `"on"` is always flagged even with spread)
  const useProp = getObjectProperty(rootObj, "use");
  if (useProp !== undefined) {
    const useObj = resolveConfigObjectExpression(useProp["value"], bindings);
    if (useObj !== undefined && useObj.type === "ObjectExpression") {
      checkPlaywrightUseObject(useObj, parsed, relPath, severity, violations);
    }
  }

  // Check per-project `projects: [{ use: { ... } }]`
  const projectsProp = getObjectProperty(rootObj, "projects");
  if (projectsProp !== undefined) {
    const projectsExpr = unwrapExpression(projectsProp["value"]);
    if (projectsExpr !== undefined && projectsExpr.type === "ArrayExpression") {
      const elements = projectsExpr["elements"];
      if (Array.isArray(elements)) {
        for (const el of elements) {
          const projObj = resolveConfigObjectExpression(el, bindings);
          if (projObj === undefined || projObj.type !== "ObjectExpression") {
            continue;
          }
          const projUseProp = getObjectProperty(projObj, "use");
          if (projUseProp !== undefined) {
            const projUseObj = resolveConfigObjectExpression(
              projUseProp["value"],
              bindings,
            );
            if (
              projUseObj !== undefined &&
              projUseObj.type === "ObjectExpression"
            ) {
              checkPlaywrightUseObject(
                projUseObj,
                parsed,
                relPath,
                severity,
                violations,
              );
            }
          }
        }
      }
    }
  }
}

export const testConfigHygieneRule: Rule = {
  code: TEST_003_CODE,
  tier: "arch",
  defaultSeverity: "warn",
  title: "Enforce Vitest & Playwright test configuration hygiene",
  description:
    "Audits Vitest (`vitest*.config.*`) and Playwright (`playwright*.config.*`) configs: flags `allowOnly: true` and missing mock/env cleanup (`restoreMocks: true` or `mockReset: true`, plus `unstubEnvs: true`) in Vitest (bailing cleanly on `mergeConfig(...)` and `SpreadElement` for missing-property checks), and flags missing/`false` `forbidOnly` and unconditional `trace: \"on\"`, `video: \"on\"`, or `screenshot: \"on\"` in Playwright.",
  remediation: TEST_003_REMEDIATION,
  configKeys: ["tiers.arch", "rules.TEST-003", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'import { defineConfig } from "vitest/config";',
      "export default defineConfig({",
      "  test: {",
      "    allowOnly: true,",
      "  },",
      "});",
    ].join("\n"),
    good: [
      'import { defineConfig } from "vitest/config";',
      "export default defineConfig({",
      "  test: {",
      "    restoreMocks: true,",
      "    unstubEnvs: true,",
      "  },",
      "});",
    ].join("\n"),
  },
  docsUrl: TEST_003_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isTestConfigFile });
    if (files.length === 0) {
      return [];
    }

    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const absPath = resolveSafePathWithinCwd(context.cwd, relPath);
      if (absPath === null) {
        continue;
      }
      const parsed = astCache.parseFile(absPath, relPath);
      if (parsed === null) {
        continue;
      }
      if (isVitestConfigFile(relPath)) {
        scanVitestConfig(parsed, relPath, context.severity, violations);
      } else if (isPlaywrightConfigFile(relPath)) {
        scanPlaywrightConfig(parsed, relPath, context.severity, violations);
      }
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
