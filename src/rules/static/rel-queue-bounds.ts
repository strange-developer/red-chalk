import { existsSync } from "node:fs";
import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
  getImportedLocalNames,
  getMemberChain,
  getNumericLiteralValue,
  getObjectProperty,
  getPropertyName,
  getStringLiteralValue,
  hasRuntimeImport,
  hasSpreadElement,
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

const RULE_CODE = "REL-004";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const QUEUE_PACKAGES = ["bullmq", "pg-boss"] as const;

const ERROR_LISTENER_METHODS = new Set(["on", "addListener", "once"]);
const FLUENT_EMITTER_METHODS = new Set([
  "on",
  "addListener",
  "once",
  "off",
  "removeListener",
  "setMaxListeners",
]);
const TRANSPARENT_WRAPPERS = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "AwaitExpression",
  "ChainExpression",
]);

export const REL_004_REMEDIATION =
  'Bound queue retries, backoff, retention, and worker concurrency/error handling: for BullMQ set finite `attempts`, `backoff` (when `attempts > 1`), bound failed-job retention (do not set `removeOnFail: false`; prefer `{ count: 1000, age: 86400 }` or a positive count over `removeOnFail: true`), set `Worker` `concurrency`, and attach `worker.on("error", ...)`. For pg-boss bound `retryLimit`, configure `retryBackoff`/`retryDelay`, and pass `batchSize`/`teamSize`/`localConcurrency` to `work()`.';

function isUnboundedPositiveInt(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "Literal" && node["value"] === null) {
    return true;
  }
  if (node.type === "Identifier" && node["name"] === "undefined") {
    return true;
  }
  const num = getNumericLiteralValue(node);
  return num !== undefined && (num <= 0 || !Number.isFinite(num));
}

function isUnboundedNonNegativeInt(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "Literal" && node["value"] === null) {
    return true;
  }
  if (node.type === "Identifier" && node["name"] === "undefined") {
    return true;
  }
  const num = getNumericLiteralValue(node);
  return num !== undefined && (num < 0 || !Number.isFinite(num));
}

function collectObjectDeclarations(parsed: ParsedFile): ReadonlyMap<string, AstNode> {
  const objects = new Map<string, AstNode>();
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
          init.type === "ObjectExpression"
        ) {
          objects.set(id["name"], init);
        }
      }
    },
  });
  return objects;
}

function resolveObject(
  node: AstNode | undefined,
  objectDecls: ReadonlyMap<string, AstNode>,
): AstNode | undefined {
  const unwrapped = unwrapExpression(node);
  if (unwrapped === undefined) {
    return undefined;
  }
  if (unwrapped.type === "ObjectExpression") {
    return unwrapped;
  }
  if (unwrapped.type === "Identifier" && typeof unwrapped["name"] === "string") {
    return objectDecls.get(unwrapped["name"]);
  }
  return undefined;
}

function resolveEffectiveProp(
  propName: string,
  overrideObj: AstNode | undefined,
  defaultsObj: AstNode | undefined,
): AstNode | undefined {
  if (overrideObj !== undefined) {
    const prop = getObjectProperty(overrideObj, propName);
    if (prop !== undefined) {
      return prop;
    }
  }
  if (defaultsObj !== undefined) {
    return getObjectProperty(defaultsObj, propName);
  }
  return undefined;
}

function getErrorListenerReceiver(node: AstNode): AstNode | undefined {
  if (node.type !== "CallExpression") {
    return undefined;
  }
  const callee = unwrapExpression(node["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return undefined;
  }
  const methodName =
    callee["computed"] === true
      ? getStringLiteralValue(callee["property"])
      : getPropertyName(callee["property"]);
  if (methodName === undefined || !ERROR_LISTENER_METHODS.has(methodName)) {
    return undefined;
  }
  const args = node["arguments"];
  if (!Array.isArray(args) || args.length < 2) {
    return undefined;
  }
  if (getStringLiteralValue(args[0]) !== "error") {
    return undefined;
  }
  return unwrapExpression(callee["object"]);
}

function getParamIdentifierName(param: unknown): string | undefined {
  if (!isAstNode(param)) {
    return undefined;
  }
  if (param.type === "Identifier" && typeof param["name"] === "string") {
    return param["name"];
  }
  if (param.type === "AssignmentPattern") {
    return getParamIdentifierName(param["left"]);
  }
  if (param.type === "TSParameterProperty") {
    return getParamIdentifierName(param["parameter"]);
  }
  return undefined;
}

function getRootReceiverInfo(expr: AstNode | undefined): {
  readonly chain: string | undefined;
  readonly chainedNodes: readonly AstNode[];
} {
  const chainedNodes: AstNode[] = [];
  let cur = unwrapExpression(expr);
  while (cur !== undefined) {
    if (cur.type === "NewExpression") {
      chainedNodes.push(cur);
      return { chain: undefined, chainedNodes };
    }
    if (cur.type === "CallExpression") {
      chainedNodes.push(cur);
      const callee = unwrapExpression(cur["callee"]);
      if (callee !== undefined && callee.type === "MemberExpression") {
        cur = unwrapExpression(callee["object"]);
        continue;
      }
      return { chain: undefined, chainedNodes };
    }
    const chain = getMemberChain(cur);
    return {
      chain: chain !== undefined && chain.length > 0 ? chain.join(".") : undefined,
      chainedNodes,
    };
  }
  return { chain: undefined, chainedNodes };
}

function getFunctionNameFromAncestors(
  fnNode: AstNode,
  ancestors: readonly AstNode[],
): string | undefined {
  if (fnNode.type === "FunctionDeclaration") {
    const id = fnNode["id"];
    if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
      return id["name"];
    }
  }
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const parent = ancestors[i];
    if (parent === undefined) {
      continue;
    }
    if (TRANSPARENT_WRAPPERS.has(parent.type)) {
      continue;
    }
    if (parent.type === "VariableDeclarator") {
      const id = parent["id"];
      if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
        return id["name"];
      }
    }
    if (parent.type === "MethodDefinition" || parent.type === "PropertyDefinition") {
      const propName = getPropertyName(parent["key"]);
      if (propName !== undefined) {
        return `this.${propName}`;
      }
    }
    break;
  }
  return undefined;
}

function extractBindingKey(
  targetNode: AstNode,
  ancestors: readonly AstNode[],
): string | undefined {
  let child: AstNode = targetNode;
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const parent = ancestors[i];
    if (parent === undefined) {
      continue;
    }
    if (TRANSPARENT_WRAPPERS.has(parent.type)) {
      child = parent;
      continue;
    }
    if (
      parent.type === "MemberExpression" &&
      parent["object"] === child &&
      i > 0 &&
      ancestors[i - 1]?.type === "CallExpression" &&
      ancestors[i - 1]?.["callee"] === parent
    ) {
      const methodName =
        parent["computed"] === true
          ? getStringLiteralValue(parent["property"])
          : getPropertyName(parent["property"]);
      if (methodName !== undefined && FLUENT_EMITTER_METHODS.has(methodName)) {
        child = ancestors[i - 1]!;
        i -= 1;
        continue;
      }
    }
    if (parent.type === "VariableDeclarator" && parent["init"] !== undefined) {
      const id = parent["id"];
      if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
        return id["name"];
      }
    }
    if (parent.type === "AssignmentExpression" && parent["right"] !== undefined) {
      const leftChain = getMemberChain(parent["left"]);
      if (leftChain !== undefined && leftChain.length > 0) {
        return leftChain.join(".");
      }
    }
    if (parent.type === "PropertyDefinition") {
      const propName = getPropertyName(parent["key"]);
      if (propName !== undefined) {
        return `this.${propName}`;
      }
    }
    if (
      parent.type === "Property" &&
      i >= 2 &&
      ancestors[i - 1]?.type === "ObjectExpression" &&
      ancestors[i - 2]?.type === "VariableDeclarator"
    ) {
      const propName = getPropertyName(parent["key"]);
      const varId = ancestors[i - 2]?.["id"];
      if (
        propName !== undefined &&
        isAstNode(varId) &&
        varId.type === "Identifier" &&
        typeof varId["name"] === "string"
      ) {
        return `${varId["name"]}.${propName}`;
      }
    }
    break;
  }
  return undefined;
}

interface ErrorListenerIndex {
  hasErrorListener(ctorNode: AstNode, ancestors: readonly AstNode[]): boolean;
}

function buildErrorListenerIndex(parsed: ParsedFile): ErrorListenerIndex {
  const helperParamIndices = new Map<string, Set<number>>();
  const helperForwards: Array<{
    readonly fnName: string;
    readonly paramIdx: number;
    readonly calleeName: string;
    readonly argIdx: number;
  }> = [];

  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (!isFunctionNode(node)) {
        return;
      }
      const fnName = getFunctionNameFromAncestors(node, ancestors);
      if (fnName === undefined) {
        return;
      }
      const params = node["params"];
      if (!Array.isArray(params) || params.length === 0) {
        return;
      }
      const paramIndexByName = new Map<string, number>();
      for (let i = 0; i < params.length; i += 1) {
        const pName = getParamIdentifierName(params[i]);
        if (pName !== undefined) {
          paramIndexByName.set(pName, i);
        }
      }
      if (paramIndexByName.size === 0) {
        return;
      }
      const body = node["body"];
      if (!isAstNode(body)) {
        return;
      }
      walkAst(body, {
        enter(inner) {
          if (inner.type !== "CallExpression") {
            return;
          }
          const receiver = getErrorListenerReceiver(inner);
          if (receiver !== undefined) {
            const { chain } = getRootReceiverInfo(receiver);
            if (chain !== undefined && paramIndexByName.has(chain)) {
              let set = helperParamIndices.get(fnName);
              if (set === undefined) {
                set = new Set<number>();
                helperParamIndices.set(fnName, set);
              }
              set.add(paramIndexByName.get(chain)!);
            }
          }
          const calleeChain = getMemberChain(inner["callee"]);
          const calleeName = calleeChain !== undefined ? calleeChain.join(".") : undefined;
          const callArgs = inner["arguments"];
          if (calleeName !== undefined && Array.isArray(callArgs)) {
            for (let argIdx = 0; argIdx < callArgs.length; argIdx += 1) {
              const argExpr = unwrapExpression(callArgs[argIdx]);
              if (
                argExpr !== undefined &&
                argExpr.type === "Identifier" &&
                typeof argExpr["name"] === "string" &&
                paramIndexByName.has(argExpr["name"])
              ) {
                helperForwards.push({
                  fnName,
                  paramIdx: paramIndexByName.get(argExpr["name"])!,
                  calleeName,
                  argIdx,
                });
              }
            }
          }
        },
      });
    },
  });

  for (let iter = 0; iter < 5; iter += 1) {
    let changed = false;
    for (const fwd of helperForwards) {
      const targetIndices = helperParamIndices.get(fwd.calleeName);
      if (targetIndices !== undefined && targetIndices.has(fwd.argIdx)) {
        let set = helperParamIndices.get(fwd.fnName);
        if (set === undefined) {
          set = new Set<number>();
          helperParamIndices.set(fwd.fnName, set);
        }
        if (!set.has(fwd.paramIdx)) {
          set.add(fwd.paramIdx);
          changed = true;
        }
      }
    }
    if (!changed) {
      break;
    }
  }

  const targetsWithErrorListener = new Set<string>();
  const nodesWithErrorListener = new Set<AstNode>();
  const aliases = new Map<string, Set<string>>();
  const callsByFnName = new Map<
    string,
    Array<{ readonly callNode: AstNode; readonly bindingKey: string | undefined }>
  >();
  const returnedVarsByFn = new Map<AstNode, Set<string>>();

  const addAlias = (from: string, to: string): void => {
    if (from === to) {
      return;
    }
    let set = aliases.get(from);
    if (set === undefined) {
      set = new Set<string>();
      aliases.set(from, set);
    }
    set.add(to);
  };

  const IMPORTED_ERROR_HELPER_PATTERN =
    /(?:attach|bind|register|add|wire|setup|with)[A-Za-z0-9_]*Error(?:Listener|Handler)s?$/i;

  const arrayContainerByNode = new Map<AstNode, string>();

  const registerArrayElements = (containerKey: string, initNode: unknown): void => {
    const unwrapped = unwrapExpression(initNode);
    if (unwrapped === undefined || unwrapped.type !== "ArrayExpression") {
      return;
    }
    const elements = unwrapped["elements"];
    if (!Array.isArray(elements)) {
      return;
    }
    for (const el of elements) {
      const elExpr = unwrapExpression(el);
      if (elExpr !== undefined) {
        arrayContainerByNode.set(elExpr, containerKey);
      }
    }
  };

  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (node.type === "CallExpression") {
        const receiver = getErrorListenerReceiver(node);
        if (receiver !== undefined) {
          const { chain, chainedNodes } = getRootReceiverInfo(receiver);
          if (chain !== undefined) {
            targetsWithErrorListener.add(chain);
          }
          for (const chained of chainedNodes) {
            nodesWithErrorListener.add(chained);
          }
        }

        // Recognize `this.workers.forEach((w) => ...)` / `.map((w) => ...)` aliasing elements to container
        const calleeExpr = unwrapExpression(node["callee"]);
        if (calleeExpr !== undefined && calleeExpr.type === "MemberExpression") {
          const method = getPropertyName(calleeExpr["property"]);
          if (method === "forEach" || method === "map") {
            const objChain = getMemberChain(calleeExpr["object"]);
            const callArgs = node["arguments"];
            const cb = Array.isArray(callArgs) ? unwrapExpression(callArgs[0]) : undefined;
            if (objChain !== undefined && objChain.length > 0 && cb !== undefined && isFunctionNode(cb)) {
              const cbParams = cb["params"];
              if (Array.isArray(cbParams) && cbParams.length > 0) {
                const paramName = getParamIdentifierName(cbParams[0]);
                if (paramName !== undefined) {
                  addAlias(objChain.join("."), paramName);
                }
              }
            }
          }
        }

        const calleeChain = getMemberChain(node["callee"]);
        const calleeKey = calleeChain !== undefined ? calleeChain.join(".") : undefined;
        const calleeLeaf =
          calleeChain !== undefined && calleeChain.length > 0
            ? calleeChain[calleeChain.length - 1]
            : undefined;
        if (calleeKey !== undefined) {
          const helperIndices = helperParamIndices.get(calleeKey);
          const args = node["arguments"];
          if (helperIndices !== undefined && Array.isArray(args)) {
            for (const idx of helperIndices) {
              const arg = unwrapExpression(args[idx]);
              if (arg !== undefined) {
                nodesWithErrorListener.add(arg);
                const argChain = getMemberChain(arg);
                if (argChain !== undefined && argChain.length > 0) {
                  targetsWithErrorListener.add(argChain.join("."));
                }
              }
            }
          } else if (
            calleeLeaf !== undefined &&
            IMPORTED_ERROR_HELPER_PATTERN.test(calleeLeaf) &&
            Array.isArray(args) &&
            args.length > 0
          ) {
            const firstArg = unwrapExpression(args[0]);
            if (firstArg !== undefined) {
              nodesWithErrorListener.add(firstArg);
              const argChain = getMemberChain(firstArg);
              if (argChain !== undefined && argChain.length > 0) {
                targetsWithErrorListener.add(argChain.join("."));
              }
            }
          }

          let list = callsByFnName.get(calleeKey);
          if (list === undefined) {
            list = [];
            callsByFnName.set(calleeKey, list);
          }
          list.push({
            callNode: node,
            bindingKey: extractBindingKey(node, ancestors),
          });
        }
      } else if (node.type === "ForOfStatement") {
        const rightChain = getMemberChain(node["right"]);
        if (rightChain !== undefined && rightChain.length > 0) {
          const left = node["left"];
          let loopVarName: string | undefined;
          if (isAstNode(left) && left.type === "VariableDeclaration") {
            const decls = left["declarations"];
            if (Array.isArray(decls) && decls.length > 0 && isAstNode(decls[0])) {
              loopVarName = getParamIdentifierName(decls[0]["id"]);
            }
          } else if (isAstNode(left)) {
            loopVarName = getParamIdentifierName(left);
          }
          if (loopVarName !== undefined) {
            addAlias(rightChain.join("."), loopVarName);
          }
        }
      } else if (node.type === "AssignmentExpression") {
        const leftChain = getMemberChain(node["left"]);
        const rightChain = getMemberChain(node["right"]);
        if (leftChain !== undefined && leftChain.length > 0) {
          registerArrayElements(leftChain.join("."), node["right"]);
          if (rightChain !== undefined && rightChain.length > 0) {
            addAlias(rightChain.join("."), leftChain.join("."));
          }
        }
      } else if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const rightChain = getMemberChain(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string"
        ) {
          registerArrayElements(id["name"], node["init"]);
          if (rightChain !== undefined && rightChain.length > 0) {
            addAlias(rightChain.join("."), id["name"]);
          }
        }
      } else if (node.type === "ReturnStatement") {
        const argChain = getMemberChain(node["argument"]);
        if (argChain !== undefined && argChain.length > 0) {
          for (let i = ancestors.length - 1; i >= 0; i -= 1) {
            const anc = ancestors[i];
            if (anc !== undefined && isFunctionNode(anc)) {
              let set = returnedVarsByFn.get(anc);
              if (set === undefined) {
                set = new Set<string>();
                returnedVarsByFn.set(anc, set);
              }
              set.add(argChain.join("."));
              break;
            }
          }
        }
      }
    },
  });

  const targetHasErrorListener = (target: string): boolean => {
    const visited = new Set<string>([target]);
    const queue: string[] = [target];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (targetsWithErrorListener.has(current)) {
        return true;
      }
      const nexts = aliases.get(current);
      if (nexts !== undefined) {
        for (const next of nexts) {
          if (!visited.has(next)) {
            visited.add(next);
            queue.push(next);
          }
        }
      }
    }
    return false;
  };

  return {
    hasErrorListener(ctorNode: AstNode, ancestors: readonly AstNode[]): boolean {
      if (nodesWithErrorListener.has(ctorNode)) {
        return true;
      }
      const arrayContainer = arrayContainerByNode.get(ctorNode);
      if (arrayContainer !== undefined && targetHasErrorListener(arrayContainer)) {
        return true;
      }
      const bindingKey = extractBindingKey(ctorNode, ancestors);
      if (bindingKey !== undefined && targetHasErrorListener(bindingKey)) {
        return true;
      }

      let enclosingFnIdx = -1;
      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const anc = ancestors[i];
        if (anc !== undefined && isFunctionNode(anc)) {
          enclosingFnIdx = i;
          break;
        }
      }
      if (enclosingFnIdx >= 0) {
        const enclosingFn = ancestors[enclosingFnIdx]!;
        let isReturned =
          bindingKey !== undefined && returnedVarsByFn.get(enclosingFn)?.has(bindingKey) === true;
        if (!isReturned) {
          for (let i = ancestors.length - 1; i >= enclosingFnIdx; i -= 1) {
            const parent = ancestors[i];
            if (parent === undefined || TRANSPARENT_WRAPPERS.has(parent.type)) {
              continue;
            }
            if (
              parent.type === "ReturnStatement" ||
              (parent === enclosingFn && parent.type === "ArrowFunctionExpression")
            ) {
              isReturned = true;
            }
            break;
          }
        }
        if (isReturned) {
          const fnName = getFunctionNameFromAncestors(
            enclosingFn,
            ancestors.slice(0, enclosingFnIdx),
          );
          if (fnName !== undefined) {
            const calls = callsByFnName.get(fnName);
            if (
              calls !== undefined &&
              calls.length > 0 &&
              calls.every(
                (call) =>
                  nodesWithErrorListener.has(call.callNode) ||
                  (call.bindingKey !== undefined && targetHasErrorListener(call.bindingKey)),
              )
            ) {
              return true;
            }
          }
        }
      }

      return false;
    },
  };
}

function scanBullmq(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  requireBackoff: boolean,
  objectDecls: ReadonlyMap<string, AstNode>,
  violations: Violation[],
): void {
  const queueClasses = getImportedLocalNames(parsed, ["bullmq"], "Queue");
  const workerClasses = getImportedLocalNames(parsed, ["bullmq"], "Worker");
  const bullmqNamespaces = new Set([
    ...getImportedLocalNames(parsed, ["bullmq"], "*"),
    ...getImportedLocalNames(parsed, ["bullmq"], "default"),
  ]);
  const errorListeners = buildErrorListenerIndex(parsed);
  const queueDefaultOpts = new Map<string, AstNode>();
  const queueVars = new Set<string>();
  const queueVarsWithAdd = new Set<string>();
  const queueNewNodes = new Map<string, AstNode>();
  const queueNewNodesAnonymous: AstNode[] = [];
  const fileFallbackDefaults = objectDecls.get("defaultJobOptions");
  const reportedRemoveOnFailProps = new Set<AstNode>();

  const report = (
    node: AstNode,
    message: string,
    fix: string,
    overrideSeverity?: Severity,
  ): void => {
    const offset = typeof node.start === "number" ? node.start : 0;
    violations.push({
      code: RULE_CODE,
      severity: overrideSeverity ?? severity,
      file: relPath,
      line: lineNumberFromOffset(parsed.lineStarts, offset),
      message,
      fix,
      docsUrl: DOCS_URL,
    });
  };

  const validateJobOptions = (
    node: AstNode,
    label: string,
    overrideObj: AstNode | undefined,
    defaultsObj: AstNode | undefined,
  ): void => {
    const hasOverrideSpread = overrideObj !== undefined && hasSpreadElement(overrideObj);
    const hasDefaultsSpread = defaultsObj !== undefined && hasSpreadElement(defaultsObj);

    const attemptsProp = resolveEffectiveProp("attempts", overrideObj, defaultsObj);
    const backoffProp = resolveEffectiveProp("backoff", overrideObj, defaultsObj);
    const removeCompleteProp = resolveEffectiveProp("removeOnComplete", overrideObj, defaultsObj);
    const removeFailProp = resolveEffectiveProp("removeOnFail", overrideObj, defaultsObj);

    if (attemptsProp === undefined) {
      if (!hasOverrideSpread && !hasDefaultsSpread) {
        report(
          node,
          `${label} is missing bounded \`attempts\`.`,
          "Set a finite positive `attempts` count (e.g. `attempts: 3`) in job options or `defaultJobOptions`.",
        );
      }
    } else {
      const attemptsVal = unwrapExpression(attemptsProp["value"]);
      if (isUnboundedPositiveInt(attemptsVal)) {
        report(
          attemptsProp,
          `${label} sets unbounded or invalid \`attempts\`.`,
          "Set `attempts` to a finite positive integer (e.g. `attempts: 3`).",
        );
      } else {
        const attemptsNum = getNumericLiteralValue(attemptsVal);
        if (
          requireBackoff &&
          attemptsNum !== undefined &&
          attemptsNum > 1 &&
          backoffProp === undefined &&
          !hasOverrideSpread &&
          !hasDefaultsSpread
        ) {
          report(
            node,
            `${label} sets \`attempts: ${attemptsNum}\` without \`backoff\`.`,
            "Add `backoff: { type: 'exponential', delay: 1000 }` to avoid retry storms.",
          );
        }
      }
    }

    if (backoffProp !== undefined) {
      const backoffVal = unwrapExpression(backoffProp["value"]);
      if (backoffVal !== undefined && backoffVal.type === "ObjectExpression") {
        const delayProp = getObjectProperty(backoffVal, "delay");
        if (delayProp !== undefined && isUnboundedPositiveInt(unwrapExpression(delayProp["value"]))) {
          report(
            delayProp,
            `${label} sets an invalid or zero \`backoff.delay\`.`,
            "Set `backoff.delay` to a finite positive number of milliseconds.",
          );
        }
      } else if (
        backoffVal !== undefined &&
        (getNumericLiteralValue(backoffVal) === 0 ||
          getBooleanLiteralValue(backoffVal) === false ||
          (backoffVal.type === "Literal" && backoffVal["value"] === null))
      ) {
        report(
          backoffProp,
          `${label} disables \`backoff\`.`,
          "Configure a valid `backoff`, e.g. `backoff: { type: 'exponential', delay: 1000 }`.",
        );
      }
    }

    const compVal =
      removeCompleteProp !== undefined
        ? getBooleanLiteralValue(removeCompleteProp["value"])
        : undefined;
    const failVal =
      removeFailProp !== undefined
        ? getBooleanLiteralValue(removeFailProp["value"])
        : undefined;

    if (compVal === false && failVal === false) {
      if (removeFailProp === undefined || !reportedRemoveOnFailProps.has(removeFailProp)) {
        if (removeFailProp !== undefined) {
          reportedRemoveOnFailProps.add(removeFailProp);
        }
        report(
          node,
          `${label} sets both \`removeOnComplete: false\` and \`removeOnFail: false\`, causing unbounded Redis growth.`,
          "Bound retention with a count/age object (e.g. `removeOnComplete: true, removeOnFail: { count: 1000, age: 86400 }`).",
        );
      }
    } else if (failVal === false && removeFailProp !== undefined) {
      if (!reportedRemoveOnFailProps.has(removeFailProp)) {
        reportedRemoveOnFailProps.add(removeFailProp);
        report(
          removeFailProp,
          `${label} sets \`removeOnFail: false\`, causing unbounded failed-job retention in Redis.`,
          "Bound failed-job retention with `{ count: 1000, age: 86400 }` or a positive count (e.g. `removeOnFail: 100`).",
        );
      }
    } else if (failVal === true && removeFailProp !== undefined) {
      if (!reportedRemoveOnFailProps.has(removeFailProp)) {
        reportedRemoveOnFailProps.add(removeFailProp);
        report(
          removeFailProp,
          `${label} sets \`removeOnFail: true\`, silently dropping failed jobs without DLQ retention.`,
          "Retain recent failed jobs for debugging with `{ count: 1000, age: 86400 }` or a positive count (e.g. `removeOnFail: 100`).",
          "warn",
        );
      }
    }
  };

  // Pass 1: discover Queue instances, defaultJobOptions, and which queue vars have .add() calls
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
          const chain = getMemberChain(init["callee"]);
          const isQueueCtor =
            chain !== undefined &&
            ((chain.length === 1 && queueClasses.has(chain[0] ?? "")) ||
              (chain.length === 2 &&
                bullmqNamespaces.has(chain[0] ?? "") &&
                chain[1] === "Queue"));
          if (isQueueCtor) {
            const varName = id["name"];
            queueVars.add(varName);
            queueNewNodes.set(varName, init);
            const args = init["arguments"];
            if (Array.isArray(args) && args.length >= 2) {
              const queueOpts = resolveObject(args[1] as AstNode, objectDecls);
              if (queueOpts !== undefined) {
                const defaultJobProp = getObjectProperty(queueOpts, "defaultJobOptions");
                const defaultJobObj =
                  defaultJobProp !== undefined
                    ? resolveObject(defaultJobProp["value"] as AstNode, objectDecls)
                    : undefined;
                if (defaultJobObj !== undefined) {
                  queueDefaultOpts.set(varName, defaultJobObj);
                }
              }
            }
          }
        }
      } else if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (
          chain !== undefined &&
          chain.length === 2 &&
          (chain[1] === "add" || chain[1] === "addBulk")
        ) {
          queueVarsWithAdd.add(chain[0] ?? "");
        }
      }
    },
  });

  // Pass 2: validate Queue, add, addBulk, Worker
  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (node.type === "NewExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain === undefined || chain.length === 0) {
          return;
        }
        const name = chain[0] ?? "";
        const member = chain[1];
        const args = node["arguments"];
        if (!Array.isArray(args)) {
          return;
        }

        // new Queue(...)
        const isQueueCtor =
          (chain.length === 1 && queueClasses.has(name)) ||
          (chain.length === 2 && bullmqNamespaces.has(name) && member === "Queue");
        if (isQueueCtor) {
          const queueOpts =
            args.length >= 2 ? resolveObject(args[1] as AstNode, objectDecls) : undefined;
          if (queueOpts !== undefined && hasSpreadElement(queueOpts)) {
            return;
          }
          const defaultJobProp =
            queueOpts !== undefined ? getObjectProperty(queueOpts, "defaultJobOptions") : undefined;
          if (defaultJobProp !== undefined) {
            const defaultJobObj = resolveObject(defaultJobProp["value"] as AstNode, objectDecls);
            if (defaultJobObj !== undefined) {
              validateJobOptions(
                defaultJobProp,
                "BullMQ `Queue` `defaultJobOptions`",
                defaultJobObj,
                undefined,
              );
            }
            return;
          }
          // Track anonymous new Queue() without defaultJobOptions
          let isBound = false;
          for (const [, boundNode] of queueNewNodes) {
            if (boundNode === node) {
              isBound = true;
              break;
            }
          }
          if (!isBound) {
            queueNewNodesAnonymous.push(node);
          }
          return;
        }

        // new Worker(...)
        const isWorkerCtor =
          (chain.length === 1 && workerClasses.has(name)) ||
          (chain.length === 2 && bullmqNamespaces.has(name) && member === "Worker");
        if (isWorkerCtor) {
          if (args.length < 3) {
            report(
              node,
              "BullMQ `Worker` is missing explicit `concurrency` option.",
              "Pass `{ concurrency: <positive integer> }` as the third argument to `new Worker(...)`.",
            );
          } else {
            const workerOpts = resolveObject(args[2] as AstNode, objectDecls);
            if (workerOpts !== undefined && !hasSpreadElement(workerOpts)) {
              const concurrencyProp = getObjectProperty(workerOpts, "concurrency");
              if (concurrencyProp === undefined) {
                report(
                  node,
                  "BullMQ `Worker` options literal is missing `concurrency`.",
                  "Add `concurrency: <positive integer>` to the `Worker` options.",
                );
              } else if (isUnboundedPositiveInt(unwrapExpression(concurrencyProp["value"]))) {
                report(
                  concurrencyProp,
                  "BullMQ `Worker` sets unbounded or invalid `concurrency`.",
                  "Set `concurrency` to a finite positive integer.",
                );
              }
            }
          }

          if (!errorListeners.hasErrorListener(node, ancestors)) {
            report(
              node,
              'BullMQ `Worker` is missing an `.on("error", ...)` listener.',
              'Attach an error listener (e.g. `worker.on("error", (err) => logger.error(err))`) to prevent unhandled worker errors.',
            );
          }
        }
        return;
      }

      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain === undefined || chain.length !== 2) {
          return;
        }
        const varName = chain[0] ?? "";
        const method = chain[1];
        if (!queueVars.has(varName)) {
          return;
        }
        const defaults = queueDefaultOpts.get(varName) ?? fileFallbackDefaults;
        const args = node["arguments"];
        if (!Array.isArray(args)) {
          return;
        }

        if (method === "add") {
          const overrideObj =
            args.length >= 3 ? resolveObject(args[2] as AstNode, objectDecls) : undefined;
          validateJobOptions(node, `BullMQ \`${varName}.add()\``, overrideObj, defaults);
        } else if (method === "addBulk" && args.length >= 1) {
          const jobsArg = unwrapExpression(args[0]);
          if (jobsArg !== undefined && jobsArg.type === "ArrayExpression") {
            const elements = jobsArg["elements"];
            if (Array.isArray(elements)) {
              for (const el of elements) {
                const jobObj = isAstNode(el) ? unwrapExpression(el) : undefined;
                if (jobObj === undefined || jobObj.type !== "ObjectExpression") {
                  continue;
                }
                const optsProp = getObjectProperty(jobObj, "opts");
                const overrideObj =
                  optsProp !== undefined
                    ? resolveObject(optsProp["value"] as AstNode, objectDecls)
                    : undefined;
                validateJobOptions(
                  jobObj,
                  `BullMQ \`${varName}.addBulk()\` job`,
                  overrideObj,
                  defaults,
                );
              }
            }
          }
        }
      }
    },
  });

  // Flag Queue instances that neither declare defaultJobOptions nor have .add() calls in the same file
  for (const [varName, newNode] of queueNewNodes) {
    if (!queueDefaultOpts.has(varName) && !queueVarsWithAdd.has(varName)) {
      validateJobOptions(
        newNode,
        "BullMQ `Queue`",
        undefined,
        fileFallbackDefaults,
      );
    }
  }
  for (const anonNode of queueNewNodesAnonymous) {
    validateJobOptions(
      anonNode,
      "BullMQ `Queue`",
      undefined,
      fileFallbackDefaults,
    );
  }
}

function scanPgBoss(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  requireBackoff: boolean,
  violations: Violation[],
): void {
  const pgBossClasses = new Set([
    ...getImportedLocalNames(parsed, ["pg-boss"], "default"),
    ...getImportedLocalNames(parsed, ["pg-boss"], "PgBoss"),
  ]);
  const bossVars = new Set<string>(["boss"]);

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
          const chain = getMemberChain(init["callee"]);
          if (chain !== undefined && chain.length === 1 && pgBossClasses.has(chain[0] ?? "")) {
            bossVars.add(id["name"]);
          }
        }
      }
    },
  });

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
      const chain = getMemberChain(node["callee"]);
      if (chain === undefined || chain.length < 2) {
        return;
      }
      const obj = chain[0] ?? "";
      const method = chain[chain.length - 1];
      if (!bossVars.has(obj) && obj !== "this") {
        return;
      }
      if (obj === "this" && (chain.length < 3 || !bossVars.has(chain[1] ?? ""))) {
        return;
      }
      const args = node["arguments"];
      if (!Array.isArray(args)) {
        return;
      }

      if (method === "send" || method === "sendAfter" || method === "schedule") {
        const optsIndex = method === "send" ? 2 : 3;
        if (args.length <= optsIndex) {
          return;
        }
        const opts = unwrapExpression(args[optsIndex]);
        if (opts === undefined || opts.type !== "ObjectExpression" || hasSpreadElement(opts)) {
          return;
        }
        const retryLimitProp = getObjectProperty(opts, "retryLimit");
        const retryBackoffProp = getObjectProperty(opts, "retryBackoff");
        const retryDelayProp = getObjectProperty(opts, "retryDelay");

        if (retryLimitProp !== undefined) {
          const retryLimitVal = unwrapExpression(retryLimitProp["value"]);
          if (isUnboundedNonNegativeInt(retryLimitVal)) {
            report(
              retryLimitProp,
              `pg-boss \`${method}()\` sets unbounded or invalid \`retryLimit\`.`,
              "Set `retryLimit` to a finite non-negative integer (e.g. `retryLimit: 3`).",
            );
          } else {
            const limitNum = getNumericLiteralValue(retryLimitVal);
            if (requireBackoff && limitNum !== undefined && limitNum > 0) {
              const hasBackoff =
                retryBackoffProp !== undefined &&
                getBooleanLiteralValue(retryBackoffProp["value"]) === true;
              const delayNum =
                retryDelayProp !== undefined
                  ? getNumericLiteralValue(retryDelayProp["value"])
                  : undefined;
              const hasDelay = delayNum !== undefined && delayNum > 0 && Number.isFinite(delayNum);
              if (!hasBackoff && !hasDelay) {
                report(
                  node,
                  `pg-boss \`${method}()\` sets \`retryLimit: ${limitNum}\` without \`retryBackoff: true\` or positive \`retryDelay\`.`,
                  "Add `retryBackoff: true` or a positive `retryDelay` in seconds.",
                );
              }
            }
          }
        }
        return;
      }

      if (method === "work") {
        if (args.length < 3) {
          report(
            node,
            "pg-boss `work()` is missing explicit batch/team concurrency bounds.",
            "Pass options `{ batchSize: <positive integer> }` or `{ teamSize: <positive integer> }` (or `localConcurrency`) as the second argument.",
          );
          return;
        }
        const opts = unwrapExpression(args[1]);
        if (opts === undefined || opts.type !== "ObjectExpression" || hasSpreadElement(opts)) {
          return;
        }
        const batchProp = getObjectProperty(opts, "batchSize");
        const teamProp = getObjectProperty(opts, "teamSize");
        const localProp = getObjectProperty(opts, "localConcurrency");
        if (batchProp === undefined && teamProp === undefined && localProp === undefined) {
          report(
            node,
            "pg-boss `work()` options literal is missing `batchSize`, `teamSize`, or `localConcurrency`.",
            "Add a finite positive `batchSize`, `teamSize`, or `localConcurrency` bound.",
          );
          return;
        }
        for (const prop of [batchProp, teamProp, localProp]) {
          if (prop !== undefined && isUnboundedPositiveInt(unwrapExpression(prop["value"]))) {
            report(
              prop,
              "pg-boss `work()` sets an unbounded or invalid batch/team bound.",
              "Set `batchSize`/`teamSize`/`localConcurrency` to a finite positive integer.",
            );
          }
        }
      }
    },
  });
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  provider: string | undefined,
  requireBackoff: boolean,
): readonly Violation[] {
  if (!hasRuntimeImport(parsed, QUEUE_PACKAGES)) {
    return [];
  }

  const violations: Violation[] = [];
  const objectDecls = collectObjectDeclarations(parsed);

  if (
    hasRuntimeImport(parsed, ["bullmq"]) &&
    (provider === undefined || provider === "bullmq")
  ) {
    scanBullmq(parsed, relPath, severity, requireBackoff, objectDecls, violations);
  }
  if (
    hasRuntimeImport(parsed, ["pg-boss"]) &&
    (provider === undefined || provider === "pg-boss")
  ) {
    scanPgBoss(parsed, relPath, severity, requireBackoff, violations);
  }

  return violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

export const relQueueBoundsRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require bounded retry, backoff, retention, and concurrency on queues",
  description:
    'Import-gated for `bullmq` and `pg-boss`: flags missing/unbounded job retry `attempts`, missing `backoff` (when `attempts > 1` and `queues.requireBackoff !== false`), `removeOnFail: false` (standalone or with `removeOnComplete: false`), warns on `removeOnFail: true` (silent DLQ drop), flags BullMQ `Worker` missing `concurrency` or `.on("error", ...)` listener, and flags pg-boss unbounded retries or missing `work()` batch/team bounds. Respects `defaultJobOptions` in the same file.',
  remediation: REL_004_REMEDIATION,
  configKeys: ["queues.provider", "queues.dir", "queues.requireBackoff", "tiers.static", "rules.REL-004", "ignore"],
  examples: {
    bad: [
      'import { Queue, Worker } from "bullmq";',
      'const q = new Queue("emails");',
      'const w = new Worker("emails", async (job) => {});',
    ].join("\n"),
    good: [
      'import { Queue, Worker } from "bullmq";',
      'const q = new Queue("emails", {',
      "  defaultJobOptions: {",
      "    attempts: 3,",
      '    backoff: { type: "exponential", delay: 1000 },',
      "    removeOnComplete: true,",
      "    removeOnFail: { count: 1000, age: 86400 },",
      "  },",
      "});",
      'const w = new Worker("emails", async (job) => {}, { concurrency: 5 });',
      'w.on("error", (err) => console.error(err));',
    ].join("\n"),
  },
  docsUrl: DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const rootDir =
      context.config.queues.dir !== undefined &&
      existsSync(path.resolve(context.cwd, context.config.queues.dir))
        ? context.config.queues.dir
        : undefined;
    const files = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
      ...(rootDir !== undefined ? { rootDir } : {}),
    });
    const astCache = getAstCache(context);
    const provider = context.config.queues.provider;
    const requireBackoff = context.config.queues.requireBackoff !== false;
    const violations: Violation[] = [];

    for (const relPath of files) {
      const parsed = astCache.parseFile(path.resolve(context.cwd, relPath), relPath);
      if (parsed === null) {
        continue;
      }
      violations.push(
        ...scanFile(parsed, relPath, context.severity, provider, requireBackoff),
      );
    }

    return violations;
  },
};
