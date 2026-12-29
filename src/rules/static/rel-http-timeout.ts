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
  "Pass an explicit timeout/abort signal (e.g. `signal: AbortSignal.timeout(5000)` for `fetch`/`fetchImpl`/`undici`, a finite positive `timeout` for `axios`/`got`, `requestHandler: new NodeHttpHandler({ requestTimeout: 5000, connectionTimeout: 3000 })` for `S3Client`, or `connectionTimeout` + `socketTimeout` for `nodemailer.createTransport`). Do not set `timeout: false` or `timeout: 0`.";

const S3_HANDLER_PACKAGES = [
  "@smithy/node-http-handler",
  "@aws-sdk/node-http-handler",
  "@smithy/fetch-http-handler",
  "@aws-sdk/fetch-http-handler",
] as const;

const S3_HANDLER_CLASS_NAMES = new Set(["NodeHttpHandler", "FetchHttpHandler"]);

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

function collectLocalVarInitializers(parsed: ParsedFile): ReadonlyMap<string, AstNode | null> {
  const decls = new Map<string, AstNode | null>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        if (!isAstNode(id) || id.type !== "Identifier" || typeof id["name"] !== "string") {
          return;
        }
        const name = id["name"];
        const init = unwrapExpression(node["init"]);
        if (decls.has(name)) {
          // Ambiguous (re-declared in another scope); do not resolve.
          decls.set(name, null);
          return;
        }
        if (init !== undefined && (init.type === "ObjectExpression" || init.type === "NewExpression")) {
          decls.set(name, init);
        } else {
          decls.set(name, null);
        }
      }
    },
  });
  return decls;
}

function resolveLocalNode(
  node: unknown,
  localVars: ReadonlyMap<string, AstNode | null>,
): AstNode | undefined {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const resolved = localVars.get(expr["name"]);
    if (resolved !== undefined && resolved !== null) {
      return resolved;
    }
  }
  return expr;
}

function resolveLocalObject(
  node: unknown,
  localVars: ReadonlyMap<string, AstNode | null>,
): AstNode | undefined {
  const resolved = resolveLocalNode(node, localVars);
  if (resolved !== undefined && resolved.type === "ObjectExpression") {
    return resolved;
  }
  return undefined;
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
  const localVars = collectLocalVarInitializers(parsed);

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

  const hasS3 = hasRuntimeImport(parsed, ["@aws-sdk/client-s3"]);
  const s3ClientNames = hasS3
    ? getImportedLocalNames(parsed, ["@aws-sdk/client-s3"], "S3Client")
    : new Set<string>();
  const s3Namespaces = hasS3
    ? new Set([
        ...getImportedLocalNames(parsed, ["@aws-sdk/client-s3"], "*"),
        ...getImportedLocalNames(parsed, ["@aws-sdk/client-s3"], "default"),
      ])
    : new Set<string>();
  const s3HandlerImportedNames = hasS3
    ? new Set([
        ...getImportedLocalNames(parsed, S3_HANDLER_PACKAGES, "NodeHttpHandler"),
        ...getImportedLocalNames(parsed, S3_HANDLER_PACKAGES, "FetchHttpHandler"),
      ])
    : new Set<string>();

  const hasNodemailer = hasRuntimeImport(parsed, ["nodemailer"]);
  const nodemailerObjs = hasNodemailer
    ? new Set([
        ...getImportedLocalNames(parsed, ["nodemailer"], "default"),
        ...getImportedLocalNames(parsed, ["nodemailer"], "*"),
      ])
    : new Set<string>();
  const nodemailerCreateTransport = hasNodemailer
    ? getImportedLocalNames(parsed, ["nodemailer"], "createTransport")
    : new Set<string>();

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

  const validateS3HandlerOptions = (handlerOpts: AstNode, reportNode: AstNode): void => {
    if (hasSpreadElement(handlerOpts)) {
      return;
    }
    const reqTimeoutProp = getObjectProperty(handlerOpts, "requestTimeout");
    const connTimeoutProp = getObjectProperty(handlerOpts, "connectionTimeout");
    const socketTimeoutProp = getObjectProperty(handlerOpts, "socketTimeout");
    if (
      reqTimeoutProp === undefined &&
      connTimeoutProp === undefined &&
      socketTimeoutProp === undefined
    ) {
      report(
        reportNode,
        "`new S3Client()` `requestHandler` is missing `requestTimeout`, `connectionTimeout`, or `socketTimeout`.",
        "Configure a finite positive timeout on `requestHandler`, e.g. `new NodeHttpHandler({ requestTimeout: 5000, connectionTimeout: 3000 })`.",
      );
      return;
    }
    for (const prop of [reqTimeoutProp, connTimeoutProp, socketTimeoutProp]) {
      if (prop !== undefined && isDisabledTimeoutValue(unwrapExpression(prop["value"]))) {
        report(
          prop,
          "`new S3Client()` `requestHandler` disables or invalidates timeout.",
          "Set `requestTimeout`/`connectionTimeout`/`socketTimeout` to a finite positive number of milliseconds.",
        );
      }
    }
  };

  walkAst(parsed.program, {
    enter(node) {
      if (node.type !== "CallExpression" && node.type !== "NewExpression") {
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

      // AWS SDK v3 S3Client: new S3Client(...)
      if (node.type === "NewExpression") {
        if (!hasS3) {
          return;
        }
        const root = chain[0] ?? "";
        const member = chain[1];
        const isS3Client =
          (chain.length === 1 && s3ClientNames.has(root)) ||
          (chain.length === 2 && s3Namespaces.has(root) && member === "S3Client");
        if (!isS3Client) {
          return;
        }
        if (args.length === 0) {
          report(
            node,
            "`new S3Client()` is missing `requestHandler` timeout configuration.",
            "Pass `requestHandler: new NodeHttpHandler({ requestTimeout: 5000, connectionTimeout: 3000 })` (or `{ requestTimeout: 5000 }`) to `new S3Client(...)`.",
          );
          return;
        }
        const opts = resolveLocalObject(args[0], localVars);
        if (opts === undefined || hasSpreadElement(opts)) {
          return;
        }
        const handlerProp = getObjectProperty(opts, "requestHandler");
        if (handlerProp === undefined) {
          report(
            node,
            "`new S3Client({...})` options literal is missing `requestHandler` timeout configuration.",
            "Add `requestHandler: new NodeHttpHandler({ requestTimeout: 5000, connectionTimeout: 3000 })` (or `{ requestTimeout: 5000 }`) to `S3Client` options.",
          );
          return;
        }
        const rawHandlerVal = unwrapExpression(handlerProp["value"]);
        if (isUndefinedLike(rawHandlerVal)) {
          report(
            handlerProp,
            "`new S3Client()` sets `requestHandler` to a nullish/undefined value.",
            "Provide a `requestHandler` with a finite positive `requestTimeout` (e.g. `new NodeHttpHandler({ requestTimeout: 5000 })`).",
          );
          return;
        }
        const handlerVal = resolveLocalNode(rawHandlerVal, localVars);
        if (handlerVal === undefined) {
          return;
        }
        if (handlerVal.type === "ObjectExpression") {
          validateS3HandlerOptions(handlerVal, handlerProp);
          return;
        }
        if (handlerVal.type === "NewExpression") {
          const handlerChain = getMemberChain(handlerVal["callee"]);
          const handlerLast =
            handlerChain !== undefined && handlerChain.length > 0
              ? handlerChain[handlerChain.length - 1]
              : undefined;
          const isKnownHandler =
            handlerLast !== undefined &&
            (S3_HANDLER_CLASS_NAMES.has(handlerLast) ||
              (handlerChain?.length === 1 && s3HandlerImportedNames.has(handlerLast)));
          if (!isKnownHandler) {
            return;
          }
          const handlerArgs = handlerVal["arguments"];
          if (!Array.isArray(handlerArgs) || handlerArgs.length === 0) {
            report(
              handlerProp,
              `\`new S3Client()\` \`requestHandler\` (\`new ${handlerLast}()\`) is missing timeout configuration.`,
              `Pass \`{ requestTimeout: 5000, connectionTimeout: 3000 }\` to \`new ${handlerLast}(...)\`.`,
            );
            return;
          }
          const handlerOpts = resolveLocalObject(handlerArgs[0], localVars);
          if (handlerOpts !== undefined) {
            validateS3HandlerOptions(handlerOpts, handlerProp);
          }
        }
        return;
      }

      // 1. fetch(...) and DI-injected fetchImpl(...) / *.fetchImpl(...)
      const lastSegment = chain[chain.length - 1];
      if (FETCH_CALLEES.has(callee) || lastSegment === "fetchImpl") {
        if (args.length === 1) {
          const arg0 = unwrapExpression(args[0]);
          if (isRequestPassthrough(arg0, requestVars)) {
            return;
          }
          report(
            node,
            `Outbound \`${callee}()\` call is missing an abort signal or timeout.`,
            `Pass \`{ signal: AbortSignal.timeout(5000) }\` as the second argument to \`${callee}()\`.`,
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
              `Add \`signal: AbortSignal.timeout(5000)\` to the \`${callee}()\` options object.`,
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
          return;
        }
      }

      // 6. nodemailer.createTransport(...) / createTransport(...)
      if (hasNodemailer) {
        const root = chain[0] ?? "";
        const method = chain[1];
        const isCreateTransport =
          (chain.length === 1 && nodemailerCreateTransport.has(root)) ||
          (chain.length === 2 && nodemailerObjs.has(root) && method === "createTransport");
        if (isCreateTransport) {
          if (args.length === 0) {
            report(
              node,
              `Outbound \`${callee}()\` call is missing \`connectionTimeout\` and \`socketTimeout\`.`,
              "Pass finite positive `connectionTimeout` and `socketTimeout` options (e.g. `{ connectionTimeout: 5000, socketTimeout: 10000 }`).",
            );
            return;
          }
          const opts = resolveLocalObject(args[0], localVars);
          if (opts === undefined || hasSpreadElement(opts)) {
            return;
          }
          const jsonTransportProp = getObjectProperty(opts, "jsonTransport");
          const streamTransportProp = getObjectProperty(opts, "streamTransport");
          if (
            (jsonTransportProp !== undefined &&
              getBooleanLiteralValue(jsonTransportProp["value"]) === true) ||
            (streamTransportProp !== undefined &&
              getBooleanLiteralValue(streamTransportProp["value"]) === true)
          ) {
            return;
          }
          const connTimeoutProp = getObjectProperty(opts, "connectionTimeout");
          const socketTimeoutProp = getObjectProperty(opts, "socketTimeout");
          const missing: string[] = [];
          if (connTimeoutProp === undefined) {
            missing.push("`connectionTimeout`");
          }
          if (socketTimeoutProp === undefined) {
            missing.push("`socketTimeout`");
          }
          if (missing.length > 0) {
            report(
              node,
              `Outbound \`${callee}()\` transport is missing ${missing.join(" and ")}.`,
              "Set finite positive `connectionTimeout` and `socketTimeout` (e.g. `{ connectionTimeout: 5000, socketTimeout: 10000 }`).",
            );
          }
          for (const prop of [connTimeoutProp, socketTimeoutProp]) {
            if (prop !== undefined && isDisabledTimeoutValue(unwrapExpression(prop["value"]))) {
              report(
                prop,
                `Outbound \`${callee}()\` disables or invalidates transport timeout.`,
                "Set `connectionTimeout` and `socketTimeout` to finite positive numbers of milliseconds.",
              );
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
    "Flags outbound HTTP/network calls (`fetch`, DI-injected `fetchImpl`/`*.fetchImpl`, `axios`, `undici.request`, `got`, `@aws-sdk/client-s3` `new S3Client`, and `nodemailer.createTransport`) missing explicit `timeout`/`signal`/`requestHandler`/`connectionTimeout`/`socketTimeout` or setting disabled timeouts (`0`/`false`/`Infinity`/`null`/`undefined`), and `ky` calls explicitly setting `timeout: false` or `timeout: 0`. Skips test files, declaration files, `Request` passthroughs, Service Worker files, and `nodemailer` `{ jsonTransport: true }` / `{ streamTransport: true }`.",
  remediation: REL_001_REMEDIATION,
  configKeys: ["tiers.static", "rules.REL-001", "ignore"],
  examples: {
    bad: [
      'const res = await fetch("https://api.example.com/users");',
      'await this.fetchImpl("https://api.example.com/users");',
      'await axios.get("https://api.example.com/users", { timeout: 0 });',
      'const s3 = new S3Client({ region: "us-east-1" });',
      'const mailer = nodemailer.createTransport({ host: "smtp.example.com", port: 587 });',
      'await ky.get("https://api.example.com/users", { timeout: false });',
    ].join("\n"),
    good: [
      'const res = await fetch("https://api.example.com/users", { signal: AbortSignal.timeout(5000) });',
      'await this.fetchImpl("https://api.example.com/users", { signal: AbortSignal.timeout(5000) });',
      'await axios.get("https://api.example.com/users", { timeout: 5000 });',
      'const s3 = new S3Client({ region: "us-east-1", requestHandler: new NodeHttpHandler({ requestTimeout: 5000, connectionTimeout: 3000 }) });',
      'const mailer = nodemailer.createTransport({ host: "smtp.example.com", port: 587, connectionTimeout: 5000, socketTimeout: 10000 });',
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
