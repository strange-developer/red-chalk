import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
  getImportedLocalNames,
  getMemberChain,
  getNumericLiteralValue,
  getStringLiteralValue,
  isAstNode,
  isFunctionNode,
  lineNumberFromOffset,
  unwrapExpression,
  walkAst,
  type AstNode,
  type ParsedFile,
} from "../../core/ast.ts";
import {
  isJsxFile,
  isNonTestCodeFile,
  resolveTargetFiles,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const UX_008_CODE = "UX-008";
const UX_008_DOCS_URL = formatRuleDocsUrl(UX_008_CODE);

export const UX_008_REMEDIATION =
  "Prefer the native HTML `<dialog>` element with `.showModal()` (which handles `Escape` dismissal via the `cancel` event and focus management natively), or add both keyboard `Escape` dismissal (`onKeyDown` / `keydown` listener) and focus management/restoration (`document.activeElement` + `.focus()` on close, or a focus trap) to custom `role=\"dialog\"` / `aria-modal=\"true\"` modals.";

const MANAGED_MODAL_PACKAGES = [
  "@radix-ui/react-dialog",
  "@radix-ui/react-alert-dialog",
  "@headlessui/react",
  "@ariakit/react",
  "react-aria-components",
  "@mui/material",
  "@chakra-ui/react",
] as const;

const FOCUS_TRAP_PACKAGES = [
  "focus-trap-react",
  "focus-trap",
  "react-focus-lock",
  "@radix-ui/react-focus-scope",
  "@react-aria/focus",
] as const;

const ESCAPE_HOOK_NAMES = new Set([
  "useEscapeKey",
  "useHotkeys",
  "useFocusTrap",
  "useDismiss",
  "useDialog",
  "useKeyboard",
]);

const FOCUS_HOOK_NAMES = new Set([
  "useFocusTrap",
  "createFocusTrap",
  "useFocusLock",
  "useFocusReturn",
  "useFocusScope",
]);

const KEYBOARD_JSX_PROPS = new Set([
  "onKeyDown",
  "onKeyUp",
  "onKeyDownCapture",
  "onKeyUpCapture",
]);

const FOCUS_TRAP_JSX_TAGS = new Set([
  "FocusTrap",
  "FocusLock",
  "FocusScope",
  "FocusGuard",
]);

const FOCUS_RESTORE_IDENT_PATTERN =
  /^(?:previousFocus|returnFocus|triggerRef|restoreFocus|lastFocus|prevFocus|previousActiveElement)[A-Za-z0-9_$]*$/i;

function getJsxTagParts(nameNode: unknown): readonly string[] | undefined {
  if (!isAstNode(nameNode)) {
    return undefined;
  }
  if (nameNode.type === "JSXIdentifier" && typeof nameNode["name"] === "string") {
    return [nameNode["name"]];
  }
  if (nameNode.type === "JSXMemberExpression") {
    const objParts = getJsxTagParts(nameNode["object"]);
    const prop = nameNode["property"];
    if (
      objParts !== undefined &&
      isAstNode(prop) &&
      prop.type === "JSXIdentifier" &&
      typeof prop["name"] === "string"
    ) {
      return [...objParts, prop["name"]];
    }
  }
  return undefined;
}

function getJsxAttrStringValue(attr: AstNode): string | undefined {
  const val = attr["value"];
  if (!isAstNode(val)) {
    return undefined;
  }
  if (val.type === "Literal" && typeof val["value"] === "string") {
    return val["value"];
  }
  if (val.type === "JSXExpressionContainer") {
    return getStringLiteralValue(val["expression"]);
  }
  return undefined;
}

function isAriaModalTrue(attr: AstNode): boolean {
  const val = attr["value"];
  if (val === null) {
    // Shorthand boolean JSX attribute: `<div aria-modal>`
    return true;
  }
  if (!isAstNode(val)) {
    return false;
  }
  if (val.type === "Literal") {
    return val["value"] === "true" || val["value"] === true;
  }
  if (val.type === "JSXExpressionContainer") {
    const boolVal = getBooleanLiteralValue(val["expression"]);
    if (boolVal === true) {
      return true;
    }
    const strVal = getStringLiteralValue(val["expression"]);
    return strVal?.trim().toLowerCase() === "true";
  }
  return false;
}

function isCustomModalOpeningElement(opening: AstNode): boolean {
  const attrs = opening["attributes"];
  if (!Array.isArray(attrs)) {
    return false;
  }
  for (const attr of attrs) {
    if (!isAstNode(attr) || attr.type !== "JSXAttribute") {
      continue;
    }
    const nameNode = attr["name"];
    if (!isAstNode(nameNode) || nameNode.type !== "JSXIdentifier") {
      continue;
    }
    const attrName = nameNode["name"];
    if (attrName === "role") {
      const roleVal = getJsxAttrStringValue(attr)?.trim().toLowerCase();
      if (roleVal === "dialog" || roleVal === "alertdialog") {
        return true;
      }
    } else if (attrName === "aria-modal") {
      if (isAriaModalTrue(attr)) {
        return true;
      }
    }
  }
  return false;
}

function indexLocalFunctions(parsed: ParsedFile): ReadonlyMap<string, AstNode> {
  const localFns = new Map<string, AstNode>();

  const registerDecl = (decl: AstNode): void => {
    if (decl.type === "FunctionDeclaration") {
      const id = decl["id"];
      if (isAstNode(id) && id.type === "Identifier" && typeof id["name"] === "string") {
        localFns.set(id["name"], decl);
      }
    } else if (decl.type === "VariableDeclaration") {
      const declarations = decl["declarations"];
      if (Array.isArray(declarations)) {
        for (const item of declarations) {
          if (!isAstNode(item) || item.type !== "VariableDeclarator") {
            continue;
          }
          const id = item["id"];
          const init = unwrapExpression(item["init"]);
          if (
            isAstNode(id) &&
            id.type === "Identifier" &&
            typeof id["name"] === "string" &&
            init !== undefined &&
            isFunctionNode(init)
          ) {
            localFns.set(id["name"], init);
          }
        }
      }
    }
  };

  for (const stmt of parsed.program.body) {
    if (!isAstNode(stmt)) {
      continue;
    }
    if (stmt.type === "FunctionDeclaration" || stmt.type === "VariableDeclaration") {
      registerDecl(stmt);
    } else if (
      stmt.type === "ExportNamedDeclaration" ||
      stmt.type === "ExportDefaultDeclaration"
    ) {
      const decl = stmt["declaration"];
      if (isAstNode(decl)) {
        registerDecl(decl);
      }
    }
  }

  return localFns;
}

function findEnclosingComponentScope(
  ancestors: readonly AstNode[],
  program: AstNode,
): AstNode {
  let outermostFn: AstNode | undefined;
  for (const ancestor of ancestors) {
    if (isFunctionNode(ancestor)) {
      outermostFn = ancestor;
      break;
    }
  }
  return outermostFn ?? program;
}

interface ModalA11ySignals {
  hasKeyListener: boolean;
  hasEscapeCheck: boolean;
  hasEscapeHook: boolean;
  hasFocusManagement: boolean;
}

function isKeyCode27Check(node: AstNode): boolean {
  if (node.type !== "BinaryExpression") {
    return false;
  }
  const op = node["operator"];
  if (op !== "===" && op !== "==") {
    return false;
  }
  const leftNum = getNumericLiteralValue(node["left"]);
  const rightNum = getNumericLiteralValue(node["right"]);
  const checkOperand = (operand: unknown): boolean => {
    const chain = getMemberChain(operand);
    if (chain === undefined || chain.length === 0) {
      return false;
    }
    const last = chain[chain.length - 1];
    return last === "keyCode" || last === "which";
  };

  if (leftNum === 27 && checkOperand(node["right"])) {
    return true;
  }
  if (rightNum === 27 && checkOperand(node["left"])) {
    return true;
  }
  return false;
}

function analyzeScopeForModalA11y(
  scopeNode: AstNode,
  localFns: ReadonlyMap<string, AstNode>,
  focusTrapImports: ReadonlySet<string>,
  visitedScopes: Set<AstNode>,
  signals: ModalA11ySignals,
): void {
  if (visitedScopes.has(scopeNode)) {
    return;
  }
  visitedScopes.add(scopeNode);

  const calledLocalNames = new Set<string>();

  walkAst(scopeNode, {
    enter(node) {
      // 1. JSX attributes: onKeyDown/onKeyUp, autoFocus, inert
      if (node.type === "JSXAttribute") {
        const attrNameNode = node["name"];
        if (isAstNode(attrNameNode) && attrNameNode.type === "JSXIdentifier") {
          const attrName = attrNameNode["name"];
          if (typeof attrName === "string") {
            if (KEYBOARD_JSX_PROPS.has(attrName)) {
              signals.hasKeyListener = true;
            }
            if (attrName === "autoFocus" || attrName === "inert") {
              signals.hasFocusManagement = true;
            }
          }
        }
        return;
      }

      // 2. JSX opening elements: FocusTrap / FocusLock / imported focus-trap wrappers
      if (node.type === "JSXOpeningElement") {
        const parts = getJsxTagParts(node["name"]);
        if (parts !== undefined && parts.length > 0) {
          const root = parts[0];
          const leaf = parts[parts.length - 1];
          if (
            (root !== undefined && focusTrapImports.has(root)) ||
            (leaf !== undefined && FOCUS_TRAP_JSX_TAGS.has(leaf))
          ) {
            signals.hasFocusManagement = true;
          }
        }
        return;
      }

      // 3. String literals for "Escape" / "Esc"
      if (node.type === "Literal" || node.type === "TemplateLiteral") {
        const str = getStringLiteralValue(node);
        if (str === "Escape" || str === "Esc") {
          signals.hasEscapeCheck = true;
        }
        return;
      }

      // 4. keyCode === 27 / which === 27
      if (node.type === "BinaryExpression") {
        if (isKeyCode27Check(node)) {
          signals.hasEscapeCheck = true;
        }
        return;
      }

      // 5. Member expressions: document.activeElement, .inert
      if (node.type === "MemberExpression") {
        const chain = getMemberChain(node);
        if (chain !== undefined && chain.length >= 2) {
          const last = chain[chain.length - 1];
          if (last === "activeElement" || last === "inert") {
            signals.hasFocusManagement = true;
          }
        }
        return;
      }

      // 6. Identifiers indicating focus restoration state/refs
      if (node.type === "Identifier" && typeof node["name"] === "string") {
        const name = node["name"];
        if (FOCUS_RESTORE_IDENT_PATTERN.test(name)) {
          signals.hasFocusManagement = true;
        }
        if (localFns.has(name)) {
          calledLocalNames.add(name);
        }
        return;
      }

      // 7. Call expressions: addEventListener("keydown"|"keyup"), .focus(), escape/focus hooks
      if (node.type === "CallExpression") {
        const chain = getMemberChain(node["callee"]);
        if (chain !== undefined && chain.length > 0) {
          const last = chain[chain.length - 1];
          const first = chain[0];
          if (last === "addEventListener") {
            const args = node["arguments"];
            if (Array.isArray(args) && args.length > 0) {
              const evtName = getStringLiteralValue(args[0])?.toLowerCase();
              if (evtName === "keydown" || evtName === "keyup") {
                signals.hasKeyListener = true;
              }
            }
          }
          if (last === "focus") {
            signals.hasFocusManagement = true;
          }
          if (last !== undefined && ESCAPE_HOOK_NAMES.has(last)) {
            signals.hasEscapeHook = true;
          }
          if (last !== undefined && FOCUS_HOOK_NAMES.has(last)) {
            signals.hasFocusManagement = true;
          }
          if (first !== undefined && focusTrapImports.has(first)) {
            signals.hasFocusManagement = true;
          }
          if (chain.length === 1 && first !== undefined && localFns.has(first)) {
            calledLocalNames.add(first);
          }
        }
      }
    },
  });

  // Follow local helper functions/hooks referenced by the modal component.
  for (const fnName of calledLocalNames) {
    const helperNode = localFns.get(fnName);
    if (helperNode !== undefined) {
      analyzeScopeForModalA11y(
        helperNode,
        localFns,
        focusTrapImports,
        visitedScopes,
        signals,
      );
    }
  }
}

export const uxCustomModalA11yRule: Rule = {
  code: UX_008_CODE,
  tier: "static",
  defaultSeverity: "warn",
  title:
    "Require keyboard Escape dismissal and focus restoration on custom modals",
  description:
    "Flags custom non-`<dialog>` modal elements (`role=\"dialog\"` or `aria-modal=\"true\"`) whose enclosing component lacks keyboard `Escape` dismissal or focus management/restoration. Native `<dialog>` elements and managed modal primitives (Radix, Headless UI, Ariakit, React Aria, MUI, Chakra) are exempt.",
  remediation: UX_008_REMEDIATION,
  configKeys: ["tiers.static", "rules.UX-008", "ignore"],
  examples: {
    lang: "tsx",
    bad: [
      "export function ConfirmModal({ open, onClose }: Props) {",
      "  if (!open) return null;",
      "  return (",
      "    <div role=\"dialog\" aria-modal=\"true\">",
      "      <p>Confirm action?</p>",
      "      <button onClick={onClose}>Close</button>",
      "    </div>",
      "  );",
      "}",
    ].join("\n"),
    good: [
      "export function ConfirmModal({ open, onClose }: Props) {",
      "  useEffect(() => {",
      "    if (!open) return;",
      "    const previousFocus = document.activeElement as HTMLElement | null;",
      "    const onKeyDown = (e: KeyboardEvent) => {",
      "      if (e.key === 'Escape') onClose();",
      "    };",
      "    window.addEventListener('keydown', onKeyDown);",
      "    return () => {",
      "      window.removeEventListener('keydown', onKeyDown);",
      "      previousFocus?.focus();",
      "    };",
      "  }, [open, onClose]);",
      "  if (!open) return null;",
      "  return <div role=\"dialog\" aria-modal=\"true\" autoFocus>...</div>;",
      "}",
    ].join("\n"),
  },
  docsUrl: UX_008_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const files = resolveTargetFiles(context, {
      predicate: (relPath) => isNonTestCodeFile(relPath) && isJsxFile(relPath),
    });
    const astCache = getAstCache(context);
    const violations: Violation[] = [];

    for (const relPath of files) {
      const absPath = path.join(context.cwd, relPath);
      const parsed = astCache.parseFile(absPath, relPath);
      if (parsed === null) {
        continue;
      }

      const managedModalLocals = getImportedLocalNames(
        parsed,
        MANAGED_MODAL_PACKAGES,
      );
      const focusTrapLocals = getImportedLocalNames(parsed, FOCUS_TRAP_PACKAGES);
      const localFns = indexLocalFunctions(parsed);
      const programNode = isAstNode(parsed.program) ? parsed.program : undefined;
      if (programNode === undefined) {
        continue;
      }

      walkAst(parsed.program, {
        enter(node, ancestors) {
          if (node.type !== "JSXOpeningElement") {
            return;
          }
          const tagParts = getJsxTagParts(node["name"]);
          if (tagParts === undefined || tagParts.length === 0) {
            return;
          }
          const tagName = tagParts.join(".");
          const rootTag = tagParts[0];

          // Native <dialog> handles Escape via the browser "cancel" event — never flag.
          if (tagName === "dialog") {
            return;
          }

          // Managed modal primitives from accessible UI libraries are exempt.
          if (rootTag !== undefined && managedModalLocals.has(rootTag)) {
            return;
          }

          if (!isCustomModalOpeningElement(node)) {
            return;
          }

          const scopeNode = findEnclosingComponentScope(ancestors, programNode);
          const signals: ModalA11ySignals = {
            hasKeyListener: false,
            hasEscapeCheck: false,
            hasEscapeHook: false,
            hasFocusManagement: false,
          };
          analyzeScopeForModalA11y(
            scopeNode,
            localFns,
            focusTrapLocals,
            new Set<AstNode>(),
            signals,
          );

          const hasEscapeDismissal =
            signals.hasEscapeHook ||
            (signals.hasKeyListener && signals.hasEscapeCheck);
          const hasFocusManagement = signals.hasFocusManagement;

          if (hasEscapeDismissal && hasFocusManagement) {
            return;
          }

          const line = lineNumberFromOffset(
            parsed.lineStarts,
            typeof node.start === "number" ? node.start : 0,
          );

          let message: string;
          if (!hasEscapeDismissal && !hasFocusManagement) {
            message = `Custom modal \`<${tagName}>\` is missing keyboard \`Escape\` dismissal and focus management/restoration.`;
          } else if (!hasEscapeDismissal) {
            message = `Custom modal \`<${tagName}>\` is missing keyboard \`Escape\` dismissal (\`onKeyDown\`/\`keydown\` handler for \`"Escape"\`).`;
          } else {
            message = `Custom modal \`<${tagName}>\` is missing focus management/restoration (e.g. saving \`document.activeElement\` and restoring \`.focus()\` on close, or a focus trap).`;
          }

          violations.push({
            code: UX_008_CODE,
            severity: context.severity,
            file: relPath,
            line,
            message,
            fix: "Prefer native `<dialog>` with `.showModal()`, or add an `Escape` key handler and save/restore `document.activeElement` focus when the custom modal closes.",
            docsUrl: UX_008_DOCS_URL,
          });
        },
      });
    }

    return violations;
  },
};
