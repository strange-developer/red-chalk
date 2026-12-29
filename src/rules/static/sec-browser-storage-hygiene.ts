import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getPropertyName,
  getStringLiteralValue,
  isAstNode,
  lineNumberFromOffset,
  unwrapExpression,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import { compileSafeRegex } from "../../core/config-loader.ts";
import { isNonTestCodeFile, resolveTargetFiles } from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const RULE_CODE = "SEC-003";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const STORAGE_OBJECTS = new Set([
  "localStorage",
  "sessionStorage",
  "window.localStorage",
  "window.sessionStorage",
  "globalThis.localStorage",
  "globalThis.sessionStorage",
  "self.localStorage",
  "self.sessionStorage",
]);

const DOCUMENT_COOKIE_CHAINS = new Set([
  "document.cookie",
  "window.document.cookie",
  "globalThis.document.cookie",
]);

const SECRET_SINGLE_WORDS = new Set([
  "token",
  "tokens",
  "secret",
  "secrets",
  "password",
  "passwords",
  "passwd",
  "pwd",
  "passphrase",
  "session",
  "sessions",
  "sessionid",
  "bearer",
  "jwt",
  "auth",
  "oauth",
  "credential",
  "credentials",
  "creds",
  "apikey",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
]);

const SECRET_WORD_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["api", "key"],
  ["private", "key"],
  ["secret", "key"],
  ["signing", "key"],
  ["access", "key"],
  ["auth", "key"],
  ["session", "key"],
  ["client", "secret"],
];

const BEARER_LITERAL_PATTERN = /^\s*bearer\s+\S+/i;

export const SEC_003_REMEDIATION =
  "Store authentication tokens and session credentials in server-issued `HttpOnly`, `Secure`, `SameSite` cookies rather than `localStorage`/`sessionStorage`, and avoid direct client-side `document.cookie` writes.";

function splitWords(raw: string): readonly string[] {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return spaced
    .split(/[^a-zA-Z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
}

function matchesSecretName(raw: string): boolean {
  const words = splitWords(raw);
  for (const word of words) {
    if (SECRET_SINGLE_WORDS.has(word)) {
      return true;
    }
  }
  for (let i = 0; i + 1 < words.length; i += 1) {
    const first = words[i];
    const second = words[i + 1];
    for (const [p1, p2] of SECRET_WORD_PAIRS) {
      if (first === p1 && second === p2) {
        return true;
      }
    }
  }
  return false;
}

function collectLocalStrings(parsed: ParsedFile): ReadonlyMap<string, string | null> {
  const strings = new Map<string, string | null>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "VariableDeclarator") {
        return;
      }
      const id = node["id"];
      if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
        return;
      }
      const name = id["name"];
      if (strings.has(name)) {
        strings.set(name, null);
        return;
      }
      const strVal = getStringLiteralValue(node["init"]);
      strings.set(name, strVal ?? null);
    },
  });
  return strings;
}

interface KeyAnalysis {
  readonly literalValue?: string;
  readonly identifierName?: string;
  readonly displayLabel: string;
}

function analyzeKeyExpr(
  rawNode: unknown,
  localStrings: ReadonlyMap<string, string | null>,
): KeyAnalysis | undefined {
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return undefined;
  }

  const directStr = getStringLiteralValue(node);
  if (directStr !== undefined) {
    return { literalValue: directStr, displayLabel: JSON.stringify(directStr) };
  }

  if (node.type === "TemplateLiteral") {
    const quasis = node["quasis"];
    const parts: string[] = [];
    if (Array.isArray(quasis)) {
      for (const q of quasis) {
        if (isAstNode(q) && typeof q["value"] === "object" && q["value"] !== null) {
          const rec = q["value"] as Record<string, unknown>;
          const cooked =
            typeof rec["cooked"] === "string"
              ? rec["cooked"]
              : typeof rec["raw"] === "string"
                ? rec["raw"]
                : "";
          parts.push(cooked);
        }
      }
    }
    const combined = parts.join(" ");
    if (combined.trim().length > 0) {
      return { literalValue: combined, displayLabel: `\`${parts.join("${...}")}\`` };
    }
  }

  if (node.type === "Identifier" && typeof node["name"] === "string") {
    const name = node["name"];
    const resolved = localStrings.get(name);
    if (resolved !== undefined && resolved !== null) {
      return {
        literalValue: resolved,
        identifierName: name,
        displayLabel: JSON.stringify(resolved),
      };
    }
    return { identifierName: name, displayLabel: `\`${name}\`` };
  }

  const chain = getMemberChain(node);
  if (chain !== undefined && chain.length > 0) {
    const last = chain[chain.length - 1];
    if (last !== undefined) {
      return { identifierName: last, displayLabel: `\`${chain.join(".")}\`` };
    }
  }

  return undefined;
}

function findSecretInValueExpr(rawNode: unknown, depth = 0): string | undefined {
  if (depth > 4) {
    return undefined;
  }
  const node = unwrapExpression(rawNode);
  if (node === undefined) {
    return undefined;
  }

  const strVal = getStringLiteralValue(node);
  if (strVal !== undefined) {
    if (BEARER_LITERAL_PATTERN.test(strVal)) {
      return "Bearer credential";
    }
    return undefined;
  }

  if (node.type === "Identifier" && typeof node["name"] === "string") {
    return matchesSecretName(node["name"]) ? node["name"] : undefined;
  }

  if (node.type === "MemberExpression") {
    const propName =
      node["computed"] === true
        ? getStringLiteralValue(node["property"])
        : getPropertyName(node["property"]);
    if (propName !== undefined && matchesSecretName(propName)) {
      return propName;
    }
    return undefined;
  }

  if (node.type === "TemplateLiteral") {
    const quasis = node["quasis"];
    if (Array.isArray(quasis) && quasis.length > 0 && isAstNode(quasis[0])) {
      const val = quasis[0]["value"];
      if (typeof val === "object" && val !== null) {
        const rec = val as Record<string, unknown>;
        const head =
          typeof rec["cooked"] === "string"
            ? rec["cooked"]
            : typeof rec["raw"] === "string"
              ? rec["raw"]
              : "";
        if (/^\s*bearer\s+/i.test(head)) {
          return "Bearer credential";
        }
      }
    }
    const expressions = node["expressions"];
    if (Array.isArray(expressions)) {
      for (const expr of expressions) {
        const found = findSecretInValueExpr(expr, depth + 1);
        if (found !== undefined) {
          return found;
        }
      }
    }
    return undefined;
  }

  if (node.type === "CallExpression") {
    const chain = getMemberChain(node["callee"]);
    if (chain !== undefined) {
      const joined = chain.join(".");
      const args = node["arguments"];
      if (
        (joined === "JSON.stringify" || joined === "String") &&
        Array.isArray(args) &&
        args.length >= 1
      ) {
        return findSecretInValueExpr(args[0], depth + 1);
      }
      const last = chain[chain.length - 1];
      if (
        (last === "trim" || last === "toString") &&
        isAstNode(node["callee"]) &&
        node["callee"].type === "MemberExpression"
      ) {
        return findSecretInValueExpr(node["callee"]["object"], depth + 1);
      }
    }
    return undefined;
  }

  if (node.type === "ObjectExpression") {
    const props = node["properties"];
    if (Array.isArray(props)) {
      for (const prop of props) {
        if (!isAstNode(prop) || prop.type !== "Property") {
          continue;
        }
        const propName =
          prop["computed"] === true
            ? getStringLiteralValue(prop["key"])
            : getPropertyName(prop["key"]);
        if (propName !== undefined && matchesSecretName(propName)) {
          return propName;
        }
        const fromVal = findSecretInValueExpr(prop["value"], depth + 1);
        if (fromVal !== undefined) {
          return fromVal;
        }
      }
    }
  }

  return undefined;
}

function getStorageRootName(node: unknown): string | undefined {
  const chain = getMemberChain(node);
  if (chain === undefined) {
    return undefined;
  }
  const joined = chain.join(".");
  if (STORAGE_OBJECTS.has(joined)) {
    return chain[chain.length - 1];
  }
  return undefined;
}

function checkStorageWrite(
  node: AstNode,
  storageName: string,
  keyInfo: KeyAnalysis | undefined,
  valueNode: unknown,
  forbiddenPattern: RegExp | undefined,
  report: (targetNode: AstNode, message: string, fix: string) => void,
): void {
  if (keyInfo !== undefined) {
    if (
      forbiddenPattern !== undefined &&
      ((keyInfo.literalValue !== undefined && forbiddenPattern.test(keyInfo.literalValue)) ||
        (keyInfo.identifierName !== undefined && forbiddenPattern.test(keyInfo.identifierName)))
    ) {
      report(
        node,
        `Storing key ${keyInfo.displayLabel} in \`${storageName}\` violates \`security.forbiddenStorageKeyPattern\`.`,
        `Remove sensitive key ${keyInfo.displayLabel} from \`${storageName}\` and store credentials in server-managed \`HttpOnly\` cookies instead.`,
      );
      return;
    }

    if (
      (keyInfo.literalValue !== undefined && matchesSecretName(keyInfo.literalValue)) ||
      (keyInfo.identifierName !== undefined && matchesSecretName(keyInfo.identifierName))
    ) {
      report(
        node,
        `Storing secret/auth key ${keyInfo.displayLabel} in \`${storageName}\` exposes credentials to XSS.`,
        `Do not store secrets or tokens in \`${storageName}\`; use server-issued \`HttpOnly\`, \`Secure\`, \`SameSite\` cookies instead.`,
      );
      return;
    }
  }

  const secretValue = findSecretInValueExpr(valueNode);
  if (secretValue !== undefined) {
    report(
      node,
      `Storing secret/auth value \`${secretValue}\` in \`${storageName}\` exposes credentials to XSS.`,
      `Do not persist \`${secretValue}\` in \`${storageName}\`; keep auth state in server-issued \`HttpOnly\` cookies.`,
    );
  }
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  forbiddenPattern: RegExp | undefined,
): readonly Violation[] {
  const violations: Violation[] = [];
  const localStrings = collectLocalStrings(parsed);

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
    enter(node) {
      // Check A1: localStorage.setItem(key, val) / sessionStorage.setItem(key, val)
      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node["callee"]);
        if (callee === undefined || callee.type !== "MemberExpression") {
          return;
        }
        const propName =
          callee["computed"] === true
            ? getStringLiteralValue(callee["property"])
            : getPropertyName(callee["property"]);
        if (propName !== "setItem") {
          return;
        }
        const storageName = getStorageRootName(callee["object"]);
        if (storageName === undefined) {
          return;
        }
        const args = node["arguments"];
        if (!Array.isArray(args) || args.length < 2) {
          return;
        }
        const keyInfo = analyzeKeyExpr(args[0], localStrings);
        checkStorageWrite(node, storageName, keyInfo, args[1], forbiddenPattern, report);
        return;
      }

      // Check A2 & B: AssignmentExpression
      if (node.type === "AssignmentExpression") {
        const left = unwrapExpression(node["left"]);
        if (left === undefined || left.type !== "MemberExpression") {
          return;
        }

        // Check B: document.cookie = ... / window.document.cookie = ...
        const fullChain = getMemberChain(left);
        if (fullChain !== undefined && DOCUMENT_COOKIE_CHAINS.has(fullChain.join("."))) {
          report(
            node,
            `Direct client-side write to \`${fullChain.join(".")}\` bypasses \`HttpOnly\` protection and risks insecure cookie flags.`,
            "Set cookies from the server via `Set-Cookie` headers with `HttpOnly`, `Secure`, and `SameSite` flags instead of mutating `document.cookie`.",
          );
          return;
        }

        // Check A2: localStorage[key] = val / localStorage.key = val / sessionStorage[key] = val
        const storageName = getStorageRootName(left["object"]);
        if (storageName === undefined) {
          return;
        }
        let keyInfo: KeyAnalysis | undefined;
        if (left["computed"] === true) {
          keyInfo = analyzeKeyExpr(left["property"], localStrings);
        } else {
          const propName = getPropertyName(left["property"]);
          if (propName !== undefined) {
            keyInfo = { literalValue: propName, displayLabel: JSON.stringify(propName) };
          }
        }
        checkStorageWrite(node, storageName, keyInfo, node["right"], forbiddenPattern, report);
      }
    },
  });

  return violations;
}

export const secBrowserStorageHygieneRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Disallow secrets in browser storage and direct document.cookie writes",
  description:
    "Flags `localStorage` and `sessionStorage` writes storing auth/secret keys or values (plus keys matching `security.forbiddenStorageKeyPattern`), and flags direct `document.cookie = ...` writes in client code.",
  remediation: SEC_003_REMEDIATION,
  configKeys: [
    "security.forbiddenStorageKeyPattern",
    "tiers.static",
    "rules.SEC-003",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      'localStorage.setItem("access_token", token);',
      'sessionStorage["refreshToken"] = refresh;',
      'document.cookie = `session=${sid}; path=/`;',
    ].join("\n"),
    good: [
      'localStorage.setItem("theme", "dark");',
      'localStorage.setItem("sidebar-collapsed", "true");',
      "const existingCookies = document.cookie;",
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isNonTestCodeFile });
    const astCache = getAstCache(context);
    const rawPattern = context.config.security?.forbiddenStorageKeyPattern;
    const forbiddenPattern =
      rawPattern !== undefined && rawPattern.length > 0
        ? compileSafeRegex(rawPattern, "security.forbiddenStorageKeyPattern", "i")
        : undefined;
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(path.resolve(context.cwd, relPath), relPath);
      if (parsed === null) {
        continue;
      }
      violations.push(...scanFile(parsed, relPath, context.severity, forbiddenPattern));
    }

    return violations;
  },
};
