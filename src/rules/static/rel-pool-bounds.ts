import path from "node:path";
import {
  getAstCache,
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

const RULE_CODE = "REL-002";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const POOL_PACKAGES = [
  "pg",
  "pg-pool",
  "postgres",
  "knex",
  "mysql2",
  "ioredis",
  "redis",
] as const;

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

export const REL_002_REMEDIATION =
  'Configure finite, positive pool bounds and timeouts (e.g. `max`, `connectionTimeoutMillis`, `idleTimeoutMillis`, `connectTimeout`, and `commandTimeout` for non-BullMQ `ioredis`) and attach an `.on("error", ...)` listener on `pg` `Pool` and `ioredis`/`redis` clients. Avoid `0`, `Infinity`, or unbounded retry settings (`maxRetriesPerRequest: null` is only exempt when `bullmq` is imported in the same file or `enableReadyCheck: false` is set for a BullMQ queue factory; `commandTimeout` is exempt on BullMQ Redis connections).';

function isUnboundedNumericValue(node: AstNode | undefined): boolean {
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
  const num = getNumericLiteralValue(node);
  return num !== undefined && (num <= 0 || !Number.isFinite(num));
}

function isExplicitlyInvalidNumericOrNull(node: AstNode | undefined): boolean {
  if (node === undefined) {
    return false;
  }
  if (node.type === "Literal" && node["value"] === null) {
    return true;
  }
  const num = getNumericLiteralValue(node);
  return num !== undefined && (num <= 0 || !Number.isFinite(num));
}

function collectLocalObjects(parsed: ParsedFile): ReadonlyMap<string, AstNode | null> {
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
          decls.set(name, null);
          return;
        }
        if (init !== undefined && init.type === "ObjectExpression") {
          decls.set(name, init);
        } else {
          decls.set(name, null);
        }
      }
    },
  });
  return decls;
}

function resolveLocalObject(
  node: unknown,
  localObjects: ReadonlyMap<string, AstNode | null>,
): AstNode | undefined {
  const expr = unwrapExpression(node);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "ObjectExpression") {
    return expr;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const resolved = localObjects.get(expr["name"]);
    if (resolved !== undefined && resolved !== null) {
      return resolved;
    }
  }
  if (expr.type === "CallExpression") {
    const callArgs = expr["arguments"];
    if (Array.isArray(callArgs)) {
      for (const callArg of callArgs) {
        const innerObj = resolveLocalObject(callArg, localObjects);
        if (innerObj !== undefined) {
          return innerObj;
        }
      }
    }
  }
  return undefined;
}

function looksLikeOptionsArg(arg: unknown): boolean {
  const expr = unwrapExpression(arg);
  if (expr === undefined) {
    return false;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return /(?:opt|config|cfg|setting|param)/i.test(expr["name"]);
  }
  if (expr.type === "MemberExpression") {
    const chain = getMemberChain(expr);
    const last = chain !== undefined && chain.length > 0 ? chain[chain.length - 1] : undefined;
    return last !== undefined && /(?:opt|config|cfg|setting|param)/i.test(last);
  }
  if (expr.type === "CallExpression") {
    const chain = getMemberChain(expr["callee"]);
    const last = chain !== undefined && chain.length > 0 ? chain[chain.length - 1] : undefined;
    return last !== undefined && /(?:opt|config|cfg|setting|param)/i.test(last);
  }
  return false;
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
    // Allow fluent emitter chaining: const pool = new Pool(...).on("connect", fn);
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
  // Pass 1: discover local helper functions that call .on("error", ...) on one of their params.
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

  // Propagate transitive helper wrappers (e.g. setupPool(p) -> attachErrorHandler(p))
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

  // Pass 2: collect directly attached targets/nodes, helper call targets, aliases, and factory calls.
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

        const calleeChain = getMemberChain(node["callee"]);
        const calleeKey = calleeChain !== undefined ? calleeChain.join(".") : undefined;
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
      } else if (node.type === "AssignmentExpression") {
        const leftChain = getMemberChain(node["left"]);
        const rightChain = getMemberChain(node["right"]);
        if (
          leftChain !== undefined &&
          leftChain.length > 0 &&
          rightChain !== undefined &&
          rightChain.length > 0
        ) {
          addAlias(rightChain.join("."), leftChain.join("."));
        }
      } else if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const rightChain = getMemberChain(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          rightChain !== undefined &&
          rightChain.length > 0
        ) {
          addAlias(rightChain.join("."), id["name"]);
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
      const bindingKey = extractBindingKey(ctorNode, ancestors);
      if (bindingKey !== undefined && targetHasErrorListener(bindingKey)) {
        return true;
      }

      // Check if returned from a local factory function whose callers in the same file attach .on("error", ...)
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

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  if (!hasRuntimeImport(parsed, POOL_PACKAGES)) {
    return [];
  }

  const hasBullmq = hasRuntimeImport(parsed, ["bullmq"]);
  const localObjects = collectLocalObjects(parsed);
  const errorListeners = buildErrorListenerIndex(parsed);

  const pgPoolNamed = getImportedLocalNames(parsed, ["pg"], "Pool");
  const pgPoolDefault = getImportedLocalNames(parsed, ["pg-pool"], "default");
  const pgDefault = getImportedLocalNames(parsed, ["pg"], "default");
  const pgNamespace = getImportedLocalNames(parsed, ["pg"], "*");
  const pgPoolClasses = new Set([...pgPoolNamed, ...pgPoolDefault]);
  const pgObjects = new Set([...pgDefault, ...pgNamespace]);

  const postgresNames = new Set([
    ...getImportedLocalNames(parsed, ["postgres"], "default"),
    ...getImportedLocalNames(parsed, ["postgres"], "*"),
  ]);

  const knexNames = new Set([
    ...getImportedLocalNames(parsed, ["knex"], "default"),
    ...getImportedLocalNames(parsed, ["knex"], "*"),
    ...getImportedLocalNames(parsed, ["knex"], "knex"),
  ]);

  const mysql2Objs = new Set([
    ...getImportedLocalNames(parsed, ["mysql2"], "default"),
    ...getImportedLocalNames(parsed, ["mysql2"], "*"),
  ]);
  const mysql2CreatePool = getImportedLocalNames(parsed, ["mysql2"], "createPool");

  const ioredisClasses = new Set([
    ...getImportedLocalNames(parsed, ["ioredis"], "default"),
    ...getImportedLocalNames(parsed, ["ioredis"], "Redis"),
  ]);
  const ioredisNamespaces = getImportedLocalNames(parsed, ["ioredis"], "*");

  const redisObjs = new Set([
    ...getImportedLocalNames(parsed, ["redis"], "default"),
    ...getImportedLocalNames(parsed, ["redis"], "*"),
  ]);
  const redisCreators = new Set([
    ...getImportedLocalNames(parsed, ["redis"], "createClient"),
    ...getImportedLocalNames(parsed, ["redis"], "createCluster"),
  ]);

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

  const checkUnboundedProps = (
    obj: AstNode,
    keys: readonly string[],
    label: string,
  ): void => {
    if (hasSpreadElement(obj)) {
      return;
    }
    for (const key of keys) {
      const prop = getObjectProperty(obj, key);
      if (prop !== undefined && isUnboundedNumericValue(unwrapExpression(prop["value"]))) {
        report(
          prop,
          `${label} sets unbounded \`${key}\` value.`,
          `Set \`${key}\` to a finite positive number.`,
        );
      }
    }
  };

  walkAst(parsed.program, {
    enter(node, ancestors) {
      if (node.type !== "NewExpression" && node.type !== "CallExpression") {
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
      const root = chain[0] ?? "";
      const member = chain[1];

      // 1. pg / pg-pool: new Pool({...})
      const isPgPool =
        node.type === "NewExpression" &&
        ((chain.length === 1 && pgPoolClasses.has(root)) ||
          (chain.length === 2 && pgObjects.has(root) && member === "Pool"));
      if (isPgPool) {
        if (args.length === 0) {
          report(
            node,
            "`new Pool()` is missing explicit `max` and `connectionTimeoutMillis` bounds.",
            "Pass explicit finite bounds: `new Pool({ max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 })`.",
          );
        } else {
          const opts = resolveLocalObject(args[0], localObjects);
          if (opts !== undefined && !hasSpreadElement(opts)) {
            const missing: string[] = [];
            const maxProp = getObjectProperty(opts, "max");
            const connTimeoutProp = getObjectProperty(opts, "connectionTimeoutMillis");
            if (maxProp === undefined) {
              missing.push("`max`");
            }
            if (connTimeoutProp === undefined) {
              missing.push("`connectionTimeoutMillis`");
            }
            if (missing.length > 0) {
              report(
                node,
                `\`new Pool({...})\` is missing ${missing.join(" and ")}.`,
                "Specify finite positive `max` and `connectionTimeoutMillis` values in the pool options.",
              );
            }
            checkUnboundedProps(
              opts,
              ["max", "connectionTimeoutMillis", "idleTimeoutMillis"],
              "PostgreSQL pool",
            );
          }
        }
        if (!errorListeners.hasErrorListener(node, ancestors)) {
          report(
            node,
            'PostgreSQL pool (`new Pool(...)`) is missing an `.on("error", ...)` listener.',
            'Attach an error listener (e.g. `pool.on("error", (err) => logger.error(err))`) so idle client errors do not crash the process.',
          );
        }
        return;
      }

      // 2. postgres (postgres.js)
      if (node.type === "CallExpression" && chain.length === 1 && postgresNames.has(root)) {
        const opts =
          args.length >= 2 ? unwrapExpression(args[1]) : unwrapExpression(args[0]);
        if (opts !== undefined && opts.type === "ObjectExpression") {
          checkUnboundedProps(
            opts,
            [
              "max",
              "idle_timeout",
              "connect_timeout",
              "idleTimeoutMillis",
              "connectionTimeoutMillis",
              "connectTimeout",
            ],
            "PostgreSQL client",
          );
        }
        return;
      }

      // 3. knex
      if (node.type === "CallExpression" && chain.length === 1 && knexNames.has(root)) {
        const cfg = unwrapExpression(args[0]);
        if (cfg !== undefined && cfg.type === "ObjectExpression" && !hasSpreadElement(cfg)) {
          const poolProp = getObjectProperty(cfg, "pool");
          const poolObj = poolProp !== undefined ? unwrapExpression(poolProp["value"]) : undefined;
          if (poolObj !== undefined && poolObj.type === "ObjectExpression") {
            checkUnboundedProps(
              poolObj,
              [
                "max",
                "idleTimeoutMillis",
                "acquireTimeoutMillis",
                "createTimeoutMillis",
                "connectionTimeoutMillis",
              ],
              "Knex pool",
            );
          }
          const connProp = getObjectProperty(cfg, "connection");
          const connObj = connProp !== undefined ? unwrapExpression(connProp["value"]) : undefined;
          if (connObj !== undefined && connObj.type === "ObjectExpression") {
            checkUnboundedProps(
              connObj,
              ["connectionTimeoutMillis", "connectTimeout"],
              "Knex connection",
            );
          }
        }
        return;
      }

      // 4. mysql2
      const isMysqlPool =
        node.type === "CallExpression" &&
        ((chain.length === 1 && mysql2CreatePool.has(root)) ||
          (chain.length === 2 && mysql2Objs.has(root) && member === "createPool"));
      if (isMysqlPool && args.length >= 1) {
        const opts = unwrapExpression(args[0]);
        if (opts !== undefined && opts.type === "ObjectExpression") {
          checkUnboundedProps(
            opts,
            ["connectionLimit", "connectTimeout", "idleTimeout"],
            "MySQL pool",
          );
        }
        return;
      }

      // 5. ioredis
      const isIoredis =
        node.type === "NewExpression" &&
        ((chain.length === 1 && ioredisClasses.has(root)) ||
          (chain.length === 2 && ioredisNamespaces.has(root) && member === "Redis"));
      if (isIoredis) {
        let optsObj: AstNode | undefined;
        for (const arg of args) {
          const resolved = resolveLocalObject(arg, localObjects);
          if (resolved !== undefined) {
            optsObj = resolved;
            break;
          }
        }

        if (optsObj === undefined) {
          if (args.length === 0 || !args.some((arg) => looksLikeOptionsArg(arg))) {
            report(
              node,
              hasBullmq
                ? "`new Redis(...)` is missing explicit `connectTimeout`."
                : "`new Redis(...)` is missing explicit `connectTimeout` and `commandTimeout`.",
              hasBullmq
                ? "Pass options with a finite positive `connectTimeout` (e.g. `{ connectTimeout: 5000 }`)."
                : "Pass options with finite positive `connectTimeout` and `commandTimeout` (e.g. `{ connectTimeout: 5000, commandTimeout: 5000 }`).",
            );
          }
        } else if (!hasSpreadElement(optsObj)) {
          const connectTimeoutProp = getObjectProperty(optsObj, "connectTimeout");
          const commandTimeoutProp = getObjectProperty(optsObj, "commandTimeout");
          const retriesProp = getObjectProperty(optsObj, "maxRetriesPerRequest");
          const retriesVal =
            retriesProp !== undefined ? unwrapExpression(retriesProp["value"]) : undefined;
          const isMaxRetriesNull =
            retriesVal !== undefined &&
            retriesVal.type === "Literal" &&
            retriesVal["value"] === null;
          const readyCheckProp = getObjectProperty(optsObj, "enableReadyCheck");
          const readyCheckVal =
            readyCheckProp !== undefined ? unwrapExpression(readyCheckProp["value"]) : undefined;
          const hasEnableReadyCheckFalse =
            readyCheckVal !== undefined &&
            readyCheckVal.type === "Literal" &&
            readyCheckVal["value"] === false;
          const isBullmqConnection = hasBullmq || isMaxRetriesNull;

          const missing: string[] = [];
          if (connectTimeoutProp === undefined) {
            missing.push("`connectTimeout`");
          }
          if (!isBullmqConnection && commandTimeoutProp === undefined) {
            missing.push("`commandTimeout`");
          }
          if (missing.length > 0) {
            report(
              node,
              `\`new Redis({...})\` is missing ${missing.join(" and ")}.`,
              isBullmqConnection
                ? "Specify a finite positive `connectTimeout` (e.g. `{ connectTimeout: 5000 }`)."
                : "Specify finite positive `connectTimeout` and `commandTimeout` values (e.g. `{ connectTimeout: 5000, commandTimeout: 5000 }`).",
            );
          }

          checkUnboundedProps(optsObj, ["connectTimeout"], "Redis client");

          if (commandTimeoutProp !== undefined) {
            const cmdVal = unwrapExpression(commandTimeoutProp["value"]);
            const isBadCmdTimeout = isBullmqConnection
              ? isExplicitlyInvalidNumericOrNull(cmdVal)
              : isUnboundedNumericValue(cmdVal);
            if (isBadCmdTimeout) {
              report(
                commandTimeoutProp,
                "Redis client sets unbounded `commandTimeout` value.",
                "Set `commandTimeout` to a finite positive number of milliseconds (e.g. `commandTimeout: 5000`).",
              );
            }
          }

          if (retriesProp !== undefined) {
            const num = getNumericLiteralValue(retriesVal);
            if (num !== undefined && !Number.isFinite(num)) {
              report(
                retriesProp,
                "Redis client sets unbounded `maxRetriesPerRequest: Infinity`.",
                "Set `maxRetriesPerRequest` to a finite positive integer (e.g. `3`).",
              );
            } else if (!hasBullmq && !hasEnableReadyCheckFalse && isMaxRetriesNull) {
              report(
                retriesProp,
                "Redis client sets `maxRetriesPerRequest: null` without `bullmq` imported in this file.",
                "Set `maxRetriesPerRequest` to a finite integer (e.g. `3`), or import `bullmq` (or set `enableReadyCheck: false` in a dedicated BullMQ queue factory) if this connection backs a BullMQ Worker.",
              );
            }
          }
        }

        if (!errorListeners.hasErrorListener(node, ancestors)) {
          report(
            node,
            'Redis client (`new Redis(...)`) is missing an `.on("error", ...)` listener.',
            'Attach an error listener (e.g. `redis.on("error", (err) => logger.error(err))`) to prevent unhandled error crashes.',
          );
        }
        return;
      }

      // 6. redis (node-redis)
      const isNodeRedis =
        node.type === "CallExpression" &&
        ((chain.length === 1 && redisCreators.has(root)) ||
          (chain.length === 2 &&
            redisObjs.has(root) &&
            (member === "createClient" || member === "createCluster")));
      if (isNodeRedis) {
        const calleeLabel = chain.join(".");
        if (args.length === 0) {
          report(
            node,
            `\`${calleeLabel}()\` is missing explicit \`connectTimeout\`.`,
            `Pass \`{ socket: { connectTimeout: 5000 } }\` to \`${calleeLabel}(...)\`.`,
          );
        } else {
          const opts = resolveLocalObject(args[0], localObjects);
          if (opts !== undefined && !hasSpreadElement(opts)) {
            checkUnboundedProps(opts, ["connectTimeout", "commandTimeout"], "Redis client");
            const topConnectTimeout = getObjectProperty(opts, "connectTimeout");
            const socketProp = getObjectProperty(opts, "socket");
            const socketObj =
              socketProp !== undefined
                ? resolveLocalObject(socketProp["value"], localObjects)
                : undefined;
            if (socketObj !== undefined) {
              checkUnboundedProps(socketObj, ["connectTimeout"], "Redis socket");
            }
            const defaultsProp = getObjectProperty(opts, "defaults");
            const defaultsObj =
              defaultsProp !== undefined
                ? resolveLocalObject(defaultsProp["value"], localObjects)
                : undefined;
            const defaultsSocketProp =
              defaultsObj !== undefined ? getObjectProperty(defaultsObj, "socket") : undefined;
            const defaultsSocketObj =
              defaultsSocketProp !== undefined
                ? resolveLocalObject(defaultsSocketProp["value"], localObjects)
                : undefined;
            if (defaultsSocketObj !== undefined) {
              checkUnboundedProps(defaultsSocketObj, ["connectTimeout"], "Redis cluster socket");
            }

            const hasTopConnectTimeout = topConnectTimeout !== undefined;
            const hasSocketConnectTimeout =
              socketObj !== undefined &&
              (hasSpreadElement(socketObj) ||
                getObjectProperty(socketObj, "connectTimeout") !== undefined);
            const hasOpaqueSocket =
              socketProp !== undefined &&
              socketObj === undefined &&
              !isUnboundedNumericValue(unwrapExpression(socketProp["value"]));
            const hasDefaultsSocketConnectTimeout =
              defaultsSocketObj !== undefined &&
              (hasSpreadElement(defaultsSocketObj) ||
                getObjectProperty(defaultsSocketObj, "connectTimeout") !== undefined);
            const hasOpaqueDefaults =
              defaultsProp !== undefined &&
              defaultsObj === undefined &&
              !isUnboundedNumericValue(unwrapExpression(defaultsProp["value"]));

            if (
              !hasTopConnectTimeout &&
              !hasSocketConnectTimeout &&
              !hasOpaqueSocket &&
              !hasDefaultsSocketConnectTimeout &&
              !hasOpaqueDefaults
            ) {
              report(
                node,
                `\`${calleeLabel}({...})\` is missing \`connectTimeout\` (or \`socket.connectTimeout\`).`,
                "Specify a finite positive `connectTimeout`, e.g. `{ socket: { connectTimeout: 5000 } }`.",
              );
            }
          }
        }

        if (!errorListeners.hasErrorListener(node, ancestors)) {
          report(
            node,
            `Redis client (\`${calleeLabel}(...)\`) is missing an \`.on("error", ...)\` listener.`,
            'Attach an error listener (e.g. `client.on("error", (err) => logger.error(err))`) to prevent unhandled error crashes.',
          );
        }
      }
    },
  });

  return violations;
}

export const relPoolBoundsRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Require bounded DB and Redis connection pool settings",
  description:
    'Flags missing or unbounded pool/timeout configuration (`max`, `connectionTimeoutMillis`, `idleTimeoutMillis`, `connectTimeout`, `commandTimeout`, `maxRetriesPerRequest`) and missing `.on("error", ...)` listeners for `pg`, `pg-pool`, `postgres`, `knex`, `mysql2`, `ioredis`, and `redis`. Exempts `maxRetriesPerRequest: null` when `bullmq` is imported in the same file or `enableReadyCheck: false` is set for a BullMQ queue factory, and exempts `commandTimeout` on BullMQ Redis connections (`bullmq` imported or `maxRetriesPerRequest: null`).',
  remediation: REL_002_REMEDIATION,
  configKeys: ["tiers.static", "rules.REL-002", "ignore"],
  examples: {
    bad: [
      'import { Pool } from "pg";',
      'import Redis from "ioredis";',
      "const pool = new Pool({ connectionString: process.env.DATABASE_URL });",
      "const pool2 = new Pool({ max: 0, connectionTimeoutMillis: 0 });",
      "const redis = new Redis(process.env.REDIS_URL!);",
    ].join("\n"),
    good: [
      'import { Pool } from "pg";',
      'import Redis from "ioredis";',
      "const pool = new Pool({ max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });",
      'pool.on("error", (err) => console.error(err));',
      "const redis = new Redis(process.env.REDIS_URL!, { connectTimeout: 5000, commandTimeout: 5000 });",
      'redis.on("error", (err) => console.error(err));',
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
