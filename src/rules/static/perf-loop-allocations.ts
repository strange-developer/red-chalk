import path from "node:path";
import {
  getAstCache,
  getMemberChain,
  getPropertyName,
  getStringLiteralValue,
  isAstNode,
  isFunctionNode,
  isLoopNode,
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

const RULE_CODE = "PERF-001";
const DOCS_URL = formatRuleDocsUrl(RULE_CODE);

const LOOP_ARRAY_METHODS = new Set([
  "map",
  "forEach",
  "filter",
  "reduce",
  "reduceRight",
  "flatMap",
]);

const INTL_EXPENSIVE_CONSTRUCTORS = new Set([
  "DateTimeFormat",
  "NumberFormat",
  "ListFormat",
  "RelativeTimeFormat",
  "DisplayNames",
  "DurationFormat",
  "Collator",
  "PluralRules",
  "Segmenter",
]);

export const PERF_001_REMEDIATION =
  "Hoist `new Intl.*` formatter/collator/segmenter instances and static `new RegExp(...)` expressions out of loops and array iteration callbacks into module or enclosing scope.";

function isLoopCallbackFunction(
  node: AstNode,
  parent: AstNode | undefined,
): boolean {
  if (!isFunctionNode(node) || parent === undefined || parent.type !== "CallExpression") {
    return false;
  }
  const args = parent["arguments"];
  if (!Array.isArray(args) || args[0] !== node) {
    return false;
  }
  const callee = unwrapExpression(parent["callee"]);
  if (callee === undefined || callee.type !== "MemberExpression") {
    return false;
  }
  const method =
    callee["computed"] === true
      ? getStringLiteralValue(callee["property"])
      : getPropertyName(callee["property"]);
  return method !== undefined && LOOP_ARRAY_METHODS.has(method);
}

function isIife(node: AstNode, parent: AstNode | undefined): boolean {
  return (
    isFunctionNode(node) &&
    parent !== undefined &&
    parent.type === "CallExpression" &&
    unwrapExpression(parent["callee"]) === node
  );
}

function collectPatternIdentifiers(pattern: unknown, out: Set<string>): void {
  if (!isAstNode(pattern)) {
    return;
  }
  switch (pattern.type) {
    case "Identifier":
      if (typeof pattern["name"] === "string") {
        out.add(pattern["name"]);
      }
      break;
    case "AssignmentPattern":
      collectPatternIdentifiers(pattern["left"], out);
      break;
    case "RestElement":
      collectPatternIdentifiers(pattern["argument"], out);
      break;
    case "ArrayPattern": {
      const elements = pattern["elements"];
      if (Array.isArray(elements)) {
        for (const el of elements) {
          collectPatternIdentifiers(el, out);
        }
      }
      break;
    }
    case "ObjectPattern": {
      const props = pattern["properties"];
      if (Array.isArray(props)) {
        for (const prop of props) {
          if (!isAstNode(prop)) {
            continue;
          }
          if (prop.type === "RestElement") {
            collectPatternIdentifiers(prop["argument"], out);
          } else if (prop.type === "Property") {
            collectPatternIdentifiers(prop["value"], out);
          }
        }
      }
      break;
    }
    default:
      break;
  }
}

function collectLoopLocalBindings(loopNode: AstNode): Set<string> {
  const locals = new Set<string>();

  if (loopNode.type === "ForStatement") {
    const init = loopNode["init"];
    if (isAstNode(init) && init.type === "VariableDeclaration") {
      const decls = init["declarations"];
      if (Array.isArray(decls)) {
        for (const decl of decls) {
          if (isAstNode(decl)) {
            collectPatternIdentifiers(decl["id"], locals);
          }
        }
      }
    }
  } else if (loopNode.type === "ForInStatement" || loopNode.type === "ForOfStatement") {
    const left = loopNode["left"];
    if (isAstNode(left) && left.type === "VariableDeclaration") {
      const decls = left["declarations"];
      if (Array.isArray(decls)) {
        for (const decl of decls) {
          if (isAstNode(decl)) {
            collectPatternIdentifiers(decl["id"], locals);
          }
        }
      }
    } else {
      collectPatternIdentifiers(left, locals);
    }
  } else if (isFunctionNode(loopNode)) {
    const params = loopNode["params"];
    if (Array.isArray(params)) {
      for (const param of params) {
        collectPatternIdentifiers(param, locals);
      }
    }
  }

  const body = loopNode["body"];
  if (isAstNode(body)) {
    walkAst(body, {
      enter(node) {
        if (node !== body && isFunctionNode(node)) {
          return false;
        }
        if (node.type === "VariableDeclarator") {
          collectPatternIdentifiers(node["id"], locals);
        }
      },
    });
  }

  return locals;
}

function isStaticOrNonLoopLocalRegExp(
  newExpr: AstNode,
  loopLocals: ReadonlySet<string>,
): boolean {
  const args = newExpr["arguments"];
  if (!Array.isArray(args) || args.length === 0) {
    return true;
  }

  let usesLoopLocal = false;
  for (const arg of args) {
    if (!isAstNode(arg)) {
      continue;
    }
    walkAst(arg, {
      enter(node, ancestors) {
        if (node.type !== "Identifier" || typeof node["name"] !== "string") {
          return;
        }
        const parent = ancestors[ancestors.length - 1];
        if (
          parent !== undefined &&
          parent.type === "MemberExpression" &&
          parent["property"] === node &&
          parent["computed"] !== true
        ) {
          return;
        }
        if (
          parent !== undefined &&
          parent.type === "Property" &&
          parent["key"] === node &&
          parent["computed"] !== true
        ) {
          return;
        }
        if (loopLocals.has(node["name"])) {
          usesLoopLocal = true;
          return false;
        }
      },
    });
    if (usesLoopLocal) {
      return false;
    }
  }

  return true;
}

function getIntlConstructorName(node: AstNode): string | undefined {
  const chain = getMemberChain(node["callee"]);
  if (chain === undefined) {
    return undefined;
  }
  if (chain.length === 2 && chain[0] === "Intl") {
    const name = chain[1];
    return name !== undefined && INTL_EXPENSIVE_CONSTRUCTORS.has(name) ? name : undefined;
  }
  if (chain.length === 3 && chain[0] === "globalThis" && chain[1] === "Intl") {
    const name = chain[2];
    return name !== undefined && INTL_EXPENSIVE_CONSTRUCTORS.has(name) ? name : undefined;
  }
  return undefined;
}

function isInLoopHeader(node: AstNode, ancestors: readonly AstNode[]): boolean {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const anc = ancestors[i];
    if (anc === undefined) {
      continue;
    }
    const child = i === ancestors.length - 1 ? node : ancestors[i + 1];
    if (anc.type === "ForStatement" && anc["init"] === child) {
      return true;
    }
    if (
      (anc.type === "ForInStatement" || anc.type === "ForOfStatement") &&
      anc["right"] === child
    ) {
      return true;
    }
  }
  return false;
}

function scanFile(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  const loopLocalsStack: Set<string>[] = [];

  const getAllLoopLocals = (): ReadonlySet<string> => {
    const merged = new Set<string>();
    for (const scope of loopLocalsStack) {
      for (const name of scope) {
        merged.add(name);
      }
    }
    return merged;
  };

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

  const savedStacks = new Map<AstNode, Set<string>[]>();

  walkAst(parsed.program, {
    enter(node, ancestors) {
      const parent = ancestors[ancestors.length - 1];

      if (isLoopNode(node) || isLoopCallbackFunction(node, parent)) {
        loopLocalsStack.push(collectLoopLocalBindings(node));
        return;
      }

      if (isFunctionNode(node) && !isIife(node, parent) && loopLocalsStack.length > 0) {
        savedStacks.set(node, loopLocalsStack.splice(0, loopLocalsStack.length));
        return;
      }

      if (loopLocalsStack.length === 0 || node.type !== "NewExpression") {
        return;
      }
      if (isInLoopHeader(node, ancestors)) {
        return;
      }

      const intlName = getIntlConstructorName(node);
      if (intlName !== undefined) {
        report(
          node,
          `Avoid constructing \`new Intl.${intlName}()\` inside a loop or iteration callback.`,
          `Hoist \`const formatter = new Intl.${intlName}(...)\` outside the loop and reuse it.`,
        );
        return;
      }

      const chain = getMemberChain(node["callee"]);
      if (
        chain !== undefined &&
        ((chain.length === 1 && chain[0] === "RegExp") ||
          (chain.length === 2 && chain[0] === "globalThis" && chain[1] === "RegExp"))
      ) {
        if (isStaticOrNonLoopLocalRegExp(node, getAllLoopLocals())) {
          report(
            node,
            "Avoid constructing static or non-loop-local `new RegExp(...)` inside a loop.",
            "Hoist the `RegExp` instance outside the loop and reuse it.",
          );
        }
      }
    },
    leave(node, ancestors) {
      const parent = ancestors[ancestors.length - 1];
      if (savedStacks.has(node)) {
        const restored = savedStacks.get(node);
        savedStacks.delete(node);
        if (restored !== undefined) {
          loopLocalsStack.length = 0;
          loopLocalsStack.push(...restored);
        }
        return;
      }
      if (isLoopNode(node) || isLoopCallbackFunction(node, parent)) {
        loopLocalsStack.pop();
      }
    },
  });

  return violations;
}

export const perfLoopAllocationsRule: Rule = {
  code: RULE_CODE,
  tier: "static",
  defaultSeverity: "warn",
  title: "Avoid expensive Intl and RegExp allocations inside loops",
  description:
    "Flags `new Intl.*Format`/`Collator`/`PluralRules`/`Segmenter` and static or non-loop-local `new RegExp(...)` inside `for`/`while`/`do` loops or `.map`/`.forEach`/`.filter`/`.reduce`/`.flatMap` callbacks.",
  remediation: PERF_001_REMEDIATION,
  configKeys: ["tiers.static", "rules.PERF-001", "ignore"],
  examples: {
    bad: [
      "const labels = values.map((v) => new Intl.NumberFormat('en-US').format(v));",
      "for (const line of lines) {",
      '  if (new RegExp("^error:", "i").test(line)) count += 1;',
      "}",
    ].join("\n"),
    good: [
      "const numberFormatter = new Intl.NumberFormat('en-US');",
      "const labels = values.map((v) => numberFormatter.format(v));",
      'const errorPrefix = new RegExp("^error:", "i");',
      "for (const line of lines) {",
      "  if (errorPrefix.test(line)) count += 1;",
      "}",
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
