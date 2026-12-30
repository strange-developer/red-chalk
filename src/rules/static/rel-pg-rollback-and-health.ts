import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getObjectProperty,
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

const RULE_CODE = "REL-006";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const PG_PACKAGES = ["pg", "pg-pool"] as const;

const ROLLBACK_SQL_PATTERN =
  /^\s*ROLLBACK(?:\s+(?:WORK|TRANSACTION))?\s*;?\s*$/i;

const ROUTE_REG_METHODS = new Set(["get", "all", "head"]);

const LIVENESS_ROUTE_PATTERN =
  /^(?:\/api(?:\/v\d+)?)?\/(?:health|healthz|livez)$/i;

const NEXT_LIVENESS_FILE_PATTERN =
  /(?:^|\/)(?:health|healthz|livez)\/route\.(?:ts|js|mts|mjs)$/i;

const DIRECT_DEP_METHODS = new Set([
  "query",
  "execute",
  "ping",
  "$queryRaw",
  "$executeRaw",
  "$queryRawUnsafe",
  "$executeRawUnsafe",
]);

const CONNECT_DEP_ROOTS = new Set([
  "pool",
  "pg",
  "pgpool",
  "db",
  "database",
  "client",
  "pgclient",
  "redis",
  "redisclient",
  "cache",
  "prisma",
  "mongoose",
  "mongo",
  "mongoclient",
  "knex",
]);

const SELECT_DEP_ROOTS = new Set([
  "db",
  "database",
  "drizzle",
  "knex",
  "tx",
]);

export const REL_006_REMEDIATION =
  "On `pg` transaction rollback failure, destroy the client via `client.release(rollbackError)` or `client.release(rollbackFailed)` instead of 0-arg `client.release()`. Keep liveness endpoints (`/health`, `/healthz`, `/livez`) free of database/Redis queries and pings—move dependency checks to a readiness endpoint (`/ready`, `/readyz`, `/readiness`).";

function hasPgRollbackCandidate(parsed: ParsedFile): boolean {
  if (hasRuntimeImport(parsed, PG_PACKAGES)) {
    return true;
  }
  const src = parsed.source;
  return (
    src.includes(".connect(") &&
    /rollback/i.test(src) &&
    src.includes(".release(")
  );
}

function getSqlStringFromQueryArg(argNode: unknown): string | undefined {
  const direct = getStringLiteralValue(argNode);
  if (direct !== undefined) {
    return direct;
  }
  const expr = unwrapExpression(argNode);
  if (expr !== undefined && expr.type === "ObjectExpression") {
    const textProp = getObjectProperty(expr, "text");
    if (textProp !== undefined) {
      return getStringLiteralValue(textProp["value"]);
    }
  }
  return undefined;
}

function isRollbackQueryCall(node: AstNode, clientName: string): boolean {
  if (node.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(node["callee"]);
  if (
    chain === undefined ||
    chain.length !== 2 ||
    chain[0] !== clientName ||
    chain[1] !== "query"
  ) {
    return false;
  }
  const args = node["arguments"];
  if (!Array.isArray(args) || args.length === 0) {
    return false;
  }
  const sqlText = getSqlStringFromQueryArg(args[0]);
  return sqlText !== undefined && ROLLBACK_SQL_PATTERN.test(sqlText);
}

function isAlwaysFalsyLiteralArg(argNode: unknown): boolean {
  const expr = unwrapExpression(argNode);
  if (expr === undefined) {
    return true;
  }
  if (expr.type === "Literal") {
    const val = expr["value"];
    return val === false || val === null || val === 0 || val === "";
  }
  if (expr.type === "Identifier" && expr["name"] === "undefined") {
    return true;
  }
  if (expr.type === "UnaryExpression" && expr["operator"] === "void") {
    return true;
  }
  return false;
}

function getClientReleaseCalls(
  root: AstNode,
  clientName: string,
): {
  readonly destroyCalls: readonly AstNode[];
  readonly unsafeCalls: readonly AstNode[];
} {
  const destroyCalls: AstNode[] = [];
  const unsafeCalls: AstNode[] = [];

  walkAst(root, {
    enter(node) {
      if (node !== root && isFunctionNode(node)) {
        return false;
      }
      if (node.type !== "CallExpression") {
        return;
      }
      const chain = getMemberChain(node["callee"]);
      if (
        chain === undefined ||
        chain.length !== 2 ||
        chain[0] !== clientName ||
        chain[1] !== "release"
      ) {
        return;
      }
      const args = Array.isArray(node["arguments"]) ? node["arguments"] : [];
      if (args.length === 0 || isAlwaysFalsyLiteralArg(args[0])) {
        unsafeCalls.push(node);
      } else {
        destroyCalls.push(node);
      }
    },
  });

  return { destroyCalls, unsafeCalls };
}

function containsRollbackQuery(root: AstNode, clientName: string): boolean {
  let found = false;
  walkAst(root, {
    enter(node) {
      if (found) {
        return false;
      }
      if (node !== root && isFunctionNode(node)) {
        return false;
      }
      if (isRollbackQueryCall(node, clientName)) {
        found = true;
        return false;
      }
    },
  });
  return found;
}

function isConnectCallExpr(node: unknown): boolean {
  let expr = unwrapExpression(node);
  if (expr !== undefined && expr.type === "AwaitExpression") {
    expr = unwrapExpression(expr["argument"]);
  }
  if (expr === undefined || expr.type !== "CallExpression") {
    return false;
  }
  const chain = getMemberChain(expr["callee"]);
  if (chain === undefined || chain.length < 2) {
    return false;
  }
  return chain[chain.length - 1] === "connect";
}

function collectConnectedClientsInScope(scopeNode: AstNode): ReadonlySet<string> {
  const clients = new Set<string>();
  walkAst(scopeNode, {
    enter(node) {
      if (node !== scopeNode && isFunctionNode(node)) {
        return false;
      }
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          isConnectCallExpr(node["init"])
        ) {
          clients.add(id["name"]);
        }
      } else if (node.type === "AssignmentExpression") {
        const left = node["left"];
        if (
          isAstNode(left) &&
          left.type === "Identifier" &&
          typeof left["name"] === "string" &&
          isConnectCallExpr(node["right"])
        ) {
          clients.add(left["name"]);
        }
      }
    },
  });
  return clients;
}

function blockAlwaysExits(blockNode: AstNode): boolean {
  const body = blockNode["body"];
  if (!Array.isArray(body) || body.length === 0) {
    return false;
  }
  for (const stmt of body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    if (stmt.type === "ThrowStatement" || stmt.type === "ReturnStatement") {
      return true;
    }
  }
  return false;
}

function checkPgRollbackInScope(
  scopeNode: AstNode,
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  flaggedOffsets: Set<number>,
  violations: Violation[],
): void {
  const clientNames = collectConnectedClientsInScope(scopeNode);
  if (clientNames.size === 0) {
    return;
  }

  const pushReleaseViolation = (releaseCall: AstNode, clientName: string) => {
    const offset = typeof releaseCall.start === "number" ? releaseCall.start : 0;
    if (flaggedOffsets.has(offset)) {
      return;
    }
    flaggedOffsets.add(offset);
    const line = lineNumberFromOffset(parsed.lineStarts, offset);
    violations.push({
      code: RULE_CODE,
      severity,
      file: relPath,
      line,
      message: `\`${clientName}.release()\` is called without a destroy/error argument after a \`ROLLBACK\` path that may fail, risking returning a poisoned transaction client to the pool.`,
      fix: `Track rollback failure (e.g. \`let rollbackFailed = false;\`) and call \`${clientName}.release(rollbackFailed)\` in \`finally\`, or call \`${clientName}.release(rollbackErr)\` inside the rollback \`catch\` block.`,
      docsUrl: DOCS_URL,
    });
  };

  walkAst(scopeNode, {
    enter(node) {
      if (node !== scopeNode && isFunctionNode(node)) {
        return false;
      }
      if (node.type !== "TryStatement") {
        return;
      }

      const handler = node["handler"];
      if (!isAstNode(handler) || !isAstNode(handler["body"])) {
        return;
      }
      const catchBody = handler["body"];
      const finalizer = isAstNode(node["finalizer"])
        ? node["finalizer"]
        : undefined;

      for (const clientName of clientNames) {
        if (!containsRollbackQuery(catchBody, clientName)) {
          continue;
        }

        // Find nested try/catch wrapping ROLLBACK inside the outer catch block.
        let nestedRollbackCatchDestroys = false;
        const nestedRollbackTryNodes: AstNode[] = [];
        walkAst(catchBody, {
          enter(inner) {
            if (inner !== catchBody && isFunctionNode(inner)) {
              return false;
            }
            if (inner.type !== "TryStatement") {
              return;
            }
            const innerBlock = inner["block"];
            const innerHandler = inner["handler"];
            if (
              isAstNode(innerBlock) &&
              containsRollbackQuery(innerBlock, clientName)
            ) {
              nestedRollbackTryNodes.push(inner);
              if (isAstNode(innerHandler) && isAstNode(innerHandler["body"])) {
                const { destroyCalls, unsafeCalls } = getClientReleaseCalls(
                  innerHandler["body"],
                  clientName,
                );
                if (destroyCalls.length > 0) {
                  nestedRollbackCatchDestroys = true;
                } else {
                  for (const unsafeCall of unsafeCalls) {
                    pushReleaseViolation(unsafeCall, clientName);
                  }
                }
              }
            }
          },
        });

        // Case 1: Outer try/catch/finally where finally calls client.release() with 0 args.
        if (finalizer !== undefined) {
          let finalizerEndsPool = false;
          walkAst(finalizer, {
            enter(inner) {
              if (inner.type === "CallExpression") {
                const chain = getMemberChain(inner["callee"]);
                if (
                  chain !== undefined &&
                  chain.length >= 2 &&
                  chain[chain.length - 1] === "end" &&
                  chain[chain.length - 2] !== clientName
                ) {
                  finalizerEndsPool = true;
                  return false;
                }
              }
            },
          });
          if (finalizerEndsPool) {
            continue;
          }
          const { destroyCalls, unsafeCalls } = getClientReleaseCalls(
            finalizer,
            clientName,
          );
          if (
            unsafeCalls.length > 0 &&
            destroyCalls.length === 0 &&
            !nestedRollbackCatchDestroys
          ) {
            for (const unsafeCall of unsafeCalls) {
              pushReleaseViolation(unsafeCall, clientName);
            }
          }
          continue;
        }

        // Case 2: No outer finally; nested try { ROLLBACK } catch { ... } falls through
        // to an unguarded client.release() in the outer catch block.
        if (
          nestedRollbackTryNodes.length > 0 &&
          !nestedRollbackCatchDestroys
        ) {
          const catchStmts = catchBody["body"];
          if (Array.isArray(catchStmts)) {
            let sawFallingThroughNestedRollback = false;
            for (const stmt of catchStmts) {
              if (!isAstNode(stmt)) {
                continue;
              }
              if (nestedRollbackTryNodes.includes(stmt)) {
                const innerHandler = stmt["handler"];
                const innerCatchBody =
                  isAstNode(innerHandler) && isAstNode(innerHandler["body"])
                    ? innerHandler["body"]
                    : undefined;
                if (
                  innerCatchBody !== undefined &&
                  !blockAlwaysExits(innerCatchBody)
                ) {
                  sawFallingThroughNestedRollback = true;
                }
                continue;
              }
              if (sawFallingThroughNestedRollback) {
                const { destroyCalls, unsafeCalls } = getClientReleaseCalls(
                  stmt,
                  clientName,
                );
                if (destroyCalls.length > 0) {
                  break;
                }
                for (const unsafeCall of unsafeCalls) {
                  pushReleaseViolation(unsafeCall, clientName);
                }
              }
            }
          }
        }
      }
    },
  });
}

function checkPgRollbackPoisoning(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  if (!hasPgRollbackCandidate(parsed)) {
    return [];
  }

  const violations: Violation[] = [];
  const flaggedOffsets = new Set<number>();

  // Check top-level scope as well as every function scope.
  if (isAstNode(parsed.program)) {
    checkPgRollbackInScope(
      parsed.program,
      parsed,
      relPath,
      severity,
      flaggedOffsets,
      violations,
    );
  }

  walkAst(parsed.program, {
    enter(node) {
      if (isFunctionNode(node)) {
        checkPgRollbackInScope(
          node,
          parsed,
          relPath,
          severity,
          flaggedOffsets,
          violations,
        );
      }
    },
  });

  return violations;
}

function normalizeRoutePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return "/";
  }
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const collapsed = withLeading.replace(/\/+/g, "/");
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
}

function joinRoutePaths(prefix: string, suffix: string): string {
  const cleanPrefix = prefix.trim().replace(/^\/+|\/+$/g, "");
  const cleanSuffix = suffix.trim().replace(/^\/+|\/+$/g, "");
  if (cleanPrefix.length === 0 && cleanSuffix.length === 0) {
    return "/";
  }
  if (cleanPrefix.length === 0) {
    return `/${cleanSuffix}`;
  }
  if (cleanSuffix.length === 0) {
    return `/${cleanPrefix}`;
  }
  return `/${cleanPrefix}/${cleanSuffix}`;
}

function isLivenessRoutePath(routePath: string): boolean {
  const normalized = normalizeRoutePath(routePath);
  return LIVENESS_ROUTE_PATTERN.test(normalized);
}

function getDecoratorInfo(
  decoratorNode: unknown,
): { readonly name: string; readonly firstStringArg?: string } | undefined {
  if (!isAstNode(decoratorNode) || decoratorNode.type !== "Decorator") {
    return undefined;
  }
  const expr = unwrapExpression(decoratorNode["expression"]);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    return { name: expr["name"] };
  }
  if (expr.type === "CallExpression") {
    const chain = getMemberChain(expr["callee"]);
    const name = chain !== undefined ? chain[chain.length - 1] : undefined;
    if (name === undefined) {
      return undefined;
    }
    const args = expr["arguments"];
    let firstStringArg: string | undefined;
    if (Array.isArray(args) && args.length > 0) {
      const first = args[0];
      firstStringArg = getStringLiteralValue(first);
      if (firstStringArg === undefined) {
        const firstExpr = unwrapExpression(first);
        if (firstExpr !== undefined && firstExpr.type === "ObjectExpression") {
          const pathProp = getObjectProperty(firstExpr, "path");
          if (pathProp !== undefined) {
            firstStringArg = getStringLiteralValue(pathProp["value"]);
          }
        }
      }
    }
    return firstStringArg !== undefined ? { name, firstStringArg } : { name };
  }
  return undefined;
}

function collectNamedLocalFunctions(
  parsed: ParsedFile,
): ReadonlyMap<string, AstNode> {
  const fns = new Map<string, AstNode>();
  walkAst(parsed.program, {
    enter(node) {
      if (node.type === "FunctionDeclaration") {
        const id = node["id"];
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string"
        ) {
          fns.set(id["name"], node);
        }
      } else if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          isFunctionNode(init)
        ) {
          fns.set(id["name"], init);
        }
      }
    },
  });
  return fns;
}

function getDbOrRedisDependencyLabel(node: AstNode): string | undefined {
  if (node.type === "TaggedTemplateExpression") {
    const chain = getMemberChain(node["tag"]);
    if (chain !== undefined && chain.length >= 2) {
      const last = chain[chain.length - 1];
      if (last === "$queryRaw" || last === "$executeRaw") {
        return chain.join(".");
      }
    }
    return undefined;
  }

  if (node.type !== "CallExpression") {
    return undefined;
  }

  const callee = unwrapExpression(node["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return undefined;
  }

  const propName =
    callee["computed"] === true
      ? getStringLiteralValue(callee["property"])
      : getPropertyName(callee["property"]);
  if (propName === undefined) {
    return undefined;
  }

  const chain = getMemberChain(callee);
  const display = chain !== undefined ? chain.join(".") : `*.${propName}`;

  if (DIRECT_DEP_METHODS.has(propName)) {
    if (propName === "query" && chain !== undefined && chain.length >= 2) {
      const receiver = (chain[chain.length - 2] ?? "").toLowerCase();
      if (
        receiver === "req" ||
        receiver === "request" ||
        receiver === "url" ||
        receiver === "searchparams"
      ) {
        return undefined;
      }
    }
    return display;
  }

  if (propName === "connect" && chain !== undefined && chain.length >= 2) {
    const objName = (chain[chain.length - 2] ?? "").toLowerCase();
    if (CONNECT_DEP_ROOTS.has(objName)) {
      return display;
    }
  }

  if (propName === "select" && chain !== undefined && chain.length >= 2) {
    const objName = (chain[chain.length - 2] ?? "").toLowerCase();
    if (SELECT_DEP_ROOTS.has(objName)) {
      return display;
    }
  }

  return undefined;
}

function scanLivenessHandlerForDependencies(
  handlerNode: AstNode,
  routeLabel: string,
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
  flaggedOffsets: Set<number>,
  violations: Violation[],
): void {
  walkAst(handlerNode, {
    enter(node) {
      const depLabel = getDbOrRedisDependencyLabel(node);
      if (depLabel === undefined) {
        return;
      }
      const offset = typeof node.start === "number" ? node.start : 0;
      if (flaggedOffsets.has(offset)) {
        return;
      }
      flaggedOffsets.add(offset);
      const line = lineNumberFromOffset(parsed.lineStarts, offset);
      violations.push({
        code: RULE_CODE,
        severity,
        file: relPath,
        line,
        message: `Liveness probe \`${routeLabel}\` directly invokes external dependency check \`${depLabel}\`.`,
        fix: `Remove \`${depLabel}\` from the liveness handler \`${routeLabel}\` so liveness only checks process responsiveness, and move database/Redis checks to a readiness endpoint (\`/ready\` or \`/readyz\`).`,
        docsUrl: DOCS_URL,
      });
    },
  });
}

function checkLivenessHealthIsolation(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  const flaggedOffsets = new Set<number>();
  const namedFunctions = collectNamedLocalFunctions(parsed);

  const inspectHandlerArg = (argNode: unknown, routeLabel: string) => {
    const expr = unwrapExpression(argNode);
    if (expr === undefined) {
      return;
    }
    if (isFunctionNode(expr)) {
      scanLivenessHandlerForDependencies(
        expr,
        routeLabel,
        parsed,
        relPath,
        severity,
        flaggedOffsets,
        violations,
      );
      return;
    }
    if (expr.type === "Identifier" && typeof expr["name"] === "string") {
      const target = namedFunctions.get(expr["name"]);
      if (target !== undefined) {
        scanLivenessHandlerForDependencies(
          target,
          routeLabel,
          parsed,
          relPath,
          severity,
          flaggedOffsets,
          violations,
        );
      }
    }
  };

  // 1. Next.js App Router liveness route file (`.../health/route.ts`, `.../healthz/route.ts`, `.../livez/route.ts`)
  const posixRel = toPosixPath(relPath);
  if (NEXT_LIVENESS_FILE_PATTERN.test(posixRel)) {
    const exportedGetNames = new Set<string>();
    for (const stmt of parsed.program.body) {
      if (!isAstNode(stmt) || stmt.type !== "ExportNamedDeclaration") {
        continue;
      }
      const decl = stmt["declaration"];
      if (isAstNode(decl)) {
        if (decl.type === "FunctionDeclaration") {
          const id = decl["id"];
          if (isAstNode(id) && id.type === "Identifier" && id["name"] === "GET") {
            scanLivenessHandlerForDependencies(
              decl,
              posixRel,
              parsed,
              relPath,
              severity,
              flaggedOffsets,
              violations,
            );
          }
        } else if (decl.type === "VariableDeclaration") {
          const declarations = decl["declarations"];
          if (Array.isArray(declarations)) {
            for (const item of declarations) {
              if (!isAstNode(item) || item.type !== "VariableDeclarator") {
                continue;
              }
              const id = item["id"];
              if (isAstNode(id) && id.type === "Identifier" && id["name"] === "GET") {
                inspectHandlerArg(item["init"], posixRel);
              }
            }
          }
        }
      }
      const specifiers = stmt["specifiers"];
      if (Array.isArray(specifiers)) {
        for (const spec of specifiers) {
          if (!isAstNode(spec) || spec.type !== "ExportSpecifier") {
            continue;
          }
          const exportedName = getPropertyName(spec["exported"]);
          const localName = getPropertyName(spec["local"]);
          if (exportedName === "GET" && localName !== undefined) {
            exportedGetNames.add(localName);
          }
        }
      }
    }
    for (const localName of exportedGetNames) {
      const target = namedFunctions.get(localName);
      if (target !== undefined) {
        scanLivenessHandlerForDependencies(
          target,
          posixRel,
          parsed,
          relPath,
          severity,
          flaggedOffsets,
          violations,
        );
      }
    }
  }

  // 2. Express / Fastify / Hono route registrations & NestJS @Controller/@Get methods
  walkAst(parsed.program, {
    enter(node) {
      // Express / Fastify / Hono: app.get("/health", handler), fastify.route({ url: "/health", handler })
      if (node.type === "CallExpression") {
        const callee = unwrapExpression(node["callee"]);
        if (callee !== undefined && callee.type === "MemberExpression") {
          const methodName =
            callee["computed"] === true
              ? getStringLiteralValue(callee["property"])
              : getPropertyName(callee["property"]);
          const args = Array.isArray(node["arguments"])
            ? node["arguments"]
            : [];

          if (
            methodName !== undefined &&
            ROUTE_REG_METHODS.has(methodName) &&
            args.length >= 2
          ) {
            const routePath = getStringLiteralValue(args[0]);
            if (routePath !== undefined && isLivenessRoutePath(routePath)) {
              const normalized = normalizeRoutePath(routePath);
              for (let i = 1; i < args.length; i += 1) {
                inspectHandlerArg(args[i], normalized);
              }
            }
          } else if (methodName === "route" && args.length >= 1) {
            const opts = unwrapExpression(args[0]);
            if (opts !== undefined && opts.type === "ObjectExpression") {
              const urlProp =
                getObjectProperty(opts, "url") ??
                getObjectProperty(opts, "path");
              const handlerProp = getObjectProperty(opts, "handler");
              const routePath =
                urlProp !== undefined
                  ? getStringLiteralValue(urlProp["value"])
                  : undefined;
              if (
                routePath !== undefined &&
                isLivenessRoutePath(routePath) &&
                handlerProp !== undefined
              ) {
                inspectHandlerArg(
                  handlerProp["value"],
                  normalizeRoutePath(routePath),
                );
              }
            }
          }
        }
        return;
      }

      // NestJS: @Controller("health") + @Get() or @Get("healthz")
      if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        let controllerPrefix = "";
        const classDecorators = node["decorators"];
        if (Array.isArray(classDecorators)) {
          for (const dec of classDecorators) {
            const info = getDecoratorInfo(dec);
            if (info?.name === "Controller") {
              controllerPrefix = info.firstStringArg ?? "";
            }
          }
        }

        const classBody = node["body"];
        const members =
          isAstNode(classBody) && Array.isArray(classBody["body"])
            ? classBody["body"]
            : [];
        for (const member of members) {
          if (!isAstNode(member) || member.type !== "MethodDefinition") {
            continue;
          }
          const methodDecorators = member["decorators"];
          if (!Array.isArray(methodDecorators)) {
            continue;
          }
          for (const dec of methodDecorators) {
            const info = getDecoratorInfo(dec);
            if (info?.name !== "Get" && info?.name !== "All") {
              continue;
            }
            const fullPath = joinRoutePaths(
              controllerPrefix,
              info.firstStringArg ?? "",
            );
            if (isLivenessRoutePath(fullPath)) {
              const fnNode = unwrapExpression(member["value"]);
              if (fnNode !== undefined && isFunctionNode(fnNode)) {
                scanLivenessHandlerForDependencies(
                  fnNode,
                  fullPath,
                  parsed,
                  relPath,
                  severity,
                  flaggedOffsets,
                  violations,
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

function checkParsedFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [
    ...checkPgRollbackPoisoning(parsed, relPath, severity),
    ...checkLivenessHealthIsolation(parsed, relPath, severity),
  ];
  violations.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return violations;
}

export const relPgRollbackAndHealthRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Prevent `pg` rollback client poisoning and isolate liveness probes",
  description:
    "Flags `pg` transaction handlers that release a client with 0 arguments when `ROLLBACK` can fail (poisoning the pool with an aborted transaction) and flags liveness endpoints (`/health`, `/healthz`, `/livez`) that directly invoke database or Redis queries/pings.",
  remediation: REL_006_REMEDIATION,
  configKeys: ["tiers.static", "rules.REL-006", "ignore"],
  examples: {
    lang: "ts",
    bad: [
      'import { Pool } from "pg";',
      "const pool = new Pool();",
      "",
      "export async function transfer() {",
      "  const client = await pool.connect();",
      "  try {",
      '    await client.query("BEGIN");',
      '    await client.query("COMMIT");',
      "  } catch (err) {",
      '    await client.query("ROLLBACK");',
      "    throw err;",
      "  } finally {",
      "    client.release();",
      "  }",
      "}",
      "",
      'app.get("/health", async (_req, res) => {',
      '  await pool.query("SELECT 1");',
      '  res.json({ status: "ok" });',
      "});",
    ].join("\n"),
    good: [
      'import { Pool } from "pg";',
      "const pool = new Pool();",
      "",
      "export async function transfer() {",
      "  const client = await pool.connect();",
      "  let rollbackFailed = false;",
      "  try {",
      '    await client.query("BEGIN");',
      '    await client.query("COMMIT");',
      "  } catch (err) {",
      "    try {",
      '      await client.query("ROLLBACK");',
      "    } catch {",
      "      rollbackFailed = true;",
      "    }",
      "    throw err;",
      "  } finally {",
      "    client.release(rollbackFailed);",
      "  }",
      "}",
      "",
      'app.get("/health", (_req, res) => {',
      '  res.json({ status: "ok" });',
      "});",
      'app.get("/ready", async (_req, res) => {',
      '  await pool.query("SELECT 1");',
      '  res.json({ status: "ready" });',
      "});",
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
