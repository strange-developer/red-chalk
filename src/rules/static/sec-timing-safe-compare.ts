import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
  getCalleeName,
  getMemberChain,
  getPropertyName,
  getStringLiteralValue,
  hasRuntimeImport,
  isAstNode,
  isFunctionNode,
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

const RULE_CODE = "SEC-001";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const CRYPTO_PACKAGES = ["node:crypto", "crypto"] as const;

const EQUALITY_OPERATORS = new Set(["===", "!==", "==", "!="]);
const COMPARISON_OPERATORS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">="]);

const CRYPTO_CALL_NAMES = new Set([
  "createHmac",
  "createHash",
  "timingSafeEqual",
  "pbkdf2",
  "pbkdf2Sync",
  "scrypt",
  "scryptSync",
]);

const SUBTLE_CRYPTO_METHODS = new Set(["verify", "sign", "digest"]);

const CRYPTO_FILE_PATH_PATTERN = /(?:webhook|signature|hmac|digest|crypto|secret)/i;

const NORMALIZER_METHODS = new Set(["trim", "toLowerCase", "toUpperCase", "toString"]);

const STRONG_SECRET_SINGLE_WORDS = new Set([
  "signature",
  "signatures",
  "hmac",
  "digest",
  "digests",
  "secret",
  "secrets",
]);

const NON_CRYPTO_SIGNATURE_WORDS = new Set([
  "arg",
  "args",
  "argument",
  "arguments",
  "param",
  "params",
  "parameter",
  "parameters",
  "type",
  "types",
  "method",
  "function",
  "func",
  "fn",
  "call",
  "construct",
  "index",
  "overload",
  "member",
  "sql",
  "proc",
  "procedure",
  "routine",
  "email",
  "mail",
]);

const NON_CRYPTO_DIGEST_WORDS = new Set([
  "email",
  "mail",
  "daily",
  "weekly",
  "monthly",
  "notification",
  "news",
  "summary",
  "feed",
]);

const STRONG_SECRET_PAIR_FIRST = new Set([
  "webhook",
  "signing",
  "shared",
  "client",
  "api",
  "secret",
  "token",
  "password",
  "key",
  "auth",
  "expected",
  "provided",
  "computed",
  "mac",
]);

const STRONG_SECRET_PAIR_SECOND = new Set([
  "secret",
  "hash",
  "signature",
  "hmac",
  "digest",
]);

const CONTEXT_SECRET_COMPOUND_PATTERN =
  /^(?:api[_-]?key|auth[_-]?token|bearer[_-]?token|access[_-]?token|session[_-]?token|csrf[_-]?token|verify[_-]?token|expected[_-]?hash|provided[_-]?hash|computed[_-]?hash|expected[_-]?token|provided[_-]?token|computed[_-]?token|passphrase|password|client[_-]?key|signing[_-]?key|webhook[_-]?token)$/i;

export const SEC_001_REMEDIATION =
  "Use constant-time comparison (`crypto.timingSafeEqual` with an explicit `.byteLength`/`.length` pre-check or a centralized `security.timingSafeHelper`) instead of `===`/`!==` when comparing secrets, HMACs, signatures, or digests.";

function splitIdentifierWords(raw: string): readonly string[] {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return spaced
    .split(/[^a-zA-Z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
}

function isStrongSecretName(name: string): boolean {
  const words = splitIdentifierWords(name);
  const lastWord = words[words.length - 1];
  if (
    lastWord !== undefined &&
    (lastWord === "name" ||
      lastWord === "names" ||
      lastWord === "id" ||
      lastWord === "ids" ||
      lastWord === "type" ||
      lastWord === "kind" ||
      lastWord === "mode" ||
      lastWord === "label" ||
      lastWord === "version" ||
      lastWord === "status" ||
      lastWord === "header" ||
      lastWord === "headers" ||
      lastWord === "path" ||
      lastWord === "url" ||
      lastWord === "count" ||
      lastWord === "length" ||
      lastWord === "size" ||
      lastWord === "index" ||
      lastWord === "flag" ||
      lastWord === "enabled")
  ) {
    return false;
  }
  const hasCryptoAnchor = words.some(
    (w) =>
      w === "hmac" ||
      w === "secret" ||
      w === "secrets" ||
      w === "webhook" ||
      w === "crypto" ||
      w === "hash",
  );
  if (!hasCryptoAnchor) {
    if (
      words.some((w) => w === "signature" || w === "signatures") &&
      words.some((w) => NON_CRYPTO_SIGNATURE_WORDS.has(w))
    ) {
      return false;
    }
    if (
      words.some((w) => w === "digest" || w === "digests") &&
      words.some((w) => NON_CRYPTO_DIGEST_WORDS.has(w))
    ) {
      return false;
    }
  }

  for (const word of words) {
    if (STRONG_SECRET_SINGLE_WORDS.has(word)) {
      return true;
    }
  }
  for (let i = 0; i + 1 < words.length; i += 1) {
    const first = words[i];
    const second = words[i + 1];
    if (
      first !== undefined &&
      second !== undefined &&
      STRONG_SECRET_PAIR_FIRST.has(first) &&
      STRONG_SECRET_PAIR_SECOND.has(second)
    ) {
      return true;
    }
  }
  // Handle compound names like `apiKeyHash` -> ["api", "key", "hash"]
  if (words.length >= 2) {
    const last = words[words.length - 1];
    const prev = words[words.length - 2];
    if (
      last === "hash" &&
      prev !== undefined &&
      (prev === "key" || prev === "token" || prev === "secret" || prev === "password")
    ) {
      return true;
    }
  }
  return false;
}

function isContextSecretName(name: string): boolean {
  return CONTEXT_SECRET_COMPOUND_PATTERN.test(name);
}

function isLengthExpression(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "MemberExpression" && node["computed"] !== true) {
    const prop = getPropertyName(node["property"]);
    if (prop === "length" || prop === "byteLength") {
      return true;
    }
  }
  if (node.type === "CallExpression") {
    const callee = getCalleeName(node);
    if (callee === "Buffer.byteLength") {
      return true;
    }
  }
  return false;
}

function isExemptComparisonOperand(rawNode: unknown): boolean {
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return false;
  }
  if (node.type === "Literal") {
    if (node["value"] === null) {
      return true;
    }
    if (typeof node["value"] === "boolean") {
      return true;
    }
    if (node["value"] === "") {
      return true;
    }
  }
  const strVal = getStringLiteralValue(node);
  if (strVal === "") {
    return true;
  }
  if (getBooleanLiteralValue(node) !== undefined) {
    return true;
  }
  if (
    node.type === "Identifier" &&
    (node["name"] === "undefined" || node["name"] === "NaN")
  ) {
    return true;
  }
  if (
    node.type === "UnaryExpression" &&
    (node["operator"] === "typeof" || node["operator"] === "void")
  ) {
    return true;
  }
  if (isLengthExpression(node)) {
    return true;
  }
  return false;
}

function isDirectDigestCall(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  const unwrapped =
    node.type === "AwaitExpression" ? unwrapExpression(node["argument"]) : node;
  if (unwrapped === undefined) {
    return false;
  }
  if (unwrapped.type === "CallExpression") {
    const callee = unwrapExpression(unwrapped["callee"]);
    if (callee !== undefined && callee.type === "MemberExpression") {
      const prop = getPropertyName(callee["property"]);
      if (prop === "digest") {
        return true;
      }
      if (prop === "from") {
        const obj = unwrapExpression(callee["object"]);
        if (obj !== undefined && obj.type === "Identifier" && obj["name"] === "Buffer") {
          const args = unwrapped["arguments"];
          if (Array.isArray(args) && args.length >= 1) {
            return isDirectDigestCall(unwrapExpression(args[0]));
          }
        }
      }
    }
  }
  if (unwrapped.type === "NewExpression") {
    const calleeName = getCalleeName(unwrapped);
    if (calleeName === "Uint8Array") {
      const args = unwrapped["arguments"];
      if (Array.isArray(args) && args.length >= 1) {
        return isDirectDigestCall(unwrapExpression(args[0]));
      }
    }
  }
  return false;
}

function extractOperandSecretKind(
  rawNode: unknown,
  allowContextSecrets: boolean,
): { readonly kind: "strong" | "context"; readonly label: string } | undefined {
  let node = unwrapExpression(rawNode);
  if (node === undefined) {
    return undefined;
  }

  // Unwrap safe string/buffer normalization wrappers like `.trim()`, `.toLowerCase()`, `Buffer.from(x)`.
  for (let depth = 0; depth < 3 && node !== undefined; depth += 1) {
    if (isDirectDigestCall(node)) {
      return { kind: "strong", label: ".digest()" };
    }
    if (node.type === "CallExpression") {
      const callee = unwrapExpression(node["callee"]);
      if (callee !== undefined && callee.type === "MemberExpression") {
        const prop = getPropertyName(callee["property"]);
        if (prop !== undefined && NORMALIZER_METHODS.has(prop)) {
          node = unwrapExpression(callee["object"]);
          continue;
        }
        const obj = unwrapExpression(callee["object"]);
        if (
          prop === "from" &&
          obj !== undefined &&
          obj.type === "Identifier" &&
          obj["name"] === "Buffer"
        ) {
          const args = node["arguments"];
          if (Array.isArray(args) && args.length >= 1) {
            node = unwrapExpression(args[0]);
            continue;
          }
        }
      } else if (
        callee !== undefined &&
        callee.type === "Identifier" &&
        callee["name"] === "String"
      ) {
        const args = node["arguments"];
        if (Array.isArray(args) && args.length >= 1) {
          node = unwrapExpression(args[0]);
          continue;
        }
      }
    }
    break;
  }

  if (node === undefined) {
    return undefined;
  }

  if (isLengthExpression(node)) {
    return undefined;
  }

  let candidateName: string | undefined;
  if (node.type === "Identifier" && typeof node["name"] === "string") {
    candidateName = node["name"];
  } else if (node.type === "MemberExpression") {
    const propName =
      node["computed"] === true
        ? getStringLiteralValue(node["property"])
        : getPropertyName(node["property"]);
    if (propName !== undefined) {
      candidateName = propName;
    }
  }

  if (candidateName === undefined) {
    return undefined;
  }
  if (isStrongSecretName(candidateName)) {
    return { kind: "strong", label: candidateName };
  }
  if (allowContextSecrets && isContextSecretName(candidateName)) {
    return { kind: "context", label: candidateName };
  }
  return undefined;
}

function hasFileCryptoOrWebhookContext(parsed: ParsedFile, relPath: string): boolean {
  if (hasRuntimeImport(parsed, CRYPTO_PACKAGES)) {
    return true;
  }
  if (CRYPTO_FILE_PATH_PATTERN.test(relPath)) {
    return true;
  }

  let found = false;
  walkAst(parsed.program, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain !== undefined && chain.length > 0) {
          const last = chain[chain.length - 1];
          if (last !== undefined && CRYPTO_CALL_NAMES.has(last)) {
            found = true;
            return false;
          }
          if (
            chain.length >= 2 &&
            chain[chain.length - 2] === "subtle" &&
            last !== undefined &&
            SUBTLE_CRYPTO_METHODS.has(last)
          ) {
            found = true;
            return false;
          }
        }
      }
    },
  });
  return found;
}

interface CryptoImportBindings {
  readonly directTimingSafeNames: ReadonlySet<string>;
  readonly namespaceNames: ReadonlySet<string>;
}

function getCryptoImportBindings(parsed: ParsedFile): CryptoImportBindings {
  const directTimingSafeNames = new Set<string>();
  const namespaceNames = new Set<string>();

  for (const binding of parsed.imports) {
    if (binding.isTypeOnly) {
      continue;
    }
    if (binding.source !== "node:crypto" && binding.source !== "crypto") {
      continue;
    }
    if (binding.importedName === "timingSafeEqual") {
      directTimingSafeNames.add(binding.localName);
    } else if (binding.importedName === "default" || binding.importedName === "*") {
      namespaceNames.add(binding.localName);
    }
  }

  return { directTimingSafeNames, namespaceNames };
}

function isTimingSafeEqualCall(
  node: AstNode,
  bindings: CryptoImportBindings,
): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined) {
    return false;
  }
  if (chain.length === 1) {
    const name = chain[0];
    return name !== undefined && bindings.directTimingSafeNames.has(name);
  }
  if (chain.length === 2) {
    const root = chain[0];
    const prop = chain[1];
    return (
      root !== undefined &&
      prop === "timingSafeEqual" &&
      bindings.namespaceNames.has(root)
    );
  }
  return false;
}

function getEnclosingFunctionName(ancestors: readonly AstNode[]): readonly string[] {
  const names: string[] = [];
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const node = ancestors[i];
    if (node === undefined) {
      continue;
    }
    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") {
      const id = node["id"];
      if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
        names.push(id["name"]);
      }
    }
    if (isFunctionNode(node)) {
      const parent = ancestors[i - 1];
      if (parent !== undefined && parent.type === "VariableDeclarator") {
        const id = parent["id"];
        if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
          names.push(id["name"]);
        }
      } else if (
        parent !== undefined &&
        (parent.type === "MethodDefinition" || parent.type === "Property")
      ) {
        const keyName = getPropertyName(parent["key"]);
        if (keyName !== undefined) {
          names.push(keyName);
        }
      }
    }
  }
  return names;
}

function findEnclosingScopeRoot(
  ancestors: readonly AstNode[],
  program: AstNode,
): AstNode {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const node = ancestors[i];
    if (node !== undefined && isFunctionNode(node)) {
      return node;
    }
  }
  return program;
}

function collectDigestVariables(scopeRoot: AstNode): ReadonlySet<string> {
  const digestVars = new Set<string>();
  const pendingBuffers: Array<{ readonly varName: string; readonly argName: string }> = [];

  walkAst(scopeRoot, {
    enter(node) {
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
        return;
      }
      const init = unwrapExpression(node["init"]);
      if (init === undefined) {
        return;
      }
      if (isDirectDigestCall(init)) {
        digestVars.add(id["name"]);
        return;
      }
      if (init.type === "CallExpression" && getCalleeName(init) === "Buffer.from") {
        const args = init["arguments"];
        if (Array.isArray(args) && args.length >= 1) {
          const arg0 = unwrapExpression(args[0]);
          if (arg0 !== undefined && arg0.type === "Identifier" && typeof arg0["name"] === "string") {
            pendingBuffers.push({ varName: id["name"], argName: arg0["name"] });
          }
        }
      }
    },
  });

  for (const item of pendingBuffers) {
    if (digestVars.has(item.argName)) {
      digestVars.add(item.varName);
    }
  }

  return digestVars;
}

function isDigestOperand(rawNode: unknown, digestVars: ReadonlySet<string>): boolean {
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return false;
  }
  if (isDirectDigestCall(node)) {
    return true;
  }
  if (node.type === "Identifier" && typeof node["name"] === "string") {
    return digestVars.has(node["name"]);
  }
  if (node.type === "CallExpression" && getCalleeName(node) === "Buffer.from") {
    const args = node["arguments"];
    if (Array.isArray(args) && args.length >= 1) {
      return isDigestOperand(args[0], digestVars);
    }
  }
  if (node.type === "NewExpression" && getCalleeName(node) === "Uint8Array") {
    const args = node["arguments"];
    if (Array.isArray(args) && args.length >= 1) {
      return isDigestOperand(args[0], digestVars);
    }
  }
  return false;
}

function collectLengthVariables(scopeRoot: AstNode): ReadonlySet<string> {
  const lengthVars = new Set<string>();
  walkAst(scopeRoot, {
    enter(node) {
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
        return;
      }
      const init = unwrapExpression(node["init"]);
      if (isLengthExpression(init)) {
        lengthVars.add(id["name"]);
      }
    },
  });
  return lengthVars;
}

function expressionContainsLengthComparison(
  expr: unknown,
  lengthVars: ReadonlySet<string>,
): boolean {
  let found = false;
  walkAst(expr, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node.type === "BinaryExpression") {
        const op = node["operator"];
        if (typeof op === "string" && COMPARISON_OPERATORS.has(op)) {
          const left = unwrapExpression(node["left"]);
          const right = unwrapExpression(node["right"]);
          const leftIsLen =
            isLengthExpression(left) ||
            (left !== undefined &&
              left.type === "Identifier" &&
              typeof left["name"] === "string" &&
              lengthVars.has(left["name"]));
          const rightIsLen =
            isLengthExpression(right) ||
            (right !== undefined &&
              right.type === "Identifier" &&
              typeof right["name"] === "string" &&
              lengthVars.has(right["name"]));
          if (leftIsLen || rightIsLen) {
            found = true;
            return false;
          }
        }
      }
    },
  });
  return found;
}

function hasLengthGuardBeforeCall(
  callNode: AstNode,
  ancestors: readonly AstNode[],
  scopeRoot: AstNode,
): boolean {
  const lengthVars = collectLengthVariables(scopeRoot);
  const callStart = typeof callNode.start === "number" ? callNode.start : Number.MAX_SAFE_INTEGER;

  // 1. Check enclosing guards (IfStatement test, ConditionalExpression test, LogicalExpression left).
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i];
    if (ancestor === undefined) {
      continue;
    }
    if (ancestor === scopeRoot) {
      break;
    }
    if (ancestor.type === "IfStatement" || ancestor.type === "ConditionalExpression") {
      if (expressionContainsLengthComparison(ancestor["test"], lengthVars)) {
        return true;
      }
    } else if (ancestor.type === "LogicalExpression") {
      const right = ancestor["right"];
      const child = ancestors[i + 1] ?? callNode;
      if (right === child && expressionContainsLengthComparison(ancestor["left"], lengthVars)) {
        return true;
      }
    }
  }

  // 2. Check earlier statements in enclosing blocks (up to scopeRoot) before callStart.
  let foundEarlierGuard = false;
  walkAst(scopeRoot, {
    enter(node) {
      if (foundEarlierGuard) {
        return false;
      }
      if (node !== scopeRoot && isFunctionNode(node)) {
        return false;
      }
      const nodeEnd = typeof node.end === "number" ? node.end : Number.MAX_SAFE_INTEGER;
      if (node.type === "IfStatement") {
        const test = node["test"];
        const testEnd =
          isAstNode(test) && typeof test.end === "number" ? test.end : nodeEnd;
        if (testEnd <= callStart && expressionContainsLengthComparison(test, lengthVars)) {
          foundEarlierGuard = true;
          return false;
        }
      }
      if (node.type === "ConditionalExpression") {
        const test = node["test"];
        const testEnd =
          isAstNode(test) && typeof test.end === "number" ? test.end : nodeEnd;
        if (testEnd <= callStart && expressionContainsLengthComparison(test, lengthVars)) {
          foundEarlierGuard = true;
          return false;
        }
      }
      // Also allow guard assertions like `assert.strictEqual(a.byteLength, b.byteLength)` before the call.
      if (node.type === "CallExpression" && nodeEnd <= callStart) {
        const callee = getCalleeName(node);
        if (callee !== undefined && /(?:^|\.)(?:assert|invariant|expect)/i.test(callee)) {
          const args = node["arguments"];
          if (
            Array.isArray(args) &&
            args.some((arg) => {
              const unwrapped = unwrapExpression(arg);
              return (
                isLengthExpression(unwrapped) ||
                (unwrapped !== undefined &&
                  unwrapped.type === "Identifier" &&
                  typeof unwrapped["name"] === "string" &&
                  lengthVars.has(unwrapped["name"]))
              );
            })
          ) {
            foundEarlierGuard = true;
            return false;
          }
        }
      }
    },
  });

  return foundEarlierGuard;
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  timingSafeHelper: string | undefined,
): readonly Violation[] {
  const violations: Violation[] = [];
  const fileHasCryptoContext = hasFileCryptoOrWebhookContext(parsed, relPath);
  const cryptoBindings = getCryptoImportBindings(parsed);
  const hasCryptoImport =
    cryptoBindings.directTimingSafeNames.size > 0 || cryptoBindings.namespaceNames.size > 0;
  if (!isAstNode(parsed.program)) {
    return violations;
  }
  const programNode: AstNode = parsed.program;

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

  walkAst(parsed.program, {
    enter(node, ancestors) {
      // Check A: Non-constant-time equality on secret/MAC identifiers.
      if (node.type === "BinaryExpression") {
        const op = node["operator"];
        if (typeof op === "string" && EQUALITY_OPERATORS.has(op)) {
          if (
            isExemptComparisonOperand(node["left"]) ||
            isExemptComparisonOperand(node["right"])
          ) {
            return;
          }
          const leftSecret = extractOperandSecretKind(node["left"], fileHasCryptoContext);
          const rightSecret = extractOperandSecretKind(node["right"], fileHasCryptoContext);
          const matched = leftSecret ?? rightSecret;
          if (matched === undefined) {
            return;
          }
          // Gate on crypto/webhook context in file OR strong secret/MAC identifier.
          if (!fileHasCryptoContext && matched.kind !== "strong") {
            return;
          }
          const fix =
            timingSafeHelper !== undefined
              ? `Replace \`${op}\` on \`${matched.label}\` with \`${timingSafeHelper}(...)\`.`
              : `Replace \`${op}\` on \`${matched.label}\` with a length-checked \`crypto.timingSafeEqual(bufA, bufB)\` comparison.`;
          report(
            node,
            `Non-constant-time \`${op}\` comparison on secret/MAC value \`${matched.label}\` is vulnerable to timing side-channel attacks.`,
            fix,
          );
        }
        return;
      }

      // Check B: Direct `timingSafeEqual(a, b)` calls (import-gated on node:crypto / crypto).
      if (hasCryptoImport && isTimingSafeEqualCall(node, cryptoBindings)) {
        if (timingSafeHelper !== undefined) {
          const enclosingNames = getEnclosingFunctionName(ancestors);
          if (!enclosingNames.includes(timingSafeHelper)) {
            report(
              node,
              `Direct \`timingSafeEqual(...)\` call outside configured helper \`${timingSafeHelper}\`.`,
              `Use the centralized \`${timingSafeHelper}(...)\` helper instead of calling \`timingSafeEqual\` directly.`,
            );
            return;
          }
        }

        const scopeRoot = findEnclosingScopeRoot(ancestors, programNode);
        const args = node["arguments"];
        if (Array.isArray(args) && args.length >= 2) {
          const digestVars = collectDigestVariables(scopeRoot);
          if (
            isDigestOperand(args[0], digestVars) &&
            isDigestOperand(args[1], digestVars)
          ) {
            return;
          }
        }

        if (!hasLengthGuardBeforeCall(node, ancestors, scopeRoot)) {
          report(
            node,
            "`timingSafeEqual(a, b)` called without a preceding `.byteLength`/`.length` check (throws `RangeError` on mismatched buffer lengths).",
            "Guard `timingSafeEqual(a, b)` with an explicit length check (e.g. `if (a.byteLength !== b.byteLength) return false;`) or compare two fixed-size `.digest()` outputs.",
          );
        }
      }
    },
  });

  return violations;
}

export const secTimingSafeCompareRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require constant-time comparisons for secrets and MACs",
  description:
    "Flags `===`/`!==`/`==`/`!=` comparisons on secret, HMAC, signature, or digest values in crypto/webhook contexts, and flags direct `timingSafeEqual(...)` calls lacking a `.byteLength`/`.length` pre-check (or outside `security.timingSafeHelper` when configured).",
  remediation: SEC_001_REMEDIATION,
  configKeys: [
    "security.timingSafeHelper",
    "tiers.static",
    "rules.SEC-001",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      'import { createHmac, timingSafeEqual } from "node:crypto";',
      "export function verifyWebhook(payload: string, signature: string, secret: string): boolean {",
      '  const expectedSignature = createHmac("sha256", secret).update(payload).digest("hex");',
      "  return signature === expectedSignature;",
      "}",
      "export function unsafeEqual(a: Buffer, b: Buffer): boolean {",
      "  return timingSafeEqual(a, b);",
      "}",
    ].join("\n"),
    good: [
      'import { createHmac, timingSafeEqual } from "node:crypto";',
      "export function verifyWebhook(payload: string, signature: string, secret: string): boolean {",
      '  const expected = Buffer.from(createHmac("sha256", secret).update(payload).digest("hex"));',
      "  const provided = Buffer.from(signature);",
      "  if (expected.byteLength !== provided.byteLength) return false;",
      "  return timingSafeEqual(expected, provided);",
      "}",
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isNonTestCodeFile });
    const astCache = getAstCache(context);
    const rawHelper = context.config.security?.timingSafeHelper?.trim();
    const timingSafeHelper =
      rawHelper !== undefined && rawHelper.length > 0 ? rawHelper : undefined;
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(path.resolve(context.cwd, relPath), relPath);
      if (parsed === null) {
        continue;
      }
      violations.push(...scanFile(parsed, relPath, context.severity, timingSafeHelper));
    }

    return violations;
  },
};
