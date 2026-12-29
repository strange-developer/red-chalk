import { existsSync } from "node:fs";
import path from "node:path";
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

const OPS_001_CODE = "OPS-001";
const OPS_001_DOCS_URL = formatRuleDocsUrl(OPS_001_CODE);

const OPS_001_REMEDIATION =
  "Run the final container stage as a non-root USER, launch the process directly in exec form (or via tini/dumb-init) instead of shell/package-manager wrappers, point HEALTHCHECK at a liveness endpoint with AbortSignal.timeout/AbortController when using fetch, and maintain a .dockerignore excluding .env*, *.pem, *.key, and *.dump.";

const DOCKERFILE_BASENAME_PATTERN = /^(?:dockerfile(?:\..+)?|.+\.dockerfile)$/i;
const NONROOT_TAG_PATTERN = /(?:^|[-_.])nonroot$/i;
const READINESS_PROBE_PATTERN =
  /\/(?:ready|readiness|readyz)(?:[/?#"'`\s)]|$)/i;
const FETCH_CALL_PATTERN = /\bfetch\s*\(/;
const FETCH_TIMEOUT_PATTERN = /\b(?:AbortSignal\s*\.\s*timeout|AbortController)\b/;

const SIGNAL_SWALLOWING_BINARIES = new Set([
  "sh",
  "bash",
  "dash",
  "ash",
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "corepack",
]);

const INIT_REAPER_BINARIES = new Set(["tini", "dumb-init", "docker-init"]);

export interface DockerfileInstruction {
  readonly keyword: string;
  readonly args: string;
  readonly line: number;
}

export interface DockerfileStage {
  readonly fromLine: number;
  readonly image: string;
  readonly alias?: string;
  readonly instructions: readonly DockerfileInstruction[];
}

export function isDockerfilePath(relPath: string): boolean {
  const base = path.posix.basename(toPosixPath(relPath));
  return DOCKERFILE_BASENAME_PATTERN.test(base);
}

export function parseDockerfileInstructions(
  content: string,
): readonly DockerfileInstruction[] {
  const rawLines = content.split(/\r?\n/);
  let escapeChar = "\\";

  // Check parser directives at the very top of the file (# escape=...)
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (!trimmed.startsWith("#")) {
      break;
    }
    const directiveMatch = /^#\s*escape\s*=\s*([\\`])\s*$/i.exec(trimmed);
    if (directiveMatch !== null && directiveMatch[1] !== undefined) {
      escapeChar = directiveMatch[1];
    }
  }

  const instructions: DockerfileInstruction[] = [];
  let currentLineStart = -1;
  let buffer = "";

  const flush = (): void => {
    const trimmed = buffer.trim();
    if (trimmed.length > 0 && currentLineStart > 0) {
      const match = /^([A-Za-z]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
      if (match !== null && match[1] !== undefined) {
        instructions.push({
          keyword: match[1].toUpperCase(),
          args: (match[2] ?? "").trim(),
          line: currentLineStart,
        });
      }
    }
    currentLineStart = -1;
    buffer = "";
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i] ?? "";
    const trimmedStart = rawLine.trimStart();

    // Comments inside or outside continuations are ignored by Docker/BuildKit.
    if (trimmedStart.startsWith("#")) {
      continue;
    }

    if (currentLineStart === -1) {
      if (trimmedStart.length === 0) {
        continue;
      }
      currentLineStart = i + 1;
    }

    const withoutTrailingSpaces = rawLine.replace(/[ \t]+$/, "");
    if (withoutTrailingSpaces.endsWith(escapeChar)) {
      const piece = withoutTrailingSpaces.slice(0, -1);
      buffer += `${piece} `;
    } else {
      buffer += rawLine;
      flush();
    }
  }

  if (currentLineStart !== -1) {
    flush();
  }

  return instructions;
}

function parseFromArgs(args: string): { readonly image: string; readonly alias?: string } {
  const tokens = args.split(/\s+/).filter((t) => t.length > 0);
  let idx = 0;
  while (idx < tokens.length && (tokens[idx] ?? "").startsWith("--")) {
    idx += 1;
  }
  const image = tokens[idx] ?? "";
  let alias: string | undefined;
  if (
    idx + 2 < tokens.length &&
    (tokens[idx + 1] ?? "").toUpperCase() === "AS"
  ) {
    alias = tokens[idx + 2];
  }
  return alias !== undefined ? { image, alias } : { image };
}

export function splitDockerfileStages(
  instructions: readonly DockerfileInstruction[],
): readonly DockerfileStage[] {
  const stages: {
    fromLine: number;
    image: string;
    alias?: string;
    instructions: DockerfileInstruction[];
  }[] = [];

  for (const inst of instructions) {
    if (inst.keyword === "FROM") {
      const parsed = parseFromArgs(inst.args);
      stages.push({
        fromLine: inst.line,
        image: parsed.image,
        ...(parsed.alias !== undefined ? { alias: parsed.alias } : {}),
        instructions: [inst],
      });
    } else if (stages.length > 0) {
      const current = stages[stages.length - 1];
      if (current !== undefined) {
        current.instructions.push(inst);
      }
    }
  }

  return stages;
}

function isNonRootBaseImage(image: string): boolean {
  const withoutDigest = image.split("@")[0] ?? image;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon <= lastSlash) {
    return false;
  }
  const tag = withoutDigest.slice(lastColon + 1);
  return NONROOT_TAG_PATTERN.test(tag);
}

function isRootUserSpec(userArgs: string): boolean {
  const trimmed = userArgs.trim();
  if (trimmed.length === 0) {
    return true;
  }
  const userPart = (trimmed.split(":")[0] ?? "").trim().toLowerCase();
  return userPart === "root" || userPart === "0";
}

function parseJsonStringArray(raw: string): readonly string[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      Array.isArray(parsed) &&
      parsed.every((item): item is string => typeof item === "string")
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function getBinaryBasename(executable: string): string {
  const normalized = executable.replaceAll("\\", "/").trim();
  const base = path.posix.basename(normalized);
  return base.toLowerCase();
}

function extractHealthcheckCommand(args: string): string | null {
  const trimmed = args.trim();
  if (/^NONE\b/i.test(trimmed)) {
    return null;
  }
  const cmdMatch = /(?:^|\s)CMD\s+([\s\S]+)$/i.exec(trimmed);
  if (cmdMatch === null || cmdMatch[1] === undefined) {
    return null;
  }
  return cmdMatch[1].trim();
}

function stageInheritsNonRootUser(
  stage: DockerfileStage,
  stages: readonly DockerfileStage[],
): boolean {
  const stageByAlias = new Map<string, DockerfileStage>();
  for (const candidate of stages) {
    if (candidate.alias !== undefined) {
      stageByAlias.set(candidate.alias.toLowerCase(), candidate);
    }
  }

  let current: DockerfileStage | undefined = stage;
  const visited = new Set<DockerfileStage>();
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    const userInstructions = current.instructions.filter(
      (inst) => inst.keyword === "USER",
    );
    if (userInstructions.length > 0) {
      const lastUser = userInstructions[userInstructions.length - 1];
      return lastUser !== undefined && !isRootUserSpec(lastUser.args);
    }
    if (isNonRootBaseImage(current.image)) {
      return true;
    }
    current = stageByAlias.get(current.image.toLowerCase());
  }
  return false;
}

function checkStageHygiene(
  relPath: string,
  stage: DockerfileStage,
  allStages: readonly DockerfileStage[],
  severity: Severity,
  violations: Violation[],
): void {
  // Check A: Non-root USER in final stage (respecting inherited USER from parent FROM <stage>)
  const userInstructions = stage.instructions.filter(
    (inst) => inst.keyword === "USER",
  );
  if (userInstructions.length === 0) {
    if (!stageInheritsNonRootUser(stage, allStages)) {
      violations.push({
        code: OPS_001_CODE,
        severity,
        file: relPath,
        line: stage.fromLine,
        message: `Final stage (\`FROM ${stage.image}\`) has no \`USER\` instruction and will run as root.`,
        fix: "Add a non-root `USER` instruction (e.g. `USER node` or `USER 1001:1001`) in the final stage, or use a `:nonroot` base image.",
        docsUrl: OPS_001_DOCS_URL,
      });
    }
  } else {
    const lastUser = userInstructions[userInstructions.length - 1];
    if (lastUser !== undefined && isRootUserSpec(lastUser.args)) {
      violations.push({
        code: OPS_001_CODE,
        severity,
        file: relPath,
        line: lastUser.line,
        message: `Final stage ends with root user \`USER ${lastUser.args}\`.`,
        fix: "Switch the final `USER` instruction to a non-root user (e.g. `USER node` or `USER 1001:1001`) before starting the container.",
        docsUrl: OPS_001_DOCS_URL,
      });
    }
  }

  // Check B: PID-1 signal-swallowing ENTRYPOINT / CMD in final stage
  const entrypoints = stage.instructions.filter(
    (inst) => inst.keyword === "ENTRYPOINT",
  );
  const lastEntrypoint =
    entrypoints.length > 0 ? entrypoints[entrypoints.length - 1] : undefined;

  const cmds = stage.instructions.filter((inst) => inst.keyword === "CMD");
  const lastCmd = cmds.length > 0 ? cmds[cmds.length - 1] : undefined;

  let hasInitReaper = false;
  let hasExecEntrypoint = false;

  if (lastEntrypoint !== undefined) {
    const epArray = parseJsonStringArray(lastEntrypoint.args);
    if (epArray !== null && epArray.length > 0) {
      hasExecEntrypoint = true;
      const firstBin = getBinaryBasename(epArray[0] ?? "");
      if (INIT_REAPER_BINARIES.has(firstBin)) {
        hasInitReaper = true;
      } else if (SIGNAL_SWALLOWING_BINARIES.has(firstBin)) {
        violations.push({
          code: OPS_001_CODE,
          severity,
          file: relPath,
          line: lastEntrypoint.line,
          message: `Final stage \`ENTRYPOINT\` invokes signal-swallowing wrapper \`${epArray[0] ?? firstBin}\` as PID 1.`,
          fix: 'Run the application binary directly in exec form (e.g. `ENTRYPOINT ["node", "dist/server.js"]`) or wrap with `ENTRYPOINT ["tini", "--"]`.',
          docsUrl: OPS_001_DOCS_URL,
        });
      }
    } else if (lastEntrypoint.args.trim().length > 0) {
      violations.push({
        code: OPS_001_CODE,
        severity,
        file: relPath,
        line: lastEntrypoint.line,
        message:
          "Final stage uses shell-form `ENTRYPOINT`, which runs under `/bin/sh -c` as PID 1 and swallows SIGTERM.",
        fix: 'Use JSON exec form (e.g. `ENTRYPOINT ["node", "dist/server.js"]` or `ENTRYPOINT ["tini", "--"]`) instead of shell form.',
        docsUrl: OPS_001_DOCS_URL,
      });
    }
  }

  if (lastCmd !== undefined && !hasInitReaper) {
    const cmdArray = parseJsonStringArray(lastCmd.args);
    if (cmdArray !== null && cmdArray.length > 0) {
      const firstBin = getBinaryBasename(cmdArray[0] ?? "");
      if (!hasExecEntrypoint && SIGNAL_SWALLOWING_BINARIES.has(firstBin)) {
        violations.push({
          code: OPS_001_CODE,
          severity,
          file: relPath,
          line: lastCmd.line,
          message: `Final stage \`CMD\` invokes signal-swallowing wrapper \`${cmdArray[0] ?? firstBin}\` as PID 1.`,
          fix: 'Invoke Node directly in exec form (e.g. `CMD ["node", "dist/server.js"]`) or add `ENTRYPOINT ["tini", "--"]`.',
          docsUrl: OPS_001_DOCS_URL,
        });
      }
    } else if (lastCmd.args.trim().length > 0) {
      violations.push({
        code: OPS_001_CODE,
        severity,
        file: relPath,
        line: lastCmd.line,
        message:
          "Final stage uses shell-form `CMD`, which runs under `/bin/sh -c` as PID 1 and swallows SIGTERM.",
        fix: 'Use JSON exec form (e.g. `CMD ["node", "dist/server.js"]`) instead of shell-form `CMD`.',
        docsUrl: OPS_001_DOCS_URL,
      });
    }
  }

  // Check C: HEALTHCHECK hygiene in final stage
  const healthchecks = stage.instructions.filter(
    (inst) => inst.keyword === "HEALTHCHECK",
  );
  const lastHealthcheck =
    healthchecks.length > 0 ? healthchecks[healthchecks.length - 1] : undefined;

  if (lastHealthcheck !== undefined) {
    const hcCmd = extractHealthcheckCommand(lastHealthcheck.args);
    if (hcCmd !== null) {
      if (READINESS_PROBE_PATTERN.test(hcCmd)) {
        violations.push({
          code: OPS_001_CODE,
          severity,
          file: relPath,
          line: lastHealthcheck.line,
          message:
            "Final stage `HEALTHCHECK` targets a readiness endpoint (`/ready`, `/readiness`, `/readyz`) instead of a liveness probe.",
          fix: "Point Docker `HEALTHCHECK` at a lightweight liveness endpoint (e.g. `/health`, `/healthz`, or `/livez`) so transient dependency outages do not trigger container restart loops.",
          docsUrl: OPS_001_DOCS_URL,
        });
      }

      if (FETCH_CALL_PATTERN.test(hcCmd) && !FETCH_TIMEOUT_PATTERN.test(hcCmd)) {
        violations.push({
          code: OPS_001_CODE,
          severity,
          file: relPath,
          line: lastHealthcheck.line,
          message:
            "Final stage `HEALTHCHECK` calls `fetch(...)` without `AbortSignal.timeout` or `AbortController`.",
          fix: "Pass `{ signal: AbortSignal.timeout(3000) }` (or an `AbortController` timeout) to `fetch(...)` inside `HEALTHCHECK` so hung probes exit cleanly.",
          docsUrl: OPS_001_DOCS_URL,
        });
      }
    }
  }
}

interface DockerignoreCoverage {
  readonly env: boolean;
  readonly pem: boolean;
  readonly key: boolean;
  readonly dump: boolean;
}

function normalizeIgnoreEntry(rawLine: string): string {
  return rawLine.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function stripLeadingWildcardSlash(pattern: string): string {
  let out = pattern;
  while (out.startsWith("/")) {
    out = out.slice(1);
  }
  while (out.startsWith("**/")) {
    out = out.slice(3);
  }
  return out;
}

function analyzeDockerignore(content: string): DockerignoreCoverage {
  const positiveEntries: string[] = [];
  const negatedEntries: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("!")) {
      const normalized = normalizeIgnoreEntry(trimmed.slice(1));
      if (normalized.length > 0) {
        negatedEntries.push(normalized);
      }
    } else {
      const normalized = normalizeIgnoreEntry(trimmed);
      if (normalized.length > 0) {
        positiveEntries.push(normalized);
      }
    }
  }

  const hasIgnoreAll = positiveEntries.some((entry) => {
    const s = stripLeadingWildcardSlash(entry);
    return s === "*" || s === "**";
  });

  const isNegated = (matcher: (stripped: string) => boolean): boolean =>
    negatedEntries.some((entry) => matcher(stripLeadingWildcardSlash(entry)));

  const coversEnvWildcard =
    (hasIgnoreAll &&
      !isNegated((s) => s === ".env" || s === ".env*" || s === ".env.*" || s === "*.env")) ||
    positiveEntries.some((entry) => {
      const s = stripLeadingWildcardSlash(entry).toLowerCase();
      return s === ".env*" || s === "*.env*" || s === ".env.*";
    });

  // Bare `.env` alone leaks `.env.local`/`.env.production`; bare `.env.*` alone leaks `.env`.
  const hasBareEnvOrWildcard =
    (hasIgnoreAll &&
      !isNegated((s) => s === ".env" || s === ".env*" || s === "*.env")) ||
    positiveEntries.some((entry) => {
      const s = stripLeadingWildcardSlash(entry).toLowerCase();
      return s === ".env*" || s === ".env" || s === "*.env" || s === "*.env*";
    });

  const coversEnv = coversEnvWildcard && hasBareEnvOrWildcard;

  const coversPem =
    (hasIgnoreAll && !isNegated((s) => s.toLowerCase() === "*.pem")) ||
    positiveEntries.some((entry) => {
      const s = stripLeadingWildcardSlash(entry).toLowerCase();
      return s === "*.pem" || s === "*.pem*";
    });

  const coversKey =
    (hasIgnoreAll && !isNegated((s) => s.toLowerCase() === "*.key")) ||
    positiveEntries.some((entry) => {
      const s = stripLeadingWildcardSlash(entry).toLowerCase();
      return s === "*.key" || s === "*.key*";
    });

  const coversDump =
    (hasIgnoreAll && !isNegated((s) => s.toLowerCase() === "*.dump")) ||
    positiveEntries.some((entry) => {
      const s = stripLeadingWildcardSlash(entry).toLowerCase();
      return s === "*.dump" || s === "*.dump*";
    });

  return {
    env: coversEnv && hasBareEnvOrWildcard,
    pem: coversPem,
    key: coversKey,
    dump: coversDump,
  };
}

function checkDockerignoreForDockerfile(
  cwd: string,
  dockerfileRelPath: string,
  severity: Severity,
  checkedPaths: Set<string>,
  violations: Violation[],
): void {
  const dir = path.posix.dirname(toPosixPath(dockerfileRelPath));
  const localCandidate =
    dir === "." || dir === "" ? ".dockerignore" : `${dir}/.dockerignore`;
  const rootCandidate = ".dockerignore";

  const localSafe = resolveSafePathWithinCwd(cwd, localCandidate);
  const rootSafe =
    localCandidate === rootCandidate
      ? localSafe
      : resolveSafePathWithinCwd(cwd, rootCandidate);

  let targetRelPath: string | null = null;
  let targetAbsPath: string | null = null;

  if (localSafe !== null && existsSync(localSafe)) {
    targetRelPath = localCandidate;
    targetAbsPath = localSafe;
  } else if (rootSafe !== null && existsSync(rootSafe)) {
    targetRelPath = rootCandidate;
    targetAbsPath = rootSafe;
  }

  if (targetRelPath === null || targetAbsPath === null) {
    const missingKey = "__missing__:.dockerignore";
    if (checkedPaths.has(missingKey)) {
      return;
    }
    checkedPaths.add(missingKey);
    violations.push({
      code: OPS_001_CODE,
      severity,
      file: ".dockerignore",
      line: 1,
      message: `Missing \`.dockerignore\` for \`${dockerfileRelPath}\`; secrets and dump files may leak into the Docker build context.`,
      fix: "Create a `.dockerignore` file excluding at least `.env*`, `*.pem`, `*.key`, and `*.dump`.",
      docsUrl: OPS_001_DOCS_URL,
    });
    return;
  }

  if (checkedPaths.has(targetRelPath)) {
    return;
  }
  checkedPaths.add(targetRelPath);

  const content = readTextFileSafe(targetAbsPath);
  if (content === undefined) {
    return;
  }

  const coverage = analyzeDockerignore(content);
  const missing: string[] = [];
  if (!coverage.env) {
    missing.push(".env*");
  }
  if (!coverage.pem) {
    missing.push("*.pem");
  }
  if (!coverage.key) {
    missing.push("*.key");
  }
  if (!coverage.dump) {
    missing.push("*.dump");
  }

  if (missing.length > 0) {
    violations.push({
      code: OPS_001_CODE,
      severity,
      file: targetRelPath,
      line: 1,
      message: `\`${targetRelPath}\` does not exclude sensitive files: ${missing.map((m) => `\`${m}\``).join(", ")}.`,
      fix: `Add ${missing.map((m) => `\`${m}\``).join(", ")} to \`${targetRelPath}\` so secrets, private keys, and database dumps never enter the Docker build context.`,
      docsUrl: OPS_001_DOCS_URL,
    });
  }
}

export const opsDockerfileHygieneRule: Rule = {
  code: OPS_001_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title: "Enforce final-stage Node Dockerfile & .dockerignore hygiene",
  description:
    "Audits final-stage Dockerfile hardening and `.dockerignore` secret hygiene: requires a non-root `USER` (or `:nonroot` base image), forbids PID-1 signal-swallowing shell/package-manager `CMD`/`ENTRYPOINT` wrappers unless guarded by `tini`/`dumb-init`, requires `HEALTHCHECK` probes to target liveness endpoints and bound `fetch(...)` with `AbortSignal.timeout`/`AbortController`, and requires `.dockerignore` to exclude `.env*`, `*.pem`, `*.key`, and `*.dump`.",
  remediation: OPS_001_REMEDIATION,
  configKeys: ["tiers.arch", "rules.OPS-001", "ignore"],
  examples: {
    lang: "dockerfile",
    bad: [
      "FROM node:22-alpine",
      "WORKDIR /app",
      "COPY . .",
      'HEALTHCHECK CMD node -e "fetch(\'http://localhost:3000/ready\')"',
      'CMD ["npm", "start"]',
    ].join("\n"),
    good: [
      "FROM node:22-alpine",
      "WORKDIR /app",
      "COPY --chown=node:node dist ./dist",
      "USER node",
      'HEALTHCHECK CMD node -e "fetch(\'http://localhost:3000/healthz\', { signal: AbortSignal.timeout(3000) }).then(r => process.exit(r.ok ? 0 : 1))"',
      'CMD ["node", "dist/server.js"]',
    ].join("\n"),
  },
  docsUrl: OPS_001_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const dockerfiles = resolveTargetFiles(context, {
      predicate: isDockerfilePath,
    });
    if (dockerfiles.length === 0) {
      return [];
    }

    const violations: Violation[] = [];
    const checkedDockerignores = new Set<string>();

    for (const relPath of dockerfiles) {
      const absPath = resolveSafePathWithinCwd(context.cwd, relPath);
      if (absPath === null) {
        continue;
      }
      const content = readTextFileSafe(absPath);
      if (content === undefined) {
        continue;
      }

      const instructions = parseDockerfileInstructions(content);
      const stages = splitDockerfileStages(instructions);
      const finalStage =
        stages.length > 0 ? stages[stages.length - 1] : undefined;
      if (finalStage !== undefined) {
        checkStageHygiene(
          relPath,
          finalStage,
          stages,
          context.severity,
          violations,
        );
      }

      checkDockerignoreForDockerfile(
        context.cwd,
        relPath,
        context.severity,
        checkedDockerignores,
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
