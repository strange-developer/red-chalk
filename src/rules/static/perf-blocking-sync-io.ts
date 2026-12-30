import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getPropertyName,
  hasRuntimeImport,
  isAstNode,
  isFunctionNode,
  isLoopNode,
  lineNumberFromOffset,
  unwrapExpression,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import {
  isNonTestCodeFile,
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

const RULE_CODE = "PERF-006";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const NODE_SYNC_PACKAGES = [
  "node:fs",
  "fs",
  "node:child_process",
  "child_process",
  "node:crypto",
  "crypto",
  "node:zlib",
  "zlib",
] as const;

type SyncModuleKey = "fs" | "child_process" | "crypto" | "zlib";

const SYNC_APIS_BY_MODULE: Readonly<Record<SyncModuleKey, ReadonlySet<string>>> = {
  fs: new Set([
    "readFileSync",
    "writeFileSync",
    "appendFileSync",
    "readdirSync",
    "statSync",
    "lstatSync",
    "realpathSync",
    "existsSync",
    "mkdirSync",
    "rmSync",
    "unlinkSync",
    "copyFileSync",
    "renameSync",
    "openSync",
    "readSync",
    "writeSync",
    "closeSync",
    "accessSync",
    "chmodSync",
    "chownSync",
    "fsyncSync",
    "truncateSync",
  ]),
  child_process: new Set(["execSync", "execFileSync", "spawnSync"]),
  crypto: new Set([
    "pbkdf2Sync",
    "scryptSync",
    "generateKeyPairSync",
    "generateKeySync",
    "randomFillSync",
    "hkdfSync",
    "argon2Sync",
  ]),
  zlib: new Set([
    "deflateSync",
    "deflateRawSync",
    "gzipSync",
    "inflateSync",
    "inflateRawSync",
    "gunzipSync",
    "unzipSync",
    "brotliCompressSync",
    "brotliDecompressSync",
  ]),
};

const EXEMPT_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)scripts\//i,
  /\.config\./i,
  /(?:^|\/)cli\.(?:ts|js|mts|mjs|cts|cjs)$/i,
  /(?:^|\/)bin\//i,
];

const NEST_CLASS_DECORATORS = new Set(["Controller", "Injectable"]);
const NEST_STARTUP_HOOKS = new Set(["onModuleInit", "onApplicationBootstrap"]);
const EXPLICIT_SYNC_FN_PATTERN = /Sync$/;

export const PERF_006_REMEDIATION =
  "Replace synchronous Node.js `fs`, `child_process`, `crypto`, and `zlib` calls on async/server/loop runtime paths with their non-blocking async equivalents (`node:fs/promises`, async `execFile`/`spawn`, callback/promisified `crypto` and `zlib`).";

function normalizeModuleKey(source: string): SyncModuleKey | undefined {
  const bare = source.startsWith("node:") ? source.slice(5) : source;
  if (
    bare === "fs" ||
    bare === "child_process" ||
    bare === "crypto" ||
    bare === "zlib"
  ) {
    return bare;
  }
  return undefined;
}

function isExemptFile(relPath: string, source: string): boolean {
  if (source.startsWith("#!")) {
    return true;
  }
  const posixRel = toPosixPath(relPath);
  return EXEMPT_FILE_PATTERNS.some((pattern) => pattern.test(posixRel));
}

interface SyncImportBindings {
  readonly namespaces: ReadonlyMap<string, SyncModuleKey>;
  readonly directLocals: ReadonlyMap<
    string,
    { readonly mod: SyncModuleKey; readonly api: string }
  >;
}

function collectSyncImportBindings(parsed: ParsedFile): SyncImportBindings {
  const namespaces = new Map<string, SyncModuleKey>();
  const directLocals = new Map<
    string,
    { readonly mod: SyncModuleKey; readonly api: string }
  >();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    const mod = normalizeModuleKey(binding.source);
    if (mod === undefined) {
      continue;
    }
    if (binding.importedName === "*" || binding.importedName === "default") {
      namespaces.set(binding.localName, mod);
    } else if (SYNC_APIS_BY_MODULE[mod].has(binding.importedName)) {
      directLocals.set(binding.localName, { mod, api: binding.importedName });
    }
  }

  // Also track destructuring from namespace bindings: `const { readFileSync } = fs;`
  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      const init = unwrapExpression(node["init"]);
      if (
        !isAstNode(id) ||
        id.type !== "ObjectPattern" ||
        init === undefined ||
        init.type !== "Identifier" ||
        typeof init["name"] !== "string"
      ) {
        return;
      }
      const mod = namespaces.get(init["name"]);
      if (mod === undefined) {
        return;
      }
      const props = id["properties"];
      if (!Array.isArray(props)) {
        return;
      }
      for (const prop of props) {
        if (!isAstNode(prop) || prop.type !== "Property") {
          continue;
        }
        const keyName = getPropertyName(prop["key"]);
        if (keyName === undefined || !SYNC_APIS_BY_MODULE[mod].has(keyName)) {
          continue;
        }
        const val = prop["value"];
        const localName =
          isAstNode(val) &&
          val.type === "Identifier" &&
          typeof val["name"] === "string"
            ? val["name"]
            : keyName;
        directLocals.set(localName, { mod, api: keyName });
      }
    },
  });

  return { namespaces, directLocals };
}

function resolveImportedSyncCall(
  callNode: AstNode,
  bindings: SyncImportBindings,
): { readonly mod: SyncModuleKey; readonly api: string } | undefined {
  const chain = getMemberChain(callNode["callee"]);
  if (chain === undefined) {
    return undefined;
  }
  if (chain.length === 1) {
    const local = chain[0];
    return local !== undefined ? bindings.directLocals.get(local) : undefined;
  }
  if (chain.length === 2) {
    const [ns, method] = chain;
    if (ns !== undefined && method !== undefined) {
      const mod = bindings.namespaces.get(ns);
      if (mod !== undefined && SYNC_APIS_BY_MODULE[mod].has(method)) {
        return { mod, api: method };
      }
    }
  }
  return undefined;
}

function hasNestRuntimeDecorator(classNode: AstNode): boolean {
  const decorators = classNode["decorators"];
  if (!Array.isArray(decorators)) {
    return false;
  }
  for (const dec of decorators) {
    if (!isAstNode(dec) || dec.type !== "Decorator") {
      continue;
    }
    const expr = unwrapExpression(dec["expression"]);
    if (expr === undefined) {
      continue;
    }
    let name: string | undefined;
    if (expr.type === "Identifier" && typeof expr["name"] === "string") {
      name = expr["name"];
    } else if (expr.type === "CallExpression") {
      const chain = getMemberChain(expr["callee"]);
      name = chain !== undefined ? chain[chain.length - 1] : undefined;
    }
    if (name !== undefined && NEST_CLASS_DECORATORS.has(name)) {
      return true;
    }
  }
  return false;
}

function getEnclosingFunctionName(
  fnNode: AstNode,
  fnIndex: number,
  ancestors: readonly AstNode[],
): string | undefined {
  const id = fnNode["id"];
  if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
    return id["name"];
  }
  const parent = fnIndex > 0 ? ancestors[fnIndex - 1] : undefined;
  if (parent === undefined) {
    return undefined;
  }
  if (parent.type === "VariableDeclarator" && parent["init"] === fnNode) {
    const varId = parent["id"];
    if (
      isAstNode(varId) &&
      varId.type === "Identifier" &&
      typeof varId["name"] === "string"
    ) {
      return varId["name"];
    }
  }
  if (
    (parent.type === "MethodDefinition" ||
      parent.type === "PropertyDefinition" ||
      parent.type === "Property") &&
    parent["value"] === fnNode
  ) {
    return getPropertyName(parent["key"]);
  }
  return undefined;
}

function collectTopLevelCalledFunctionNames(parsed: ParsedFile): ReadonlySet<string> {
  const names = new Set<string>();
  for (const stmt of parsed.program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    walkAst(stmt, {
      enter(node) {
        if (isFunctionNode(node)) {
          return false;
        }
        if (node.type === "CallExpression") {
          const callee = unwrapExpression(node["callee"]);
          if (
            callee !== undefined &&
            callee.type === "Identifier" &&
            typeof callee["name"] === "string"
          ) {
            names.add(callee["name"]);
          }
        }
      },
    });
  }
  return names;
}

function getBlockingContextReason(
  ancestors: readonly AstNode[],
  topLevelCalledFns: ReadonlySet<string>,
): string | undefined {
  let hasEnclosingFunction = false;
  let inAsync = false;
  let inLoopBeforeFunction = false;
  let inLoopInsideFunction = false;
  let inNestRuntimeMethod = false;
  let sawNamedFunction = false;
  let isCalledAtModuleStartup = false;

  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc === undefined) {
      continue;
    }

    if (isLoopNode(anc)) {
      inLoopBeforeFunction = true;
      continue;
    }

    if (isFunctionNode(anc)) {
      hasEnclosingFunction = true;
      if (inLoopBeforeFunction) {
        inLoopInsideFunction = true;
      }

      const parent = i > 0 ? ancestors[i - 1] : undefined;
      if (
        parent !== undefined &&
        (parent.type === "MethodDefinition" ||
          parent.type === "PropertyDefinition")
      ) {
        if (parent.type === "MethodDefinition" && parent["kind"] === "constructor") {
          return undefined;
        }
        const methodName = getPropertyName(parent["key"]);
        if (methodName !== undefined) {
          if (NEST_STARTUP_HOOKS.has(methodName)) {
            return undefined;
          }
          if (!sawNamedFunction && EXPLICIT_SYNC_FN_PATTERN.test(methodName)) {
            return undefined;
          }
          sawNamedFunction = true;
        }
        // Check if parent class is decorated with @Controller or @Injectable
        const classBody = i > 1 ? ancestors[i - 2] : undefined;
        const classNode = i > 2 ? ancestors[i - 3] : undefined;
        if (
          classBody !== undefined &&
          classBody.type === "ClassBody" &&
          classNode !== undefined &&
          (classNode.type === "ClassDeclaration" ||
            classNode.type === "ClassExpression") &&
          hasNestRuntimeDecorator(classNode)
        ) {
          inNestRuntimeMethod = true;
        }
      } else {
        const fnName = getEnclosingFunctionName(anc, i, ancestors);
        if (fnName !== undefined) {
          if (!sawNamedFunction && EXPLICIT_SYNC_FN_PATTERN.test(fnName)) {
            return undefined;
          }
          if (topLevelCalledFns.has(fnName)) {
            isCalledAtModuleStartup = true;
          }
          sawNamedFunction = true;
        }
      }

      if (anc["async"] === true) {
        inAsync = true;
      }
    }
  }

  if (!hasEnclosingFunction) {
    return undefined;
  }
  if (inAsync) {
    return "inside an `async` function";
  }
  if (inNestRuntimeMethod) {
    return "inside a `@Controller`/`@Injectable` method";
  }
  if (inLoopInsideFunction) {
    if (isCalledAtModuleStartup) {
      return undefined;
    }
    return "inside a loop";
  }
  return undefined;
}

function getAsyncReplacementHint(mod: SyncModuleKey, api: string): string {
  const asyncName = api.endsWith("Sync") ? api.slice(0, -4) : api;
  switch (mod) {
    case "fs":
      return `Use \`node:fs/promises\` (\`${asyncName}\`) instead of \`${api}\` to avoid blocking the Node.js event loop.`;
    case "child_process":
      return `Use async \`${asyncName}\` (or promisified \`execFile\`/\`spawn\`) instead of \`${api}\` to avoid blocking the event loop.`;
    case "crypto":
      return `Use the async callback/promisified \`node:crypto\` \`${asyncName}\` API instead of \`${api}\` so heavy cryptographic work runs on the libuv threadpool.`;
    case "zlib":
      return `Use async streaming or promisified \`node:zlib\` \`${asyncName}\` with \`maxOutputLength\` instead of \`${api}\` to avoid blocking the event loop.`;
  }
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  if (isExemptFile(relPath, parsed.source)) {
    return [];
  }
  if (!hasRuntimeImport(parsed, NODE_SYNC_PACKAGES)) {
    return [];
  }

  const bindings = collectSyncImportBindings(parsed);
  if (bindings.namespaces.size === 0 && bindings.directLocals.size === 0) {
    return [];
  }

  const topLevelCalledFns = collectTopLevelCalledFunctionNames(parsed);
  const violations: Violation[] = [];

  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (node.type !== "CallExpression") {
        return;
      }
      const matched = resolveImportedSyncCall(node, bindings);
      if (matched === undefined) {
        return;
      }
      const contextReason = getBlockingContextReason(ancestors, topLevelCalledFns);
      if (contextReason === undefined) {
        return;
      }

      const offset = typeof node.start === "number" ? node.start : 0;
      const line = lineNumberFromOffset(parsed.lineStarts, offset);

      violations.push({
        code: RULE_CODE,
        severity,
        file: relPath,
        line,
        message: `Blocking synchronous Node.js API \`${matched.api}\` (from \`node:${matched.mod}\`) is called ${contextReason}.`,
        fix: getAsyncReplacementHint(matched.mod, matched.api),
        docsUrl: DOCS_URL,
      });
    },
  });

  return violations;
}

export const perfBlockingSyncIoRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow blocking sync Node.js I/O and crypto on runtime paths",
  description:
    "Flags imported synchronous `node:fs`, `node:child_process`, `node:crypto`, and `node:zlib` calls executed inside `async` functions, `@Controller`/`@Injectable` methods (excluding constructors and NestJS startup hooks), or loops inside functions. Exempts shebang CLI entrypoints, `scripts/`, `bin/`, `*.config.*`, `cli.*`, top-level startup code, constructors, and `*Sync`-named helpers.",
  remediation: PERF_006_REMEDIATION,
  configKeys: ["tiers.static", "rules.PERF-006", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'import { readFileSync } from "node:fs";',
      "",
      "export async function loadInvoice(path: string): Promise<string> {",
      '  return readFileSync(path, "utf8");',
      "}",
    ].join("\n"),
    good: [
      'import { readFile } from "node:fs/promises";',
      "",
      "export async function loadInvoice(path: string): Promise<string> {",
      '  return readFile(path, "utf8");',
      "}",
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
    });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(
        path.resolve(context.cwd, relPath),
        relPath,
      );
      if (parsed === null) {
        continue;
      }
      violations.push(...checkParsedFile(parsed, relPath, context.severity));
    }

    return violations;
  },
};
