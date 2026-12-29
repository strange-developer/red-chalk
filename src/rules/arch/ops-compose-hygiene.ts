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

const OPS_002_CODE = "OPS-002";
const OPS_002_DOCS_URL = formatRuleDocsUrl(OPS_002_CODE);

const OPS_002_REMEDIATION =
  "Pin all Docker Compose service images to explicit version tags (or digests) instead of `:latest` or untagged images, bind database/cache ports explicitly to `127.0.0.1:` (or `host_ip: \"127.0.0.1\"`), and keep Postgres/Redis/Valkey image `major.minor` versions aligned between Compose files and `.github/workflows/*.{yml,yaml}`.";

const COMPOSE_BASENAME_PATTERN = /^(?:docker-)?compose(?:[._-].+)?\.ya?ml$/i;
const GITHUB_WORKFLOW_PATH_PATTERN = /^\.github\/workflows\/[^/]+\.ya?ml$/i;

const PURE_VAR_IMAGE_PATTERN = /^\$(?:\{[^}]+\}|[A-Za-z_][A-Za-z0-9_]*)$/;
const DIGEST_PATTERN = /@[a-z0-9]+:[a-f0-9]+/i;
const LATEST_SUFFIX_PATTERN = /:latest(?:\})?$/i;

const DB_CACHE_IMAGE_PATTERN =
  /(?:^|\/|-)(?:postgres(?:ql)?|postgis|timescaledb(?:-ha)?|pgvector|redis(?:-stack(?:-server)?)?|valkey|mysql|mariadb|mongo(?:db)?)(?:$|\/|-)/i;
const DB_CACHE_SERVICE_NAME_PATTERN =
  /^(?:.*[-_])?(?:postgres(?:ql)?|postgis|timescaledb|pgvector|redis|valkey|mysql|mariadb|mongo(?:db)?)(?:[-_]\d+)?$/i;

const LOOPBACK_SHORT_PORT_PATTERN =
  /^(?:127\.0\.0\.1|localhost|\[::1\]|\$\{[^}:]+:-(?:127\.0\.0\.1|localhost|\[::1\]|::1)\}|\$\{[^}:]+-(?:127\.0\.0\.1|localhost|\[::1\]|::1)\}):/i;
const LOOPBACK_HOST_IP_PATTERN =
  /^(?:127\.0\.0\.1|localhost|::1|\[::1\]|\$\{[^}:]+:-(?:127\.0\.0\.1|localhost|\[::1\]|::1)\}|\$\{[^}:]+-(?:127\.0\.0\.1|localhost|\[::1\]|::1)\})$/i;

type TrackedEngine = "postgres" | "redis" | "valkey";

interface EngineImageVersion {
  readonly engine: TrackedEngine;
  readonly major: number;
  readonly minor?: number;
  readonly label: string;
  readonly rawImage: string;
}

interface ComposeEngineRef {
  readonly file: string;
  readonly line: number;
  readonly service: string;
  readonly version: EngineImageVersion;
}

interface WorkflowEngineRef {
  readonly file: string;
  readonly line: number;
  readonly job: string;
  readonly service: string;
  readonly version: EngineImageVersion;
}

export function isComposeFile(relPath: string): boolean {
  const base = path.posix.basename(toPosixPath(relPath));
  return COMPOSE_BASENAME_PATTERN.test(base);
}

function isGithubWorkflowPath(relPath: string): boolean {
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

function unwrapEnvDefault(raw: string): string {
  const match = /^\$\{[^}:]+:?-(.+)\}$/.exec(raw.trim());
  if (match !== null && match[1] !== undefined) {
    return match[1].trim();
  }
  return raw.trim();
}

function splitImageRepoAndTag(rawImage: string): {
  readonly repo: string;
  readonly tag?: string;
  readonly hasDigest: boolean;
} {
  const trimmed = rawImage.trim();
  const hasDigest = DIGEST_PATTERN.test(trimmed);
  const withoutDigest = trimmed.split("@")[0] ?? trimmed;
  const lastSlash = withoutDigest.lastIndexOf("/");
  const lastColon = withoutDigest.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return {
      repo: withoutDigest.slice(0, lastColon),
      tag: withoutDigest.slice(lastColon + 1),
      hasDigest,
    };
  }
  return {
    repo: withoutDigest,
    hasDigest,
  };
}

function checkImagePinning(rawImage: string): "latest" | "untagged" | null {
  const trimmed = rawImage.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (LATEST_SUFFIX_PATTERN.test(trimmed)) {
    return "latest";
  }
  if (DIGEST_PATTERN.test(trimmed)) {
    return null;
  }
  if (PURE_VAR_IMAGE_PATTERN.test(trimmed)) {
    // Variable-only image like `${APP_IMAGE}` is allowed unless it explicitly embeds `:latest`.
    const unwrapped = unwrapEnvDefault(trimmed);
    if (unwrapped !== trimmed && LATEST_SUFFIX_PATTERN.test(unwrapped)) {
      return "latest";
    }
    return null;
  }

  const { tag } = splitImageRepoAndTag(trimmed);
  if (tag === undefined || tag.trim().length === 0) {
    return "untagged";
  }
  const resolvedTag = unwrapEnvDefault(tag);
  if (resolvedTag.toLowerCase() === "latest") {
    return "latest";
  }
  return null;
}

function isDbOrCacheService(serviceName: string, rawImage?: string): boolean {
  if (rawImage !== undefined) {
    const { repo } = splitImageRepoAndTag(unwrapEnvDefault(rawImage));
    if (DB_CACHE_IMAGE_PATTERN.test(repo)) {
      return true;
    }
  }
  return DB_CACHE_SERVICE_NAME_PATTERN.test(serviceName);
}

function detectTrackedEngine(repo: string): TrackedEngine | undefined {
  const lower = repo.toLowerCase();
  if (
    lower === "postgres" ||
    lower.endsWith("/postgres") ||
    lower.includes("pgvector") ||
    lower.includes("timescaledb") ||
    lower.includes("postgis")
  ) {
    return "postgres";
  }
  if (
    lower === "valkey" ||
    lower.endsWith("/valkey") ||
    lower.includes("valkey/")
  ) {
    return "valkey";
  }
  if (
    lower === "redis" ||
    lower.endsWith("/redis") ||
    lower.endsWith("/redis-stack") ||
    lower.endsWith("/redis-stack-server")
  ) {
    return "redis";
  }
  return undefined;
}

export function extractEngineImageVersion(
  rawImage: string,
): EngineImageVersion | undefined {
  const unwrappedImage = unwrapEnvDefault(rawImage);
  if (PURE_VAR_IMAGE_PATTERN.test(unwrappedImage)) {
    return undefined;
  }

  const { repo, tag } = splitImageRepoAndTag(unwrappedImage);
  if (tag === undefined) {
    return undefined;
  }

  const engine = detectTrackedEngine(repo);
  if (engine === undefined) {
    return undefined;
  }

  const resolvedTag = unwrapEnvDefault(tag);
  if (
    resolvedTag.length === 0 ||
    resolvedTag.includes("${") ||
    resolvedTag.toLowerCase() === "latest"
  ) {
    return undefined;
  }

  let majorStr: string | undefined;
  let minorStr: string | undefined;

  if (engine === "postgres") {
    const pgTagMatch = /(?:^|[-_])pg(\d+)(?:\.(\d+))?/i.exec(resolvedTag);
    if (pgTagMatch !== null && pgTagMatch[1] !== undefined) {
      majorStr = pgTagMatch[1];
      minorStr = pgTagMatch[2];
    } else {
      const leadMatch = /^v?(\d+)(?:\.(\d+))?/.exec(resolvedTag);
      if (leadMatch !== null && leadMatch[1] !== undefined) {
        majorStr = leadMatch[1];
        minorStr = leadMatch[2];
      }
    }
  } else {
    const leadMatch = /^v?(\d+)(?:\.(\d+))?/.exec(resolvedTag);
    if (leadMatch !== null && leadMatch[1] !== undefined) {
      majorStr = leadMatch[1];
      minorStr = leadMatch[2];
    }
  }

  if (majorStr === undefined) {
    return undefined;
  }

  const major = Number.parseInt(majorStr, 10);
  if (Number.isNaN(major)) {
    return undefined;
  }
  const minor =
    minorStr !== undefined ? Number.parseInt(minorStr, 10) : undefined;
  const validMinor = minor !== undefined && !Number.isNaN(minor) ? minor : undefined;
  const label = validMinor !== undefined ? `${major}.${validMinor}` : `${major}`;

  return {
    engine,
    major,
    ...(validMinor !== undefined ? { minor: validMinor } : {}),
    label,
    rawImage: rawImage.trim(),
  };
}

function versionsDrift(a: EngineImageVersion, b: EngineImageVersion): boolean {
  if (a.major !== b.major) {
    return true;
  }
  if (a.minor !== undefined && b.minor !== undefined && a.minor !== b.minor) {
    return true;
  }
  return false;
}

function collectWorkflowEngineRefs(
  cwd: string,
  workflowFiles: readonly string[],
): readonly WorkflowEngineRef[] {
  const refs: WorkflowEngineRef[] = [];

  for (const relPath of workflowFiles) {
    const absPath = resolveSafePathWithinCwd(cwd, relPath);
    if (absPath === null) {
      continue;
    }
    const content = readTextFileSafe(absPath);
    if (content === undefined) {
      continue;
    }

    const lineCounter = new LineCounter();
    const doc = parseDocument(content, { lineCounter });
    if (!isMap(doc.contents)) {
      continue;
    }

    const jobsPair = getMapPair(doc.contents, "jobs");
    if (jobsPair === undefined || !isMap(jobsPair.value)) {
      continue;
    }

    for (const jobPair of jobsPair.value.items) {
      const jobName = getScalarString(jobPair.key);
      if (jobName === undefined || !isMap(jobPair.value)) {
        continue;
      }
      const servicesPair = getMapPair(jobPair.value, "services");
      if (servicesPair === undefined || !isMap(servicesPair.value)) {
        continue;
      }
      for (const svcPair of servicesPair.value.items) {
        const svcName = getScalarString(svcPair.key);
        if (svcName === undefined || !isMap(svcPair.value)) {
          continue;
        }
        const imagePair = getMapPair(svcPair.value, "image");
        const rawImage =
          imagePair !== undefined ? getScalarString(imagePair.value) : undefined;
        if (rawImage === undefined) {
          continue;
        }
        const version = extractEngineImageVersion(rawImage);
        if (version !== undefined) {
          refs.push({
            file: relPath,
            line: getNodeLine(imagePair, lineCounter),
            job: jobName,
            service: svcName,
            version,
          });
        }
      }
    }
  }

  return refs;
}

function scanComposeFile(
  absPath: string,
  relPath: string,
  severity: Severity,
  collectViolations: boolean,
  violations: Violation[],
  composeEngines: ComposeEngineRef[],
): void {
  const content = readTextFileSafe(absPath);
  if (content === undefined) {
    return;
  }

  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { lineCounter });
  if (!isMap(doc.contents)) {
    return;
  }

  const servicesPair = getMapPair(doc.contents, "services");
  if (servicesPair === undefined || !isMap(servicesPair.value)) {
    return;
  }

  for (const svcPair of servicesPair.value.items) {
    const serviceName = getScalarString(svcPair.key);
    if (serviceName === undefined || !isMap(svcPair.value)) {
      continue;
    }

    const imagePair = getMapPair(svcPair.value, "image");
    const rawImage =
      imagePair !== undefined ? getScalarString(imagePair.value) : undefined;

    if (rawImage !== undefined && imagePair !== undefined) {
      const imageLine = getNodeLine(imagePair, lineCounter);

      if (collectViolations) {
        const pinIssue = checkImagePinning(rawImage);
        if (pinIssue === "latest") {
          violations.push({
            code: OPS_002_CODE,
            severity,
            file: relPath,
            line: imageLine,
            message: `Compose service \`${serviceName}\` uses mutable \`:latest\` image \`${rawImage}\`.`,
            fix: `Pin \`${serviceName}\` to an explicit immutable version tag (e.g. \`postgres:16.4-alpine\`) or \`@sha256:...\` digest instead of \`:latest\`.`,
            docsUrl: OPS_002_DOCS_URL,
          });
        } else if (pinIssue === "untagged") {
          violations.push({
            code: OPS_002_CODE,
            severity,
            file: relPath,
            line: imageLine,
            message: `Compose service \`${serviceName}\` uses untagged image \`${rawImage}\` (implicitly pulls \`:latest\`).`,
            fix: `Pin \`${serviceName}\` to an explicit version tag or \`@sha256:...\` digest.`,
            docsUrl: OPS_002_DOCS_URL,
          });
        }
      }

      const engineVer = extractEngineImageVersion(rawImage);
      if (engineVer !== undefined) {
        composeEngines.push({
          file: relPath,
          line: imageLine,
          service: serviceName,
          version: engineVer,
        });
      }
    }

    if (collectViolations && isDbOrCacheService(serviceName, rawImage)) {
      const portsPair = getMapPair(svcPair.value, "ports");
      if (portsPair !== undefined && isSeq(portsPair.value)) {
        for (const portItem of portsPair.value.items) {
          const portLine = getNodeLine(portItem, lineCounter);
          if (isScalar(portItem)) {
            const portSpec = getScalarString(portItem)?.trim();
            if (
              portSpec !== undefined &&
              portSpec.length > 0 &&
              !LOOPBACK_SHORT_PORT_PATTERN.test(portSpec)
            ) {
              violations.push({
                code: OPS_002_CODE,
                severity,
                file: relPath,
                line: portLine,
                message: `Database/cache service \`${serviceName}\` publishes port \`${portSpec}\` without binding to loopback (\`127.0.0.1:\`).`,
                fix: `Bind the published port to localhost (e.g. \`"127.0.0.1:${portSpec.replace(/^0\.0\.0\.0:/, "")}"\`) so the data store is not exposed on all host interfaces.`,
                docsUrl: OPS_002_DOCS_URL,
              });
            }
          } else if (isMap(portItem)) {
            const hostIpPair = getMapPair(portItem, "host_ip");
            const hostIp =
              hostIpPair !== undefined
                ? getScalarString(hostIpPair.value)?.trim()
                : undefined;
            if (hostIp === undefined || !LOOPBACK_HOST_IP_PATTERN.test(hostIp)) {
              const published =
                getScalarString(getMapPair(portItem, "published")?.value) ??
                getScalarString(getMapPair(portItem, "target")?.value) ??
                "port";
              violations.push({
                code: OPS_002_CODE,
                severity,
                file: relPath,
                line: portLine,
                message: `Database/cache service \`${serviceName}\` publishes port \`${published}\` without \`host_ip: "127.0.0.1"\`.`,
                fix: 'Set `host_ip: "127.0.0.1"` (or `"::1"`) on the long-syntax port mapping so the data store is bound only to loopback.',
                docsUrl: OPS_002_DOCS_URL,
              });
            }
          }
        }
      }
    }
  }
}

export const opsComposeHygieneRule: Rule = {
  code: OPS_002_CODE,
  tier: "arch",
  defaultSeverity: "warn",
  title: "Enforce Docker Compose image pinning, loopback DB ports, and CI version parity",
  description:
    "Audits Docker Compose files (`docker-compose*.{yml,yaml}`, `compose*.{yml,yaml}`): flags `:latest` or untagged service images, flags database/cache (`postgres`, `postgis`, `timescaledb`, `pgvector`, `redis`, `valkey`, `mysql`, `mariadb`, `mongo`) published ports that do not explicitly bind to `127.0.0.1`/`localhost`/`::1`, and flags Postgres/Redis/Valkey `major.minor` version drift against `.github/workflows/*.{yml,yaml}` service containers.",
  remediation: OPS_002_REMEDIATION,
  configKeys: ["tiers.arch", "rules.OPS-002", "ignore"],
  examples: {
    lang: "yaml",
    bad: [
      "services:",
      "  db:",
      "    image: postgres:latest",
      "    ports:",
      '      - "5432:5432"',
    ].join("\n"),
    good: [
      "services:",
      "  db:",
      "    image: postgres:16.4-alpine",
      "    ports:",
      '      - "127.0.0.1:5432:5432"',
    ].join("\n"),
  },
  docsUrl: OPS_002_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const allComposeFiles = resolveTargetFiles(context, {
      predicate: isComposeFile,
      respectChangedOnly: false,
    });
    if (allComposeFiles.length === 0) {
      return [];
    }

    const changedSet = context.changedOnly
      ? new Set((context.changedFiles ?? []).map((f) => toPosixPath(f)))
      : undefined;

    const violations: Violation[] = [];
    const composeEngines: ComposeEngineRef[] = [];

    for (const relPath of allComposeFiles) {
      const absPath = resolveSafePathWithinCwd(context.cwd, relPath);
      if (absPath === null) {
        continue;
      }
      const shouldReportLocal = changedSet === undefined || changedSet.has(relPath);
      scanComposeFile(
        absPath,
        relPath,
        context.severity,
        shouldReportLocal,
        violations,
        composeEngines,
      );
    }

    // Check C: DB/cache version drift between compose files and GitHub Actions workflows
    const workflowFiles = resolveTargetFiles(context, {
      predicate: isGithubWorkflowPath,
      respectChangedOnly: false,
    });
    if (workflowFiles.length > 0 && composeEngines.length > 0) {
      const workflowEngines = collectWorkflowEngineRefs(context.cwd, workflowFiles);
      for (const comp of composeEngines) {
        for (const wf of workflowEngines) {
          if (comp.version.engine !== wf.version.engine) {
            continue;
          }
          if (
            changedSet !== undefined &&
            !changedSet.has(comp.file) &&
            !changedSet.has(wf.file)
          ) {
            continue;
          }
          if (versionsDrift(comp.version, wf.version)) {
            violations.push({
              code: OPS_002_CODE,
              severity: context.severity,
              file: comp.file,
              line: comp.line,
              message: `Compose service \`${comp.service}\` uses \`${comp.version.rawImage}\` (${comp.version.engine} ${comp.version.label}), which drifts from \`${wf.file}\` job \`${wf.job}\` service \`${wf.service}\` using \`${wf.version.rawImage}\` (${wf.version.engine} ${wf.version.label}).`,
              fix: `Align the ${comp.version.engine} image version across \`${comp.file}\` and \`${wf.file}\` so local development and CI test against the same \`major.minor\` release.`,
              docsUrl: OPS_002_DOCS_URL,
            });
          }
        }
      }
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
