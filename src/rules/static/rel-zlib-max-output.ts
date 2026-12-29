import path from "node:path";
import {
  getAstCache,
  getCalleeName,
  getMemberChain,
  getNumericLiteralValue,
  getObjectProperty,
  getPropertyName,
  hasRuntimeImport,
  hasSpreadElement,
  isAstNode,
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

const RULE_CODE = "REL-005";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const ZLIB_PACKAGES = ["node:zlib", "zlib"] as const;
const UTIL_PACKAGES = ["node:util", "util"] as const;

const STREAMING_DECOMPRESS_APIS = new Set([
  "createInflate",
  "createInflateRaw",
  "createGunzip",
  "createUnzip",
  "createBrotliDecompress",
]);

const SYNC_DECOMPRESS_APIS = new Set([
  "inflateSync",
  "inflateRawSync",
  "gunzipSync",
  "unzipSync",
  "brotliDecompressSync",
]);

const CALLBACK_DECOMPRESS_APIS = new Set([
  "inflate",
  "inflateRaw",
  "gunzip",
  "unzip",
  "brotliDecompress",
]);

type DecompressKind = "streaming" | "sync" | "callback" | "promisified";

interface ResolvedZlibCall {
  readonly apiName: string;
  readonly kind: DecompressKind;
}

export const REL_005_REMEDIATION =
  "Pass an explicit positive finite `maxOutputLength` option (for example `{ maxOutputLength: 10 * 1024 * 1024 }`) to every `node:zlib` decompression call to protect against zip/gzip decompression bombs.";

function isZlibPackage(source: string): boolean {
  return source === "node:zlib" || source === "zlib";
}

function isUtilPackage(source: string): boolean {
  return source === "node:util" || source === "util";
}

function classifyZlibApi(apiName: string): DecompressKind | undefined {
  if (STREAMING_DECOMPRESS_APIS.has(apiName)) {
    return "streaming";
  }
  if (SYNC_DECOMPRESS_APIS.has(apiName)) {
    return "sync";
  }
  if (CALLBACK_DECOMPRESS_APIS.has(apiName)) {
    return "callback";
  }
  return undefined;
}

interface ZlibBindings {
  readonly namespaceLocals: ReadonlySet<string>;
  readonly directLocals: ReadonlyMap<string, ResolvedZlibCall>;
  readonly promisifyLocals: ReadonlySet<string>;
  readonly utilNamespaces: ReadonlySet<string>;
}

function collectZlibBindings(parsed: ParsedFile): ZlibBindings {
  const namespaceLocals = new Set<string>();
  const directLocals = new Map<string, ResolvedZlibCall>();
  const promisifyLocals = new Set<string>();
  const utilNamespaces = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    if (isZlibPackage(binding.source)) {
      if (binding.importedName === "*" || binding.importedName === "default") {
        namespaceLocals.add(binding.localName);
      } else {
        const kind = classifyZlibApi(binding.importedName);
        if (kind !== undefined) {
          directLocals.set(binding.localName, {
            apiName: binding.importedName,
            kind,
          });
        }
      }
    } else if (isUtilPackage(binding.source)) {
      if (binding.importedName === "*" || binding.importedName === "default") {
        utilNamespaces.add(binding.localName);
      } else if (binding.importedName === "promisify") {
        promisifyLocals.add(binding.localName);
      }
    }
  }

  // Track destructuring from zlib namespace (`const { gunzip } = zlib;`)
  // and `promisify(zlib.gunzip)` / `util.promisify(gunzip)` bindings.
  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      const init = unwrapExpression(node["init"]);
      if (!isAstNode(id) || init === undefined) {
        return;
      }

      // const { gunzip, createGunzip: makeGunzip } = zlib;
      if (
        id.type === "ObjectPattern" &&
        init.type === "Identifier" &&
        typeof init["name"] === "string" &&
        namespaceLocals.has(init["name"])
      ) {
        const props = id["properties"];
        if (Array.isArray(props)) {
          for (const prop of props) {
            if (!isAstNode(prop) || prop.type !== "Property") {
              continue;
            }
            const keyName = getPropertyName(prop["key"]);
            if (keyName === undefined) {
              continue;
            }
            const kind = classifyZlibApi(keyName);
            if (kind === undefined) {
              continue;
            }
            const val = prop["value"];
            const localName =
              isAstNode(val) &&
              val.type === "Identifier" &&
              typeof val["name"] === "string"
                ? val["name"]
                : keyName;
            directLocals.set(localName, { apiName: keyName, kind });
          }
        }
        return;
      }

      // const { promisify } = util;
      if (
        id.type === "ObjectPattern" &&
        init.type === "Identifier" &&
        typeof init["name"] === "string" &&
        utilNamespaces.has(init["name"])
      ) {
        const props = id["properties"];
        if (Array.isArray(props)) {
          for (const prop of props) {
            if (!isAstNode(prop) || prop.type !== "Property") {
              continue;
            }
            if (getPropertyName(prop["key"]) === "promisify") {
              const val = prop["value"];
              const localName =
                isAstNode(val) &&
                val.type === "Identifier" &&
                typeof val["name"] === "string"
                  ? val["name"]
                  : "promisify";
              promisifyLocals.add(localName);
            }
          }
        }
        return;
      }

      // const gunzipAsync = promisify(zlib.gunzip) / util.promisify(gunzip)
      if (
        id.type === "Identifier" &&
        typeof id["name"] === "string" &&
        init.type === "CallExpression"
      ) {
        const promisified = resolvePromisifiedZlibTarget(
          init,
          namespaceLocals,
          directLocals,
          promisifyLocals,
          utilNamespaces,
        );
        if (promisified !== undefined) {
          directLocals.set(id["name"], {
            apiName: `promisify(${promisified})`,
            kind: "promisified",
          });
        }
      }
    },
  });

  return { namespaceLocals, directLocals, promisifyLocals, utilNamespaces };
}

function isPromisifyCall(
  callNode: AstNode,
  promisifyLocals: ReadonlySet<string>,
  utilNamespaces: ReadonlySet<string>,
): boolean {
  const chain = getMemberChain(callNode["callee"]);
  if (chain === undefined) {
    return false;
  }
  if (chain.length === 1) {
    const first = chain[0];
    return first !== undefined && promisifyLocals.has(first);
  }
  if (chain.length === 2) {
    const [obj, prop] = chain;
    return obj !== undefined && utilNamespaces.has(obj) && prop === "promisify";
  }
  return false;
}

function resolveZlibTargetFromExpr(
  exprNode: unknown,
  namespaceLocals: ReadonlySet<string>,
  directLocals: ReadonlyMap<string, ResolvedZlibCall>,
): ResolvedZlibCall | undefined {
  const chain = getMemberChain(exprNode);
  if (chain === undefined) {
    return undefined;
  }
  if (chain.length === 1) {
    const local = chain[0];
    return local !== undefined ? directLocals.get(local) : undefined;
  }
  if (chain.length === 2) {
    const [ns, method] = chain;
    if (
      ns !== undefined &&
      method !== undefined &&
      namespaceLocals.has(ns)
    ) {
      const kind = classifyZlibApi(method);
      if (kind !== undefined) {
        return { apiName: `${ns}.${method}`, kind };
      }
    }
  }
  return undefined;
}

function resolvePromisifiedZlibTarget(
  callNode: AstNode,
  namespaceLocals: ReadonlySet<string>,
  directLocals: ReadonlyMap<string, ResolvedZlibCall>,
  promisifyLocals: ReadonlySet<string>,
  utilNamespaces: ReadonlySet<string>,
): string | undefined {
  if (!isPromisifyCall(callNode, promisifyLocals, utilNamespaces)) {
    return undefined;
  }
  const args = callNode["arguments"];
  if (!Array.isArray(args) || args.length === 0) {
    return undefined;
  }
  const target = resolveZlibTargetFromExpr(
    args[0],
    namespaceLocals,
    directLocals,
  );
  if (target !== undefined && target.kind === "callback") {
    return target.apiName;
  }
  return undefined;
}

function isNullOrUndefinedExpr(node: unknown): boolean {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return true;
  }
  if (expr.type === "Literal" && expr["value"] === null) {
    return true;
  }
  if (expr.type === "Identifier" && expr["name"] === "undefined") {
    return true;
  }
  if (expr.type === "UnaryExpression" && expr["operator"] === "void") {
    return true;
  }
  return false;
}

function evaluateConstantNumber(node: unknown): number | undefined {
  const direct = getNumericLiteralValue(node);
  if (direct !== undefined) {
    return direct;
  }
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && expr["name"] === "NaN") {
    return Number.NaN;
  }
  if (expr.type === "MemberExpression") {
    const chain = getMemberChain(expr);
    if (chain !== undefined && chain.length === 2 && chain[0] === "Number") {
      if (chain[1] === "POSITIVE_INFINITY") {
        return Number.POSITIVE_INFINITY;
      }
      if (chain[1] === "NEGATIVE_INFINITY") {
        return Number.NEGATIVE_INFINITY;
      }
      if (chain[1] === "NaN") {
        return Number.NaN;
      }
    }
  }
  if (expr.type === "UnaryExpression") {
    const inner = evaluateConstantNumber(expr["argument"]);
    if (inner !== undefined) {
      if (expr["operator"] === "-") {
        return -inner;
      }
      if (expr["operator"] === "+") {
        return inner;
      }
    }
  }
  if (expr.type === "BinaryExpression") {
    const left = evaluateConstantNumber(expr["left"]);
    const right = evaluateConstantNumber(expr["right"]);
    if (left !== undefined && right !== undefined) {
      switch (expr["operator"]) {
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        case "/":
          return right === 0 ? Number.NaN : left / right;
        case "<<":
          return left << right;
        case "**":
          return left ** right;
        default:
          return undefined;
      }
    }
  }
  return undefined;
}

function inspectOptionsArg(
  optionsArg: unknown,
  apiName: string,
): string | undefined {
  const expr = unwrapExpression(optionsArg);
  if (expr === undefined || isNullOrUndefinedExpr(expr)) {
    return `\`${apiName}\` decompression call passes a nullish options argument without \`maxOutputLength\`.`;
  }
  if (expr.type !== "ObjectExpression") {
    return undefined;
  }

  const prop = getObjectProperty(expr, "maxOutputLength");
  if (prop === undefined) {
    if (hasSpreadElement(expr)) {
      return undefined;
    }
    return `\`${apiName}\` decompression call omits \`maxOutputLength\` in its options object.`;
  }

  const valueNode = unwrapExpression(prop["value"]);
  if (isNullOrUndefinedExpr(valueNode)) {
    return `\`${apiName}\` decompression call sets \`maxOutputLength\` to \`null\` or \`undefined\`.`;
  }

  const numericValue = evaluateConstantNumber(valueNode);
  if (numericValue !== undefined) {
    if (!Number.isFinite(numericValue)) {
      return `\`${apiName}\` decompression call sets \`maxOutputLength\` to a non-finite value (\`${String(numericValue)}\`).`;
    }
    if (numericValue <= 0) {
      return `\`${apiName}\` decompression call sets \`maxOutputLength\` to \`${String(numericValue)}\` (must be > 0).`;
    }
  }

  return undefined;
}

function checkDecompressCall(
  callNode: AstNode,
  resolved: ResolvedZlibCall,
): string | undefined {
  const rawArgs = callNode["arguments"];
  const args = Array.isArray(rawArgs) ? rawArgs : [];

  if (resolved.kind === "streaming") {
    if (args.length < 1) {
      return `\`${resolved.apiName}\` streaming decompression call omits the options object with \`maxOutputLength\`.`;
    }
    return inspectOptionsArg(args[0], resolved.apiName);
  }

  if (resolved.kind === "sync" || resolved.kind === "promisified") {
    if (args.length < 2) {
      return `\`${resolved.apiName}\` decompression call omits the options object with \`maxOutputLength\`.`;
    }
    return inspectOptionsArg(args[1], resolved.apiName);
  }

  // Callback API: fn(buf, cb) vs fn(buf, opts, cb)
  if (args.length < 2) {
    return `\`${resolved.apiName}\` decompression call omits the options object with \`maxOutputLength\`.`;
  }
  if (args.length === 2) {
    const secondArg = unwrapExpression(args[1]);
    if (secondArg !== undefined && secondArg.type === "ObjectExpression") {
      return inspectOptionsArg(secondArg, resolved.apiName);
    }
    return `\`${resolved.apiName}\` callback decompression call omits the options object with \`maxOutputLength\`.`;
  }
  return inspectOptionsArg(args[1], resolved.apiName);
}

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  if (!hasRuntimeImport(parsed, ZLIB_PACKAGES)) {
    return [];
  }

  const bindings = collectZlibBindings(parsed);
  if (
    bindings.namespaceLocals.size === 0 &&
    bindings.directLocals.size === 0
  ) {
    return [];
  }

  const violations: Violation[] = [];

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "CallExpression") {
        return;
      }

      let resolved = resolveZlibTargetFromExpr(
        node["callee"],
        bindings.namespaceLocals,
        bindings.directLocals,
      );

      // Also support inline `promisify(zlib.gunzip)(buf)` calls.
      if (resolved === undefined) {
        const callee = unwrapExpression(node["callee"]);
        if (callee !== undefined && callee.type === "CallExpression") {
          const targetName = resolvePromisifiedZlibTarget(
            callee,
            bindings.namespaceLocals,
            bindings.directLocals,
            bindings.promisifyLocals,
            bindings.utilNamespaces,
          );
          if (targetName !== undefined) {
            resolved = {
              apiName: `promisify(${targetName})`,
              kind: "promisified",
            };
          }
        }
      }

      if (resolved === undefined) {
        return;
      }

      const message = checkDecompressCall(node, resolved);
      if (message === undefined) {
        return;
      }

      const offset = typeof node.start === "number" ? node.start : 0;
      const line = lineNumberFromOffset(parsed.lineStarts, offset);
      const calleeDisplay = getCalleeName(node) ?? resolved.apiName;

      violations.push({
        code: RULE_CODE,
        severity,
        file: relPath,
        line,
        message,
        fix: `Pass \`{ maxOutputLength: <positive-byte-limit> }\` to \`${calleeDisplay}\` (for example \`10 * 1024 * 1024\`) to bound decompressed output size.`,
        docsUrl: DOCS_URL,
      });
    },
  });

  return violations;
}

export const relZlibMaxOutputRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require `maxOutputLength` on `node:zlib` decompression",
  description:
    "Flags `node:zlib` streaming, buffer, callback, sync, and `promisify`-wrapped decompression calls that omit `maxOutputLength` or set it to `<= 0`, `Infinity`, `null`, or `undefined`, preventing zip/gzip decompression bomb memory exhaustion.",
  remediation: REL_005_REMEDIATION,
  configKeys: ["tiers.static", "rules.REL-005", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'import { createGunzip, gunzipSync } from "node:zlib";',
      "",
      "const stream = createGunzip();",
      "const data = gunzipSync(payload);",
      "const unbounded = gunzipSync(payload, { maxOutputLength: Infinity });",
    ].join("\n"),
    good: [
      'import { createGunzip, gunzipSync } from "node:zlib";',
      "",
      "const MAX_BYTES = 10 * 1024 * 1024;",
      "const stream = createGunzip({ maxOutputLength: MAX_BYTES });",
      "const data = gunzipSync(payload, { maxOutputLength: MAX_BYTES });",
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
