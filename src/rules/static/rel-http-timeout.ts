import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
  getCalleeName,
  getImportedLocalNames,
  getMemberChain,
  getNumericLiteralValue,
  getObjectProperty,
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

const RULE_CODE = "REL-001";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const FETCH_CALLEES = new Set([
  "fetch",
  "globalThis.fetch",
  "window.fetch",
  "self.fetch",
]);

const HTTP_METHODS_WITH_BODY = new Set(["post", "put", "patch"]);
const HTTP_METHODS_NO_BODY = new Set(["get", "delete", "head", "options"]);
const KY_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "extend",
  "create",
]);

export const REL_001_REMEDIATION =
  "Pass an explicit timeout/abort signal (e.g. `signal: AbortSignal.timeout(5000)` for `fetch`/`undici`, or a finite positive `timeout` for `axios`/`got`). Do not set `timeout: false` or `timeout: 0`.";

function isUndefinedLike(node: AstNode | undefined): boolean {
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
  return false;
}

function isDisabledTimeoutValue(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  const boolVal = getBooleanLiteralValue(node);
  if (boolVal === false) {
    return true;
  }
  const numVal = getNumericLiteralValue(node);
  if (numVal !== undefined && (numVal <= 0 || !Number.isFinite(numVal))) {
    return true;
  }
  return isUndefinedLike(node);
}

function isKyDisabledTimeoutValue(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  const boolVal = getBooleanLiteralValue(node);
  if (boolVal === false) {
    return true;
  }
  const numVal = getNumericLiteralValue(node);
  return numVal === 0;
}

function isServiceWorkerFile(parsed: ParsedFile): boolean {
  let found = false;
  walkAst(parsed.program, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node.type !== "CallExpression") {
        return;
      }
      const chain = getMemberChain(node["callee"]);
      if (chain === undefined) {
        return;
      }
      const isAddEventListener =
        (chain.length === 1 && chain[0] === "addEventListener") ||
        (chain.length === 2 &&
          (chain[0] === "self" || chain[0] === "globalThis") &&
          chain[1] === "addEventListener");
      if (!isAddEventListener) {
        return;
      }
      const args = node["arguments"];
      if (!Array.isArray(args) || args.length === 0) {
        return;
      }
      const first = unwrapExpression(args[0]);
      if (first !== undefined && first.type === "Literal" && first["value"] === "fetch") {
        found = true;
        return false;
      }
    },
  });
  return found;
}

function collectRequestVariables(parsed: ParsedFile): ReadonlySet<string> {
  const names = new Set<string>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          init.type === "NewExpression"
        ) {
          const callee = getCalleeName(init);
          if (callee === "Request" || callee === "globalThis.Request") {
            names.add(id["name"]);
          }
        }
      }
    },
  });
  return names;
}

function isRequestPassthrough(
  argNode: AstNode | undefined,
  requestVars: ReadonlySet<string>,
): boolean {
  if (argNode === undefined) {
    return false;
  }
  if (argNode.type === "NewExpression") {
    const callee = getCalleeName(argNode);
    return callee === "Request" || callee === "globalThis.Request";
  }
  if (argNode.type === "MemberExpression") {
    const chain = getMemberChain(argNode);
    if (chain !== undefined && chain[chain.length - 1] === "request") {
      return true;
    }
  }
  if (argNode.type === "Identifier" && typeof argNode["name"] === "string") {
    const name = argNode["name"];
    if (requestVars.has(name)) {
      return true;
    }
    if (/^(?:req|request)$/i.test(name) || /Request$/.test(name)) {
      return true;
    }
  }
  return false;
}

function checkGotTimeoutObject(timeoutValue: AstNode | undefined): boolean {
  if (timeoutValue === undefined) {
    return false;
  }
  if (isDisabledTimeoutValue(timeoutValue)) {
    return true;
  }
  if (timeoutValue.type === "ObjectExpression") {
    if (hasSpreadElement(timeoutValue)) {
      return false;
    }
    const props = timeoutValue["properties"];
    if (!Array.isArray(props) || props.length === 0) {
      return true;
    }
    for (const prop of props) {
      if (!isAstNode(prop) || prop.type !== "Property") {
        continue;
      }
      if (isDisabledTimeoutValue(unwrapExpression(prop["value"]))) {
        return true;
      }
    }
  }
  return false;
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  if (isServiceWorkerFile(parsed)) {
    return [];
  }

  const violations: Violation[] = [];
  const requestVars = collectRequestVariables(parsed);

  const hasAxios = hasRuntimeImport(parsed, ["axios"]);
  const axiosNames = hasAxios ? getImportedLocalNames(parsed, ["axios"]) : new Set<string>();

  const hasUndici = hasRuntimeImport(parsed, ["undici"]);
  const undiciNamespaceNames = hasUndici
    ? getImportedLocalNames(parsed, ["undici"], "*")
    : new Set<string>();
  const undiciDefaultNames = hasUndici
    ? getImportedLocalNames(parsed, ["undici"], "default")
    : new Set<string>();
  const undiciReqNames = hasUndici
    ? getImportedLocalNames(parsed, ["undici"], "request")
    : new Set<string>();
  const undiciObjNames = new Set([...undiciNamespaceNames, ...undiciDefaultNames]);

  const hasGot = hasRuntimeImport(parsed, ["got"]);
  const gotNames = hasGot ? getImportedLocalNames(parsed, ["got"]) : new Set<string>();

  const hasKy = hasRuntimeImport(parsed, ["ky"]);
  const kyNames = hasKy ? getImportedLocalNames(parsed, ["ky"]) : new Set<string>();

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
      if (node.type !== "CallExpression") {
        return;
      }
      const args = node["arguments"];
      if (!Array.isArray(args)) {
        return;
      }
      const chain = getMemberChain(node["callee"]);
      if (chain === undefined || chain.length === 0) {
        return;
      }
      const callee = chain.join(".");

      // 1. fetch(...)
      if (FETCH_CALLEES.has(callee)) {
        if (args.length === 1) {
          const arg0 = unwrapExpression(args[0]);
          if (isRequestPassthrough(arg0, requestVars)) {
            return;
          }
          report(
            node,
            `Outbound \`${callee}()\` call is missing an abort signal or timeout.`,
            "Pass `{ signal: AbortSignal.timeout(5000) }` as the second argument to `fetch()`.",
          );
          return;
        }
        if (args.length >= 2) {
          const init = unwrapExpression(args[1]);
          if (init === undefined || init.type !== "ObjectExpression") {
            return;
          }
          if (hasSpreadElement(init)) {
            return;
          }
          const signalProp = getObjectProperty(init, "signal");
          if (signalProp === undefined) {
            report(
              node,
              `Outbound \`${callee}()\` options literal is missing \`signal\`.`,
              "Add `signal: AbortSignal.timeout(5000)` to the `fetch()` options object.",
            );
            return;
          }
          const signalVal = unwrapExpression(signalProp["value"]);
          if (isUndefinedLike(signalVal)) {
            report(
              signalProp,
              `Outbound \`${callee}()\` sets \`signal\` to a nullish/undefined value.`,
              "Provide a valid `AbortSignal`, e.g. `signal: AbortSignal.timeout(5000)`.",
            );
          }
        }
        return;
      }

      // 2. axios
      if (hasAxios) {
        const root = chain[0] ?? "";
        const method = chain[1];
        if (axiosNames.has(root)) {
          let configArgIndex: number | undefined;
          let requiresConfigObject = false;

          if (chain.length === 1) {
            if (args.length === 0) {
              report(
                node,
                "Outbound `axios()` call is missing `timeout` or `signal`.",
                "Pass a config object with a finite positive `timeout` (e.g. `{ timeout: 5000 }`) or `signal`.",
              );
              return;
            }
            const first = unwrapExpression(args[0]);
            if (first !== undefined && first.type === "ObjectExpression") {
              configArgIndex = 0;
            } else {
              configArgIndex = 1;
              requiresConfigObject = true;
            }
          } else if (chain.length === 2 && method !== undefined) {
            if (method === "create" || method === "request") {
              configArgIndex = 0;
              requiresConfigObject = true;
            } else if (HTTP_METHODS_NO_BODY.has(method)) {
              configArgIndex = 1;
              requiresConfigObject = true;
            } else if (HTTP_METHODS_WITH_BODY.has(method)) {
              configArgIndex = 2;
              requiresConfigObject = true;
            }
          }

          if (configArgIndex !== undefined) {
            if (args.length <= configArgIndex) {
              if (requiresConfigObject) {
                report(
                  node,
                  `Outbound \`${callee}()\` call is missing a \`timeout\` or \`signal\` configuration.`,
                  "Pass a config object with a finite positive `timeout` (e.g. `{ timeout: 5000 }`) or `signal`.",
                );
              }
              return;
            }
            const configArg = unwrapExpression(args[configArgIndex]);
            if (configArg === undefined || configArg.type !== "ObjectExpression") {
              return;
            }
            if (hasSpreadElement(configArg)) {
              return;
            }
            const timeoutProp = getObjectProperty(configArg, "timeout");
            const signalProp = getObjectProperty(configArg, "signal");
            if (timeoutProp === undefined && signalProp === undefined) {
              report(
                node,
                `Outbound \`${callee}()\` options literal is missing \`timeout\` or \`signal\`.`,
                "Add a finite positive `timeout` (e.g. `timeout: 5000`) or `signal: AbortSignal.timeout(5000)`.",
              );
              return;
            }
            if (timeoutProp !== undefined) {
              const timeoutVal = unwrapExpression(timeoutProp["value"]);
              if (isDisabledTimeoutValue(timeoutVal)) {
                report(
                  timeoutProp,
                  `Outbound \`${callee}()\` disables or invalidates \`timeout\`.`,
                  "Set `timeout` to a finite positive number of milliseconds (e.g. `timeout: 5000`).",
                );
              }
            } else if (signalProp !== undefined) {
              const signalVal = unwrapExpression(signalProp["value"]);
              if (isUndefinedLike(signalVal)) {
                report(
                  signalProp,
                  `Outbound \`${callee}()\` sets \`signal\` to a nullish/undefined value.`,
                  "Provide a valid `AbortSignal` or positive `timeout`.",
                );
              }
            }
            return;
          }
        }
      }

      // 3. undici.request / imported request from undici
      if (hasUndici) {
        const isUndiciRequest =
          (chain.length === 1 && undiciReqNames.has(chain[0] ?? "")) ||
          (chain.length === 2 &&
            undiciObjNames.has(chain[0] ?? "") &&
            chain[1] === "request");
        if (isUndiciRequest) {
          if (args.length < 2) {
            report(
              node,
              `Outbound \`${callee}()\` call is missing timeout or abort \`signal\`.`,
              "Pass `{ signal: AbortSignal.timeout(5000) }` or finite `headersTimeout`/`bodyTimeout` options.",
            );
            return;
          }
          const options = unwrapExpression(args[1]);
          if (options === undefined || options.type !== "ObjectExpression") {
            return;
          }
          if (hasSpreadElement(options)) {
            return;
          }
          const signalProp = getObjectProperty(options, "signal");
          const headersTimeoutProp = getObjectProperty(options, "headersTimeout");
          const bodyTimeoutProp = getObjectProperty(options, "bodyTimeout");
          const timeoutProp = getObjectProperty(options, "timeout");
          if (
            signalProp === undefined &&
            headersTimeoutProp === undefined &&
            bodyTimeoutProp === undefined &&
            timeoutProp === undefined
          ) {
            report(
              node,
              `Outbound \`${callee}()\` options literal is missing \`signal\`, \`headersTimeout\`, or \`bodyTimeout\`.`,
              "Add `signal: AbortSignal.timeout(5000)` or finite positive `headersTimeout`/`bodyTimeout`.",
            );
            return;
          }
          for (const prop of [headersTimeoutProp, bodyTimeoutProp, timeoutProp]) {
            if (prop !== undefined && isDisabledTimeoutValue(unwrapExpression(prop["value"]))) {
              report(
                prop,
                `Outbound \`${callee}()\` disables timeout with an unbounded or falsy value.`,
                "Set the timeout to a finite positive number of milliseconds.",
              );
            }
          }
          if (
            headersTimeoutProp === undefined &&
            bodyTimeoutProp === undefined &&
            timeoutProp === undefined &&
            signalProp !== undefined &&
            isUndefinedLike(unwrapExpression(signalProp["value"]))
          ) {
            report(
              signalProp,
              `Outbound \`${callee}()\` sets \`signal\` to a nullish/undefined value.`,
              "Provide a valid `AbortSignal` or finite timeout.",
            );
          }
          return;
        }
      }

      // 4. got
      if (hasGot) {
        const root = chain[0] ?? "";
        const method = chain[1];
        if (gotNames.has(root)) {
          let optionsArgIndex: number | undefined;
          if (chain.length === 1) {
            optionsArgIndex = 1;
          } else if (chain.length === 2 && method !== undefined) {
            if (method === "extend") {
              optionsArgIndex = 0;
            } else if (HTTP_METHODS_NO_BODY.has(method) || HTTP_METHODS_WITH_BODY.has(method)) {
              optionsArgIndex = 1;
            }
          }
          if (optionsArgIndex !== undefined) {
            if (args.length <= optionsArgIndex) {
              report(
                node,
                `Outbound \`${callee}()\` call is missing \`timeout\` or \`signal\`.`,
                "Pass `{ timeout: { request: 5000 } }` or `{ signal: AbortSignal.timeout(5000) }`.",
              );
              return;
            }
            const options = unwrapExpression(args[optionsArgIndex]);
            if (options === undefined || options.type !== "ObjectExpression") {
              return;
            }
            if (hasSpreadElement(options)) {
              return;
            }
            const timeoutProp = getObjectProperty(options, "timeout");
            const signalProp = getObjectProperty(options, "signal");
            if (timeoutProp === undefined && signalProp === undefined) {
              report(
                node,
                `Outbound \`${callee}()\` options literal is missing \`timeout\` or \`signal\`.`,
                "Add `timeout: { request: 5000 }` or `signal: AbortSignal.timeout(5000)`.",
              );
              return;
            }
            if (timeoutProp !== undefined && checkGotTimeoutObject(unwrapExpression(timeoutProp["value"]))) {
              report(
                timeoutProp,
                `Outbound \`${callee}()\` disables or invalidates \`timeout\`.`,
                "Set `timeout` to a finite positive value, e.g. `timeout: { request: 5000 }`.",
              );
            } else if (
              timeoutProp === undefined &&
              signalProp !== undefined &&
              isUndefinedLike(unwrapExpression(signalProp["value"]))
            ) {
              report(
                signalProp,
                `Outbound \`${callee}()\` sets \`signal\` to a nullish/undefined value.`,
                "Provide a valid `AbortSignal` or positive `timeout`.",
              );
            }
            return;
          }
        }
      }

      // 5. ky — has a 10_000ms default timeout; ONLY flag timeout: false or timeout: 0
      if (hasKy) {
        const root = chain[0] ?? "";
        const method = chain[1];
        if (kyNames.has(root)) {
          let optionsArgIndex: number | undefined;
          if (chain.length === 1) {
            optionsArgIndex = 1;
          } else if (chain.length === 2 && method !== undefined && KY_METHODS.has(method)) {
            optionsArgIndex = method === "extend" || method === "create" ? 0 : 1;
          }
          if (optionsArgIndex !== undefined && args.length > optionsArgIndex) {
            const options = unwrapExpression(args[optionsArgIndex]);
            if (options !== undefined && options.type === "ObjectExpression") {
              const timeoutProp = getObjectProperty(options, "timeout");
              if (timeoutProp !== undefined && isKyDisabledTimeoutValue(unwrapExpression(timeoutProp["value"]))) {
                report(
                  timeoutProp,
                  `Outbound \`${callee}()\` explicitly disables the default timeout via \`timeout: ${String(getBooleanLiteralValue(timeoutProp["value"]) ?? getNumericLiteralValue(timeoutProp["value"]))}\`.`,
                  "Remove `timeout: false`/`timeout: 0` to keep ky's default timeout, or set a positive timeout in ms.",
                );
              }
            }
          }
        }
      }
    },
  });

  return violations;
}

export const relHttpTimeoutRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require explicit timeouts on outbound HTTP requests",
  description:
    "Flags outbound HTTP calls (`fetch`, `axios`, `undici.request`, `got`) missing explicit `timeout`/`signal` or setting disabled timeouts (`0`/`false`), and `ky` calls explicitly setting `timeout: false` or `timeout: 0`. Skips test files, declaration files, `Request` passthroughs, and Service Worker files.",
  remediation: REL_001_REMEDIATION,
  configKeys: ["tiers.static", "rules.REL-001", "ignore"],
  examples: {
    bad: [
      'const res = await fetch("https://api.example.com/users");',
      'await axios.get("https://api.example.com/users", { timeout: 0 });',
      'await ky.get("https://api.example.com/users", { timeout: false });',
    ].join("\n"),
    good: [
      'const res = await fetch("https://api.example.com/users", { signal: AbortSignal.timeout(5000) });',
      'await axios.get("https://api.example.com/users", { timeout: 5000 });',
      'await ky.get("https://api.example.com/users");',
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, { predicate: isNonTestCodeFile });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(path.resolve(context.cwd, relPath), relPath);
      if (parsed === null) {
        continue;
      }
      violations.push(...scanFile(parsed, relPath, context.severity));
    }

    return violations;
  },
};
