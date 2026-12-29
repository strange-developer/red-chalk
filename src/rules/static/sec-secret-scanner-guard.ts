import path from "node:path";
import {
  getAstCache,
  lineNumberFromOffset,
  type ParsedFile,
} from "../../core/ast.ts";
import {
  isNonTestCodeFile,
  readTextFileSafe,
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

const SEC_008_CODE = "SEC-008";
const SEC_008_DOCS_URL = formatRuleDocsUrl(SEC_008_CODE);

export const SEC_008_REMEDIATION =
  "Remove secret-scanner suppression comments (or configure deliberate test canary files in `security.secretCanaryPaths`), remove commit-SHA entries from `.gitleaksignore`, and scope `.gitleaks.toml` allowlists with both `rules` and `regexes`.";

const INLINE_SECRET_SUPPRESSION_PATTERN =
  /(?:gitleaks\s*:\s*allow\b|pragma\s*:\s*allowlist\s+secret\b)/i;

const GITLEAKS_IGNORE_COMMIT_SHA_PATTERN =
  /^(?:[0-9a-f]{40}(?::|$)|[0-9a-f]{7,40}:)/i;

const TOML_ARRAY_TABLE_HEADER_PATTERN = /^\s*\[\[([^\]]+)\]\]\s*$/;
const TOML_TABLE_HEADER_PATTERN = /^\s*\[([^\]]+)\]\s*$/;
const TOML_ASSIGNMENT_PATTERN = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.*)$/;

function matchGlobPattern(pattern: string, target: string): boolean {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = -1;
  let isDoubleStar = false;

  while (t < target.length) {
    if (pattern[p] === "*" && pattern[p + 1] === "*") {
      while (pattern[p] === "*") {
        p += 1;
      }
      if (pattern[p] === "/") {
        p += 1;
      }
      starP = p;
      starT = t;
      isDoubleStar = true;
      continue;
    }
    if (pattern[p] === "*") {
      starP = p + 1;
      starT = t;
      isDoubleStar = false;
      p += 1;
      continue;
    }
    if (
      p < pattern.length &&
      (pattern[p] === target[t] || (pattern[p] === "?" && target[t] !== "/"))
    ) {
      p += 1;
      t += 1;
      continue;
    }
    if (starP !== -1 && (isDoubleStar || target[starT] !== "/")) {
      starT += 1;
      t = starT;
      p = starP;
      continue;
    }
    return false;
  }

  while (pattern[p] === "*" || (isDoubleStar && pattern[p] === "/")) {
    p += 1;
  }
  return p === pattern.length;
}

function isSecretCanaryPath(
  relPath: string,
  canaryPaths: readonly string[] | undefined,
): boolean {
  if (canaryPaths === undefined || canaryPaths.length === 0) {
    return false;
  }
  const normalizedRel = toPosixPath(relPath);
  const segments = normalizedRel.split("/");

  for (const rawPattern of canaryPaths) {
    const normalized = toPosixPath(rawPattern).replace(/^\/+|\/+$/g, "");
    if (normalized.length === 0) {
      continue;
    }
    if (normalized.includes("*") || normalized.includes("?")) {
      if (matchGlobPattern(normalized, normalizedRel)) {
        return true;
      }
      continue;
    }
    if (
      normalizedRel === normalized ||
      normalizedRel.startsWith(`${normalized}/`) ||
      (!normalized.includes("/") && segments.includes(normalized))
    ) {
      return true;
    }
  }
  return false;
}

function checkInlineSecretSuppressions(
  parsed: ParsedFile,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];

  for (const comment of parsed.comments) {
    const startLine = lineNumberFromOffset(parsed.lineStarts, comment.start);
    const lines = comment.value.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i] ?? "";
      const match = INLINE_SECRET_SUPPRESSION_PATTERN.exec(lineText);
      if (match !== null) {
        violations.push({
          code: SEC_008_CODE,
          severity,
          file: relPath,
          line: startLine + i,
          message: `Disallowed inline secret-scanner suppression \`${match[0]}\` outside configured \`security.secretCanaryPaths\`.`,
          fix: SEC_008_REMEDIATION,
          docsUrl: SEC_008_DOCS_URL,
        });
      }
    }
  }

  return violations;
}

function checkGitleaksIgnoreFile(
  content: string,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    if (GITLEAKS_IGNORE_COMMIT_SHA_PATTERN.test(trimmed)) {
      violations.push({
        code: SEC_008_CODE,
        severity,
        file: relPath,
        line: i + 1,
        message:
          "Commit-SHA suppression entry in `.gitleaksignore` permanently silences secret scanning for a commit or fingerprint.",
        fix: "Remove commit-SHA entries from `.gitleaksignore`, rotate any exposed credentials, and scrub secrets from history instead of silencing the scanner.",
        docsUrl: SEC_008_DOCS_URL,
      });
    }
  }

  return violations;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let inTripleSingle = false;
  let inTripleDouble = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inTripleSingle) {
      if (line.slice(i, i + 3) === "'''") {
        inTripleSingle = false;
        i += 2;
      }
      continue;
    }
    if (inTripleDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (line.slice(i, i + 3) === '"""') {
        inTripleDouble = false;
        i += 2;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (line.slice(i, i + 3) === "'''") {
      inTripleSingle = true;
      i += 2;
      continue;
    }
    if (line.slice(i, i + 3) === '"""') {
      inTripleDouble = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#") {
      return line.slice(0, i);
    }
  }

  return line;
}

function countBracketDelta(text: string): number {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let inTripleSingle = false;
  let inTripleDouble = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inTripleSingle) {
      if (text.slice(i, i + 3) === "'''") {
        inTripleSingle = false;
        i += 2;
      }
      continue;
    }
    if (inTripleDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (text.slice(i, i + 3) === '"""') {
        inTripleDouble = false;
        i += 2;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (text.slice(i, i + 3) === "'''") {
      inTripleSingle = true;
      i += 2;
      continue;
    }
    if (text.slice(i, i + 3) === '"""') {
      inTripleDouble = true;
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "[") {
      delta += 1;
    } else if (ch === "]") {
      delta -= 1;
    }
  }

  return delta;
}

function hasNonEmptyTomlValue(rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    return inner.length > 0 && inner !== ",";
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim().length > 0;
  }
  return true;
}

interface TomlAllowlistBlock {
  readonly headerName: string;
  readonly startLine: number;
  hasPaths: boolean;
  hasCommits: boolean;
  hasRules: boolean;
  hasRegexes: boolean;
}

function checkGitleaksTomlFile(
  content: string,
  relPath: string,
  severity: Severity,
): readonly Violation[] {
  const violations: Violation[] = [];
  const lines = content.split(/\r?\n/);

  let currentBlock: TomlAllowlistBlock | null = null;
  let pendingKey: string | null = null;
  let pendingValue = "";
  let bracketDepth = 0;

  const commitPendingAssignment = (): void => {
    if (currentBlock !== null && pendingKey !== null) {
      const normalizedKey = pendingKey.toLowerCase();
      if (hasNonEmptyTomlValue(pendingValue)) {
        if (normalizedKey === "paths" || normalizedKey === "path") {
          currentBlock.hasPaths = true;
        } else if (normalizedKey === "commits" || normalizedKey === "commit") {
          currentBlock.hasCommits = true;
        } else if (normalizedKey === "rules" || normalizedKey === "ruleids") {
          currentBlock.hasRules = true;
        } else if (normalizedKey === "regexes" || normalizedKey === "regex") {
          currentBlock.hasRegexes = true;
        }
      }
    }
    pendingKey = null;
    pendingValue = "";
    bracketDepth = 0;
  };

  const finalizeBlock = (): void => {
    commitPendingAssignment();
    if (currentBlock === null) {
      return;
    }
    if (
      (currentBlock.hasPaths || currentBlock.hasCommits) &&
      !(currentBlock.hasRules && currentBlock.hasRegexes)
    ) {
      const broadKeys: string[] = [];
      if (currentBlock.hasPaths) {
        broadKeys.push("paths");
      }
      if (currentBlock.hasCommits) {
        broadKeys.push("commits");
      }
      const missingKeys: string[] = [];
      if (!currentBlock.hasRules) {
        missingKeys.push("rules");
      }
      if (!currentBlock.hasRegexes) {
        missingKeys.push("regexes");
      }
      violations.push({
        code: SEC_008_CODE,
        severity,
        file: relPath,
        line: currentBlock.startLine,
        message: `Overly broad \`${currentBlock.headerName}\` block in \`${relPath}\` sets ${broadKeys.map((k) => `\`${k}\``).join(" and ")} without narrowing with ${missingKeys.map((k) => `\`${k}\``).join(" and ")}.`,
        fix: "Narrow `[allowlist]` / `[[allowlists]]` blocks by specifying both `rules` (or `ruleIDs`) and `regexes` so entire files or commits are not silenced across all secret rules.",
        docsUrl: SEC_008_DOCS_URL,
      });
    }
    currentBlock = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripTomlComment(lines[i] ?? "");
    const trimmed = cleaned.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (pendingKey !== null && bracketDepth > 0) {
      pendingValue += `\n${trimmed}`;
      bracketDepth += countBracketDelta(trimmed);
      if (bracketDepth <= 0) {
        commitPendingAssignment();
      }
      continue;
    }

    const arrayHeaderMatch = TOML_ARRAY_TABLE_HEADER_PATTERN.exec(trimmed);
    if (arrayHeaderMatch !== null) {
      finalizeBlock();
      const rawName = (arrayHeaderMatch[1] ?? "").trim();
      const lowerName = rawName.toLowerCase();
      if (lowerName === "allowlists" || lowerName === "allowlist") {
        currentBlock = {
          headerName: `[[${rawName}]]`,
          startLine: i + 1,
          hasPaths: false,
          hasCommits: false,
          hasRules: false,
          hasRegexes: false,
        };
      }
      continue;
    }

    const tableHeaderMatch = TOML_TABLE_HEADER_PATTERN.exec(trimmed);
    if (tableHeaderMatch !== null) {
      finalizeBlock();
      const rawName = (tableHeaderMatch[1] ?? "").trim();
      const lowerName = rawName.toLowerCase();
      if (lowerName === "allowlist" || lowerName === "allowlists") {
        currentBlock = {
          headerName: `[${rawName}]`,
          startLine: i + 1,
          hasPaths: false,
          hasCommits: false,
          hasRules: false,
          hasRegexes: false,
        };
      }
      continue;
    }

    if (currentBlock === null) {
      continue;
    }

    const assignMatch = TOML_ASSIGNMENT_PATTERN.exec(trimmed);
    if (assignMatch !== null) {
      commitPendingAssignment();
      const key = assignMatch[1] ?? "";
      const valuePart = assignMatch[2] ?? "";
      pendingKey = key;
      pendingValue = valuePart;
      bracketDepth = countBracketDelta(valuePart);
      if (bracketDepth <= 0) {
        commitPendingAssignment();
      }
    }
  }

  finalizeBlock();
  return violations;
}

export const secSecretScannerGuardRule: Rule = {
  code: SEC_008_CODE,
  tier: "static",
  defaultSeverity: "error",
  title: "Guard against secret-scanner suppressions and broad allowlists",
  description:
    "Flags inline secret-scanner suppressions (`gitleaks:allow`, `pragma: allowlist secret`) outside configured `security.secretCanaryPaths`, commit-SHA entries in `.gitleaksignore`, and overly broad `[allowlist]` / `[[allowlists]]` blocks in `.gitleaks.toml` that define `paths` or `commits` without both `rules`/`ruleIDs` and `regexes`.",
  remediation: SEC_008_REMEDIATION,
  configKeys: [
    "security.secretCanaryPaths",
    "tiers.static",
    "rules.SEC-008",
    "ignore",
  ],
  examples: {
    lang: "ts",
    bad: [
      'const token = "example-placeholder-value"; // gitleaks:allow',
    ].join("\n"),
    good: [
      "const token = process.env.GITHUB_TOKEN;",
      "if (!token) {",
      '  throw new Error("GITHUB_TOKEN is required");',
      "}",
    ].join("\n"),
  },
  docsUrl: SEC_008_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const violations: Violation[] = [];
    const canaryPaths = context.config.security?.secretCanaryPaths;

    const codeFiles = resolveTargetFiles(context, {
      predicate: isNonTestCodeFile,
    });
    const astCache = getAstCache(context);
    for (const relPath of codeFiles) {
      if (isSecretCanaryPath(relPath, canaryPaths)) {
        continue;
      }
      const parsed = astCache.parseFile(
        path.resolve(context.cwd, relPath),
        relPath,
      );
      if (parsed === null) {
        continue;
      }
      violations.push(
        ...checkInlineSecretSuppressions(parsed, relPath, context.severity),
      );
    }

    const gitleaksIgnoreFiles = resolveTargetFiles(context, {
      predicate: (relPath) =>
        path.posix.basename(toPosixPath(relPath)) === ".gitleaksignore",
    });
    for (const relPath of gitleaksIgnoreFiles) {
      const content = readTextFileSafe(path.resolve(context.cwd, relPath));
      if (content === undefined) {
        continue;
      }
      violations.push(
        ...checkGitleaksIgnoreFile(content, relPath, context.severity),
      );
    }

    const gitleaksTomlFiles = resolveTargetFiles(context, {
      predicate: (relPath) => {
        const base = path.posix.basename(toPosixPath(relPath));
        return base === ".gitleaks.toml" || base === "gitleaks.toml";
      },
    });
    for (const relPath of gitleaksTomlFiles) {
      const content = readTextFileSafe(path.resolve(context.cwd, relPath));
      if (content === undefined) {
        continue;
      }
      violations.push(
        ...checkGitleaksTomlFile(content, relPath, context.severity),
      );
    }

    return violations;
  },
};
