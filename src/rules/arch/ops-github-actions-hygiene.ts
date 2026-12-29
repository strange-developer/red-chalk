import path from "node:path";
import {
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  type Pair,
  type YAMLMap,
} from "yaml";
import {
  readTextFileSafe,
  resolveSafePathWithinCwd,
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

const OPS_003_CODE = "OPS-003";
const OPS_003_DOCS_URL = formatRuleDocsUrl(OPS_003_CODE);

const OPS_003_REMEDIATION =
  "Set `timeout-minutes` on every GitHub Actions job, enforce lockfile-respecting installs (`pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`/`--immutable`, `npm ci`), avoid `# zizmor: ignore` suppressions, keep `actions/setup-node` `node-version` aligned with `.node-version`/`.nvmrc`/`package.json` `engines.node` (or use `node-version-file`), and set `concurrency.cancel-in-progress: false` on release/deploy/publish workflows.";

const GITHUB_WORKFLOW_PATH_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const ZIZMOR_IGNORE_PATTERN = /#\s*zizmor\s*:\s*ignore\b/i;
const RELEASE_WORKFLOW_STEM_PATTERN =
  /(?:^|[-_.\s])(?:release|deploy|deployment|publish|cd)(?:$|[-_.\s])/i;
const RELEASE_WORKFLOW_NAME_PATTERN =
  /(?:^|[^a-z])(?:release|deploy|deployment|publish|cd)(?:$|[^a-z])/i;
const SETUP_NODE_USES_PATTERN = /^actions\/setup-node(?:@|$)/i;

const NPM_VALUE_FLAGS = new Set([
  "--prefix",
  "-C",
  "--registry",
  "--cache",
  "--loglevel",
  "--workspace",
  "-w",
  "--omit",
  "--include",
  "--userconfig",
  "--globalconfig",
  "--tag",
  "--otp",
  "--cpu",
  "--os",
  "--libc",
  "--install-strategy",
]);

interface ExpectedNodeVersion {
  readonly majors: ReadonlySet<number>;
  readonly raw: string;
  readonly source: string;
}

export function isGithubWorkflowFile(relPath: string): boolean {
  return GITHUB_WORKFLOW_PATH_PATTERN.test(toPosixPath(relPath));
}

function getScalarString(node: unknown): string | undefined {
  if (!isScalar(node)) {
    return undefined;
  }
  const value = node.value;
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

function getScalarBoolean(node: unknown): boolean | undefined {
  if (!isScalar(node)) {
    return undefined;
  }
  if (typeof node.value === "boolean") {
    return node.value;
  }
  if (typeof node.value === "string") {
    const lower = node.value.trim().toLowerCase();
    if (lower === "true") {
      return true;
    }
    if (lower === "false") {
      return false;
    }
  }
  return undefined;
}

function getNodeLine(node: unknown, lineCounter: LineCounter): number {
  if (isNode(node) && node.range !== null && node.range !== undefined) {
    return lineCounter.linePos(node.range[0]).line;
  }
  if (isPair(node)) {
    if (isNode(node.key) && node.key.range !== null && node.key.range !== undefined) {
      return lineCounter.linePos(node.key.range[0]).line;
    }
    if (
      isNode(node.value) &&
      node.value.range !== null &&
      node.value.range !== undefined
    ) {
      return lineCounter.linePos(node.value.range[0]).line;
    }
  }
  return 1;
}

function getMapPair(map: YAMLMap, keyName: string): Pair | undefined {
  for (const item of map.items) {
    const key = getScalarString(item.key);
    if (key === keyName) {
      return item;
    }
  }
  return undefined;
}

function parseSingleNodeMajor(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const match = /^(?:>=|<=|>|<|\^|~|=)?\s*v?(\d+)(?:\.\d+(?:\.\d+)?)?(?:\.x)?/i.exec(
    trimmed,
  );
  if (match === null || match[1] === undefined) {
    return undefined;
  }
  const major = Number.parseInt(match[1], 10);
  return Number.isNaN(major) ? undefined : major;
}

function matchesSemverRangePart(major: number, part: string): boolean {
  const comparatorRegex = /(>=|<=|>|<|\^|~|=)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.x)?/gi;
  let matchedAny = false;
  for (const match of part.matchAll(comparatorRegex)) {
    const op = match[1] ?? "=";
    const targetMajor = Number.parseInt(match[2] ?? "", 10);
    if (Number.isNaN(targetMajor)) {
      continue;
    }
    matchedAny = true;
    if (op === ">=") {
      if (major < targetMajor) {
        return false;
      }
    } else if (op === ">") {
      if (major <= targetMajor) {
        return false;
      }
    } else if (op === "<=") {
      if (major > targetMajor) {
        return false;
      }
    } else if (op === "<") {
      if (major >= targetMajor) {
        return false;
      }
    } else {
      // Exact, ^, ~, = match the same major version
      if (major !== targetMajor) {
        return false;
      }
    }
  }
  return matchedAny;
}

function matchesExpectedNodeVersion(
  wfMajor: number,
  expected: ExpectedNodeVersion,
): boolean {
  const parts = expected.raw
    .split("||")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) {
    return expected.majors.has(wfMajor);
  }
  return parts.some((part) => matchesSemverRangePart(wfMajor, part));
}

function parseExpectedNodeMajors(raw: string): ReadonlySet<number> | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const parts = trimmed.split("||");
  const majors = new Set<number>();
  for (const part of parts) {
    const major = parseSingleNodeMajor(part);
    if (major !== undefined) {
      majors.add(major);
    }
  }
  return majors.size > 0 ? majors : undefined;
}

function readFirstNonCommentLine(content: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      return trimmed;
    }
  }
  return undefined;
}

function readExpectedNodeVersion(cwd: string): ExpectedNodeVersion | undefined {
  const versionFiles = [".node-version", ".nvmrc"] as const;
  for (const fileName of versionFiles) {
    const safePath = resolveSafePathWithinCwd(cwd, fileName);
    if (safePath === null) {
      continue;
    }
    const content = readTextFileSafe(safePath);
    if (content === undefined) {
      continue;
    }
    const rawLine = readFirstNonCommentLine(content);
    if (rawLine === undefined) {
      continue;
    }
    const majors = parseExpectedNodeMajors(rawLine);
    if (majors !== undefined) {
      return { majors, raw: rawLine, source: fileName };
    }
  }

  const pkgPath = resolveSafePathWithinCwd(cwd, "package.json");
  if (pkgPath !== null) {
    const content = readTextFileSafe(pkgPath);
    if (content !== undefined) {
      try {
        const parsed: unknown = JSON.parse(content);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const engines = (parsed as Record<string, unknown>)["engines"];
          if (
            typeof engines === "object" &&
            engines !== null &&
            !Array.isArray(engines)
          ) {
            const nodeSpec = (engines as Record<string, unknown>)["node"];
            if (typeof nodeSpec === "string") {
              const majors = parseExpectedNodeMajors(nodeSpec);
              if (majors !== undefined) {
                return {
                  majors,
                  raw: nodeSpec.trim(),
                  source: "package.json (`engines.node`)",
                };
              }
            }
          }
        }
      } catch {
        // Ignore invalid package.json
      }
    }
  }

  return undefined;
}

interface LockfileIssue {
  readonly command: string;
  readonly reason: string;
  readonly fix: string;
}

function stripLeadingEnvAssignments(segment: string): string {
  let current = segment.trim();
  while (current.length > 0) {
    const envMatch = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/.exec(
      current,
    );
    if (envMatch === null) {
      break;
    }
    current = current.slice(envMatch[0].length).trimStart();
  }
  return current;
}

function stripInlineShellComment(segment: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(segment[i - 1] ?? ""))) {
      return segment.slice(0, i).trim();
    }
  }
  return segment.trim();
}

function checkShellCommandForUnfrozenInstall(rawSegment: string): LockfileIssue | null {
  const cmd = stripLeadingEnvAssignments(stripInlineShellComment(rawSegment));
  if (cmd.length === 0) {
    return null;
  }

  // pnpm install / pnpm i
  const pnpmMatch =
    /^pnpm(?:\s+(?:--[\w-]+(?:=\S+)?|-[A-Za-z](?:\s+\S+)?))*\s+(install|i)(?:\s+(.*))?$/.exec(
      cmd,
    );
  if (pnpmMatch !== null) {
    const rest = (pnpmMatch[2] ?? "").trim();
    const tokens = rest.length > 0 ? rest.split(/\s+/) : [];
    if (tokens.includes("-g") || tokens.includes("--global")) {
      return null;
    }
    const hasDisabledFrozen = tokens.some(
      (t) =>
        t === "--no-frozen-lockfile" ||
        t.toLowerCase() === "--frozen-lockfile=false",
    );
    const hasFrozen = tokens.some(
      (t) =>
        t === "--frozen-lockfile" || t.toLowerCase() === "--frozen-lockfile=true",
    );
    if (hasDisabledFrozen || !hasFrozen) {
      return {
        command: cmd,
        reason: `\`${cmd}\` does not enforce \`--frozen-lockfile\``,
        fix: "Use `pnpm install --frozen-lockfile` in CI so lockfile drift fails fast instead of mutating dependencies.",
      };
    }
    return null;
  }

  // yarn install
  const yarnMatch =
    /^yarn(?:\s+(?:--[\w-]+(?:=\S+)?|-[A-Za-z](?:\s+\S+)?))*\s+install(?:\s+(.*))?$/.exec(
      cmd,
    );
  if (yarnMatch !== null) {
    const rest = (yarnMatch[1] ?? "").trim();
    const tokens = rest.length > 0 ? rest.split(/\s+/) : [];
    const hasDisabled = tokens.some(
      (t) =>
        t === "--no-frozen-lockfile" ||
        t === "--no-immutable" ||
        t.toLowerCase() === "--frozen-lockfile=false" ||
        t.toLowerCase() === "--immutable=false",
    );
    const hasLocked = tokens.some(
      (t) =>
        t === "--frozen-lockfile" ||
        t === "--immutable" ||
        t.toLowerCase() === "--frozen-lockfile=true" ||
        t.toLowerCase() === "--immutable=true",
    );
    if (hasDisabled || !hasLocked) {
      return {
        command: cmd,
        reason: `\`${cmd}\` does not enforce \`--frozen-lockfile\` or \`--immutable\``,
        fix: "Use `yarn install --frozen-lockfile` (Yarn v1) or `yarn install --immutable` (Yarn Berry) in CI.",
      };
    }
    return null;
  }

  // npm install / npm i (only when installing from lockfile with NO package arguments)
  const npmMatch = /^npm\s+(install|i)(?:\s+(.*))?$/.exec(cmd);
  if (npmMatch !== null) {
    const rest = (npmMatch[2] ?? "").trim();
    const tokens = rest.length > 0 ? rest.split(/\s+/) : [];
    if (tokens.includes("-g") || tokens.includes("--global")) {
      return null;
    }

    let hasPackageArg = false;
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (token.length === 0) {
        continue;
      }
      if (token.startsWith("-")) {
        if (!token.includes("=") && NPM_VALUE_FLAGS.has(token)) {
          i += 1;
        }
        continue;
      }
      hasPackageArg = true;
      break;
    }

    if (!hasPackageArg) {
      return {
        command: cmd,
        reason: `\`${cmd}\` can mutate \`package-lock.json\` instead of doing a clean lockfile install`,
        fix: "Use `npm ci` in CI workflows instead of `npm install` without package arguments.",
      };
    }
  }

  return null;
}

function getRunScriptLineBase(runPair: Pair, lineCounter: LineCounter): number {
  const val = runPair.value;
  if (isScalar(val) && val.range !== null && val.range !== undefined) {
    const startLine = lineCounter.linePos(val.range[0]).line;
    if (val.type === "BLOCK_LITERAL" || val.type === "BLOCK_FOLDED") {
      return startLine + 1;
    }
    return startLine;
  }
  return getNodeLine(runPair, lineCounter);
}

function isReleaseOrDeployWorkflow(relPath: string, docMap: YAMLMap): boolean {
  const base = path.posix.basename(toPosixPath(relPath));
  const stem = base.replace(/\.ya?ml$/i, "");
  if (RELEASE_WORKFLOW_STEM_PATTERN.test(stem)) {
    return true;
  }
  const namePair = getMapPair(docMap, "name");
  const workflowName =
    namePair !== undefined ? getScalarString(namePair.value) : undefined;
  if (
    workflowName !== undefined &&
    RELEASE_WORKFLOW_NAME_PATTERN.test(workflowName)
  ) {
    return true;
  }
  return false;
}

interface ConcurrencyCheckOutcome {
  readonly hasSafeCancelInProgressFalse: boolean;
  readonly flagged: boolean;
}

function checkConcurrencyBlock(
  relPath: string,
  scopeLabel: string,
  concurrencyPair: Pair,
  lineCounter: LineCounter,
  severity: Severity,
  violations: Violation[],
): ConcurrencyCheckOutcome {
  const concLine = getNodeLine(concurrencyPair, lineCounter);
  if (!isMap(concurrencyPair.value)) {
    violations.push({
      code: OPS_003_CODE,
      severity,
      file: relPath,
      line: concLine,
      message: `${scopeLabel} configures \`concurrency\` without explicit \`cancel-in-progress: false\`.`,
      fix: "Use the mapping form of `concurrency` and explicitly set `cancel-in-progress: false` so in-flight releases/deployments are never aborted mid-flight.",
      docsUrl: OPS_003_DOCS_URL,
    });
    return { hasSafeCancelInProgressFalse: false, flagged: true };
  }

  const cancelPair = getMapPair(concurrencyPair.value, "cancel-in-progress");
  if (cancelPair === undefined) {
    violations.push({
      code: OPS_003_CODE,
      severity,
      file: relPath,
      line: concLine,
      message: `${scopeLabel} configures \`concurrency\` without \`cancel-in-progress: false\`.`,
      fix: "Explicitly set `cancel-in-progress: false` inside `concurrency:` to prevent cancelling active releases/deployments.",
      docsUrl: OPS_003_DOCS_URL,
    });
    return { hasSafeCancelInProgressFalse: false, flagged: true };
  }

  const cancelBool = getScalarBoolean(cancelPair.value);
  if (cancelBool === true) {
    violations.push({
      code: OPS_003_CODE,
      severity,
      file: relPath,
      line: getNodeLine(cancelPair, lineCounter),
      message: `${scopeLabel} sets \`concurrency.cancel-in-progress: true\`, which can abort in-flight releases or deployments.`,
      fix: "Set `cancel-in-progress: false` for release/deploy/publish workflows so active deployments finish cleanly.",
      docsUrl: OPS_003_DOCS_URL,
    });
    return { hasSafeCancelInProgressFalse: false, flagged: true };
  }

  if (cancelBool === false) {
    return { hasSafeCancelInProgressFalse: true, flagged: false };
  }

  // Expression or non-boolean value for cancel-in-progress on a release workflow
  violations.push({
    code: OPS_003_CODE,
    severity,
    file: relPath,
    line: getNodeLine(cancelPair, lineCounter),
    message: `${scopeLabel} does not explicitly set \`concurrency.cancel-in-progress: false\`.`,
    fix: "Set `cancel-in-progress: false` literally on release/deploy/publish workflows.",
    docsUrl: OPS_003_DOCS_URL,
  });
  return { hasSafeCancelInProgressFalse: false, flagged: true };
}

function scanWorkflowFile(
  absPath: string,
  relPath: string,
  expectedNode: ExpectedNodeVersion | undefined,
  severity: Severity,
  violations: Violation[],
): void {
  const content = readTextFileSafe(absPath);
  if (content === undefined) {
    return;
  }

  // Check C: `# zizmor: ignore` suppressions on raw lines (works even on comments)
  const rawLines = content.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i] ?? "";
    if (ZIZMOR_IGNORE_PATTERN.test(rawLine)) {
      violations.push({
        code: OPS_003_CODE,
        severity,
        file: relPath,
        line: i + 1,
        message:
          "Workflow suppresses static security analysis with `# zizmor: ignore`.",
        fix: "Fix the underlying GitHub Actions security finding (e.g. pin actions to commit SHAs, minimize `permissions`, avoid unsafe expression interpolation) instead of suppressing zizmor.",
        docsUrl: OPS_003_DOCS_URL,
      });
    }
  }

  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { lineCounter });
  if (!isMap(doc.contents)) {
    return;
  }

  const isRelease = isReleaseOrDeployWorkflow(relPath, doc.contents);
  let releaseHasSafeConcurrency = false;
  let releaseConcurrencyFlagged = false;

  if (isRelease) {
    const topConcurrency = getMapPair(doc.contents, "concurrency");
    if (topConcurrency !== undefined) {
      const outcome = checkConcurrencyBlock(
        relPath,
        "Release/deploy workflow",
        topConcurrency,
        lineCounter,
        severity,
        violations,
      );
      releaseHasSafeConcurrency =
        releaseHasSafeConcurrency || outcome.hasSafeCancelInProgressFalse;
      releaseConcurrencyFlagged = releaseConcurrencyFlagged || outcome.flagged;
    }
  }

  const jobsPair = getMapPair(doc.contents, "jobs");
  if (jobsPair !== undefined && isMap(jobsPair.value)) {
    for (const jobPair of jobsPair.value.items) {
      const jobId = getScalarString(jobPair.key);
      if (jobId === undefined || !isMap(jobPair.value)) {
        continue;
      }

      const jobMap = jobPair.value;
      const usesPair = getMapPair(jobMap, "uses");
      const stepsPair = getMapPair(jobMap, "steps");
      const runsOnPair = getMapPair(jobMap, "runs-on");
      const isReusableCaller =
        usesPair !== undefined &&
        stepsPair === undefined &&
        runsOnPair === undefined;

      // Check A: `timeout-minutes` on every non-reusable-caller job
      if (!isReusableCaller) {
        const timeoutPair = getMapPair(jobMap, "timeout-minutes");
        if (timeoutPair === undefined) {
          violations.push({
            code: OPS_003_CODE,
            severity,
            file: relPath,
            line: getNodeLine(jobPair, lineCounter),
            message: `Job \`${jobId}\` is missing \`timeout-minutes\` (defaults to 360 minutes on GitHub Actions).`,
            fix: `Add an explicit \`timeout-minutes\` (e.g. \`timeout-minutes: 15\`) to job \`${jobId}\` to prevent hung jobs from burning CI minutes.`,
            docsUrl: OPS_003_DOCS_URL,
          });
        } else {
          const timeoutRaw = getScalarString(timeoutPair.value);
          if (timeoutRaw !== undefined && !timeoutRaw.includes("${{")) {
            const parsedNum = Number(timeoutRaw);
            if (!Number.isNaN(parsedNum) && parsedNum <= 0) {
              violations.push({
                code: OPS_003_CODE,
                severity,
                file: relPath,
                line: getNodeLine(timeoutPair, lineCounter),
                message: `Job \`${jobId}\` has non-positive \`timeout-minutes: ${timeoutRaw}\`.`,
                fix: `Set a positive \`timeout-minutes\` value on job \`${jobId}\`.`,
                docsUrl: OPS_003_DOCS_URL,
              });
            }
          }
        }
      }

      // Check E (job-level concurrency on release/deploy workflows)
      if (isRelease) {
        const jobConcurrency = getMapPair(jobMap, "concurrency");
        if (jobConcurrency !== undefined) {
          const outcome = checkConcurrencyBlock(
            relPath,
            `Release/deploy job \`${jobId}\``,
            jobConcurrency,
            lineCounter,
            severity,
            violations,
          );
          releaseHasSafeConcurrency =
            releaseHasSafeConcurrency || outcome.hasSafeCancelInProgressFalse;
          releaseConcurrencyFlagged =
            releaseConcurrencyFlagged || outcome.flagged;
        }
      }

      // Inspect steps for Check B (lockfile installs) & Check D (node-version parity)
      if (stepsPair !== undefined && isSeq(stepsPair.value)) {
        for (const stepNode of stepsPair.value.items) {
          if (!isMap(stepNode)) {
            continue;
          }

          // Check B: lockfile-respecting installs in `run:`
          const runPair = getMapPair(stepNode, "run");
          const runScript =
            runPair !== undefined ? getScalarString(runPair.value) : undefined;
          if (runPair !== undefined && runScript !== undefined) {
            const baseLine = getRunScriptLineBase(runPair, lineCounter);
            const scriptLines = runScript.split(/\r?\n/);
            for (let idx = 0; idx < scriptLines.length; idx += 1) {
              const lineText = (scriptLines[idx] ?? "").trim();
              if (lineText.length === 0 || lineText.startsWith("#")) {
                continue;
              }
              const segments = lineText.split(/\s*(?:&&|\|\||;)\s*/);
              for (const segment of segments) {
                const issue = checkShellCommandForUnfrozenInstall(segment);
                if (issue !== null) {
                  violations.push({
                    code: OPS_003_CODE,
                    severity,
                    file: relPath,
                    line: baseLine + idx,
                    message: `Job \`${jobId}\` runs ${issue.reason}.`,
                    fix: issue.fix,
                    docsUrl: OPS_003_DOCS_URL,
                  });
                }
              }
            }
          }

          // Check D: actions/setup-node `node-version` parity
          if (expectedNode !== undefined) {
            const stepUsesPair = getMapPair(stepNode, "uses");
            const stepUses =
              stepUsesPair !== undefined
                ? getScalarString(stepUsesPair.value)?.trim()
                : undefined;
            if (stepUses !== undefined && SETUP_NODE_USES_PATTERN.test(stepUses)) {
              const withPair = getMapPair(stepNode, "with");
              if (withPair !== undefined && isMap(withPair.value)) {
                const nodeVersionFilePair = getMapPair(
                  withPair.value,
                  "node-version-file",
                );
                const nodeVersionPair = getMapPair(withPair.value, "node-version");
                if (
                  nodeVersionFilePair === undefined &&
                  nodeVersionPair !== undefined
                ) {
                  const wfNodeRaw = getScalarString(nodeVersionPair.value)?.trim();
                  if (
                    wfNodeRaw !== undefined &&
                    wfNodeRaw.length > 0 &&
                    !wfNodeRaw.includes("${{")
                  ) {
                    const wfMajor = parseSingleNodeMajor(wfNodeRaw);
                    if (
                      wfMajor !== undefined &&
                      !matchesExpectedNodeVersion(wfMajor, expectedNode)
                    ) {
                      const expectedDisplay = [...expectedNode.majors]
                        .sort((a, b) => a - b)
                        .join(" or ");
                      violations.push({
                        code: OPS_003_CODE,
                        severity,
                        file: relPath,
                        line: getNodeLine(nodeVersionPair, lineCounter),
                        message: `Job \`${jobId}\` configures \`actions/setup-node\` with \`node-version: ${wfNodeRaw}\` (Node ${wfMajor}), which drifts from ${expectedNode.source} (\`${expectedNode.raw}\`, Node ${expectedDisplay}).`,
                        fix: `Update \`node-version\` to match ${expectedNode.source} or switch to \`node-version-file\` (e.g. \`.nvmrc\` or \`.node-version\`) as the single source of truth.`,
                        docsUrl: OPS_003_DOCS_URL,
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  if (isRelease && !releaseHasSafeConcurrency && !releaseConcurrencyFlagged) {
    violations.push({
      code: OPS_003_CODE,
      severity,
      file: relPath,
      line: 1,
      message:
        "Release/deploy/publish workflow does not configure `concurrency` with `cancel-in-progress: false`.",
      fix: "Add a top-level (or job-level) `concurrency:` block with `cancel-in-progress: false` so concurrent release/deploy runs queue instead of overlapping or cancelling.",
      docsUrl: OPS_003_DOCS_URL,
    });
  }
}

export const opsGithubActionsHygieneRule: Rule = {
  code: OPS_003_CODE,
  tier: "arch",
  defaultSeverity: "warn",
  title: "Enforce GitHub Actions timeout, lockfile, zizmor, Node parity, and release concurrency hygiene",
  description:
    "Audits `.github/workflows/*.{yml,yaml}`: requires `timeout-minutes` on every non-reusable job, requires lockfile-safe installs (`pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`/`--immutable`, `npm ci`), flags `# zizmor: ignore` suppressions, checks literal `actions/setup-node` `node-version` parity against `.node-version`/`.nvmrc`/`package.json` `engines.node`, and requires `concurrency.cancel-in-progress: false` on release/deploy/publish workflows.",
  remediation: OPS_003_REMEDIATION,
  configKeys: ["tiers.arch", "rules.OPS-003", "ignore"],
  examples: {
    lang: "yaml",
    bad: [
      "name: Release",
      "concurrency:",
      "  group: release",
      "  cancel-in-progress: true",
      "jobs:",
      "  publish:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:",
      "          node-version: 20",
      "      - run: pnpm install",
    ].join("\n"),
    good: [
      "name: Release",
      "concurrency:",
      "  group: release",
      "  cancel-in-progress: false",
      "jobs:",
      "  publish:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 15",
      "    steps:",
      "      - uses: actions/setup-node@v4",
      "        with:",
      "          node-version-file: .nvmrc",
      "      - run: pnpm install --frozen-lockfile",
    ].join("\n"),
  },
  docsUrl: OPS_003_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const workflowFiles = resolveTargetFiles(context, {
      predicate: isGithubWorkflowFile,
    });
    if (workflowFiles.length === 0) {
      return [];
    }

    const expectedNode = readExpectedNodeVersion(context.cwd);
    const violations: Violation[] = [];

    for (const relPath of workflowFiles) {
      const absPath = resolveSafePathWithinCwd(context.cwd, relPath);
      if (absPath === null) {
        continue;
      }
      scanWorkflowFile(
        absPath,
        relPath,
        expectedNode,
        context.severity,
        violations,
      );
    }

    return violations.sort((a, b) => {
      const fileCmp = a.file.localeCompare(b.file);
      if (fileCmp !== 0) {
        return fileCmp;
      }
      return (a.line ?? 0) - (b.line ?? 0);
    });
  },
};
