import { existsSync } from "node:fs";
import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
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

const RULE_CODE = "REL-004";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const QUEUE_PACKAGES = ["bullmq", "pg-boss"] as const;

export const REL_004_REMEDIATION =
  "Bound queue retries, backoff, retention, and worker concurrency: for BullMQ set finite `attempts`, `backoff` (when `attempts > 1`), do not set both `removeOnComplete: false` and `removeOnFail: false`, and set `Worker` `concurrency`. For pg-boss bound `retryLimit`, configure `retryBackoff`/`retryDelay`, and pass `batchSize`/`teamSize`/`localConcurrency` to `work()`.";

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
  const queueDefaultOpts = new Map<string, AstNode>();
  const queueVars = new Set<string>();
  const queueVarsWithAdd = new Set<string>();
  const queueNewNodes = new Map<string, AstNode>();
  const queueNewNodesAnonymous: AstNode[] = [];
  const fileFallbackDefaults = objectDecls.get("defaultJobOptions");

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

    if (removeCompleteProp !== undefined && removeFailProp !== undefined) {
      const compVal = getBooleanLiteralValue(removeCompleteProp["value"]);
      const failVal = getBooleanLiteralValue(removeFailProp["value"]);
      if (compVal === false && failVal === false) {
        report(
          node,
          `${label} sets both \`removeOnComplete: false\` and \`removeOnFail: false\`, causing unbounded Redis growth.`,
          "Bound retention with a count/age object or `true` for at least `removeOnComplete` or `removeOnFail`.",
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
          if (chain !== undefined && chain.length === 1 && queueClasses.has(chain[0] ?? "")) {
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
    enter(node) {
      if (node.type === "NewExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain === undefined || chain.length !== 1) {
          return;
        }
        const name = chain[0] ?? "";
        const args = node["arguments"];
        if (!Array.isArray(args)) {
          return;
        }

        // new Queue(...)
        if (queueClasses.has(name)) {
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
        if (workerClasses.has(name)) {
          if (args.length < 3) {
            report(
              node,
              "BullMQ `Worker` is missing explicit `concurrency` option.",
              "Pass `{ concurrency: <positive integer> }` as the third argument to `new Worker(...)`.",
            );
            return;
          }
          const workerOpts = unwrapExpression(args[2]);
          if (workerOpts === undefined || workerOpts.type !== "ObjectExpression") {
            return;
          }
          if (hasSpreadElement(workerOpts)) {
            return;
          }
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
    "Import-gated for `bullmq` and `pg-boss`: flags missing/unbounded job retry `attempts`, missing `backoff` (when `attempts > 1` and `queues.requireBackoff !== false`), simultaneous `removeOnComplete: false` and `removeOnFail: false`, `Worker` missing `concurrency`, and pg-boss unbounded retries or missing `work()` batch/team bounds. Respects `defaultJobOptions` in the same file.",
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
      "    removeOnFail: 100,",
      "  },",
      "});",
      'const w = new Worker("emails", async (job) => {}, { concurrency: 5 });',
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
