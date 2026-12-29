import { openSync, closeSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  isHtmlFile,
  isWebAppManifestJson,
  isWebManifestCandidateFile,
  isWithinDirectory,
  readTextFileSafe,
  resolveSafePathWithinCwd,
  toPosixPath,
  walkFiles,
} from "../../core/files.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Violation,
} from "../../core/types.ts";

const PWA_001_CODE = "PWA-001";
const PWA_001_DOCS_URL = formatRuleDocsUrl(PWA_001_CODE);

export const PWA_001_REMEDIATION =
  "Provide a valid JSON Web App Manifest with `name`/`short_name`, `start_url`, a valid `display` mode (`standalone`, `fullscreen`, or `minimal-ui`), separate `192x192` and `512x512` icons whose PNG `IHDR` dimensions match `sizes` (never combining `any` and `maskable` in one icon `purpose`), and matching HTML `<link rel=\"manifest\">`, `<meta name=\"theme-color\">`, and `<link rel=\"apple-touch-icon\">` tags.";

const VALID_DISPLAY_MODES = new Set(["standalone", "fullscreen", "minimal-ui"]);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const HTML_BUILD_EXCLUDED_SEGMENTS = new Set([
  ".vite",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  "build",
  "out",
  "dist",
  "node_modules",
]);

export interface PngDimensionsResult {
  readonly ok: true;
  readonly width: number;
  readonly height: number;
}

export interface PngDimensionsError {
  readonly ok: false;
  readonly reason: string;
}

export function readPngDimensions(
  absPath: string,
): PngDimensionsResult | PngDimensionsError {
  let fd: number | undefined;
  try {
    const buf = Buffer.alloc(24);
    fd = openSync(absPath, "r");
    const bytesRead = readSync(fd, buf, 0, 24, 0);
    if (bytesRead < 24) {
      return {
        ok: false,
        reason: `file is too small (${bytesRead} bytes) to be a valid PNG`,
      };
    }

    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
      if (buf[i] !== PNG_SIGNATURE[i]) {
        return {
          ok: false,
          reason: "missing valid PNG signature header",
        };
      }
    }

    const chunkType = buf.toString("ascii", 12, 16);
    if (chunkType !== "IHDR") {
      return {
        ok: false,
        reason: `expected PNG \`IHDR\` chunk at byte 12, found \`${chunkType}\``,
      };
    }

    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width === 0 || height === 0) {
      return {
        ok: false,
        reason: `invalid zero PNG IHDR dimensions (${width}x${height})`,
      };
    }

    return { ok: true, width, height };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `failed to read PNG header (${detail})` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

interface HtmlTag {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly line: number;
}

export function stripHtmlCommentsPreservingLines(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, (match) =>
    match.replace(/[^\n]/g, " "),
  );
}

export function scanHtmlLinkAndMetaTags(html: string): readonly HtmlTag[] {
  const cleaned = stripHtmlCommentsPreservingLines(html);
  const tags: HtmlTag[] = [];
  const tagRegex = /<(link|meta)\b([^>]*)>/gi;

  for (const match of cleaned.matchAll(tagRegex)) {
    const rawName = match[1];
    const rawAttrs = match[2] ?? "";
    const offset = match.index ?? 0;
    if (rawName === undefined) {
      continue;
    }

    let line = 1;
    for (let i = 0; i < offset; i += 1) {
      if (cleaned.charCodeAt(i) === 10) {
        line += 1;
      }
    }

    const attrs = new Map<string, string>();
    const attrRegex =
      /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    for (const attrMatch of rawAttrs.matchAll(attrRegex)) {
      const key = attrMatch[1]?.toLowerCase();
      if (key === undefined) {
        continue;
      }
      const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
      attrs.set(key, value);
    }

    tags.push({
      name: rawName.toLowerCase(),
      attrs,
      line,
    });
  }

  return tags;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findJsonKeyLine(raw: string, key: string): number {
  const lines = raw.split(/\r?\n/);
  const pattern = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`);
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern.test(lines[i] ?? "")) {
      return i + 1;
    }
  }
  return 1;
}

function findJsonStringValueLine(raw: string, value: string): number {
  const lines = raw.split(/\r?\n/);
  const escaped = JSON.stringify(value);
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i] ?? "").includes(escaped)) {
      return i + 1;
    }
  }
  return 1;
}

function isExternalOrDataUrl(src: string): boolean {
  return /^(?:https?:|data:|blob:|\/\/)/i.test(src.trim());
}

function resolveIconFilePath(
  cwd: string,
  manifestAbsPath: string,
  publicDirConfig: string | undefined,
  rawSrc: string,
): string | undefined {
  const cleanSrc = rawSrc.split(/[?#]/)[0]?.trim() ?? "";
  if (cleanSrc.length === 0) {
    return undefined;
  }

  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return undefined;
  }

  const safeManifestPath = resolveSafePathWithinCwd(realCwd, manifestAbsPath);
  if (safeManifestPath === null) {
    return undefined;
  }

  const manifestDir = path.dirname(safeManifestPath);
  const candidates: string[] = [];

  if (publicDirConfig !== undefined) {
    const safePublicDir = resolveSafePathWithinCwd(realCwd, publicDirConfig);
    if (safePublicDir !== null) {
      candidates.push(
        path.resolve(safePublicDir, cleanSrc.replace(/^\/+/, "")),
      );
    }
  }

  if (cleanSrc.startsWith("/")) {
    const stripped = cleanSrc.slice(1);
    candidates.push(path.resolve(manifestDir, stripped));
    // Also check any ancestor `public` or `static` directory up to cwd (monorepo sub-app support).
    let cursor = path.dirname(manifestDir);
    while (isWithinDirectory(cursor, realCwd)) {
      const base = path.basename(cursor).toLowerCase();
      if (base === "public" || base === "static") {
        candidates.push(path.resolve(cursor, stripped));
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      cursor = parent;
    }
    candidates.push(path.resolve(realCwd, "public", stripped));
    candidates.push(path.resolve(realCwd, stripped));
  } else {
    candidates.push(path.resolve(manifestDir, cleanSrc));
    candidates.push(path.resolve(realCwd, "public", cleanSrc));
  }

  for (const candidate of candidates) {
    const safeCandidate = resolveSafePathWithinCwd(realCwd, candidate);
    if (safeCandidate === null) {
      continue;
    }
    try {
      if (statSync(safeCandidate).isFile()) {
        return safeCandidate;
      }
    } catch {
      // keep searching
    }
  }

  return undefined;
}

function parseDeclaredSizes(sizesRaw: string): readonly string[] {
  return sizesRaw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((entry) => entry.length > 0);
}

function isHtmlCandidatePath(relPath: string): boolean {
  if (!isHtmlFile(relPath)) {
    return false;
  }
  const segments = toPosixPath(relPath).split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg !== undefined && HTML_BUILD_EXCLUDED_SEGMENTS.has(seg)) {
      return false;
    }
  }
  return true;
}

function discoverHtmlFilesForManifest(
  context: RuleContext,
  manifestRelPath: string,
): { readonly files: readonly string[]; readonly explicit: boolean } {
  const configuredHtml = context.config.pwa?.htmlFiles;
  if (configuredHtml !== undefined) {
    return {
      files: configuredHtml.map((file) => toPosixPath(file)),
      explicit: true,
    };
  }

  const manifestDirRel = path.posix.dirname(toPosixPath(manifestRelPath));
  const baseDirName = path.posix.basename(manifestDirRel).toLowerCase();
  const appRootRel =
    baseDirName === "public" || baseDirName === "static"
      ? path.posix.dirname(manifestDirRel)
      : manifestDirRel;
  const searchAbsRoot =
    appRootRel === "." || appRootRel === ""
      ? context.cwd
      : path.resolve(context.cwd, appRootRel);

  const discovered = walkFiles(searchAbsRoot, {
    cwd: context.cwd,
    ignore: context.config.ignore,
    predicate: isHtmlCandidatePath,
  });

  if (discovered.length === 0) {
    return { files: [], explicit: false };
  }

  const indexHtmlFiles = discovered.filter(
    (file) => path.posix.basename(file).toLowerCase() === "index.html",
  );
  return {
    files: indexHtmlFiles.length > 0 ? indexHtmlFiles : discovered,
    explicit: false,
  };
}

function validateHtmlParity(
  context: RuleContext,
  manifestRelPath: string,
  manifestThemeColor: string | undefined,
  violations: Violation[],
): void {
  const { files, explicit } = discoverHtmlFilesForManifest(
    context,
    manifestRelPath,
  );

  // SSR apps (e.g. Next.js App Router) with zero .html files skip HTML parity cleanly unless pwa.htmlFiles is configured.
  if (files.length === 0) {
    return;
  }

  for (const htmlRelPath of files) {
    const safeHtmlPath = resolveSafePathWithinCwd(context.cwd, htmlRelPath);
    const content =
      safeHtmlPath !== null ? readTextFileSafe(safeHtmlPath) : undefined;
    if (content === undefined) {
      if (explicit) {
        violations.push({
          code: PWA_001_CODE,
          severity: context.severity,
          file: htmlRelPath,
          line: 1,
          message: `Configured PWA HTML file \`${htmlRelPath}\` does not exist or resides outside the repository root.`,
          fix: `Create \`${htmlRelPath}\` inside the repository root or update \`pwa.htmlFiles\` in your red-chalk config.`,
          docsUrl: PWA_001_DOCS_URL,
        });
      }
      continue;
    }

    const tags = scanHtmlLinkAndMetaTags(content);

    const hasManifestLink = tags.some((tag) => {
      if (tag.name !== "link") {
        return false;
      }
      const relTokens = (tag.attrs.get("rel") ?? "")
        .trim()
        .toLowerCase()
        .split(/\s+/);
      const href = (tag.attrs.get("href") ?? "").trim();
      return relTokens.includes("manifest") && href.length > 0;
    });

    const themeColorMetas = tags.filter((tag) => {
      if (tag.name !== "meta") {
        return false;
      }
      return (tag.attrs.get("name") ?? "").trim().toLowerCase() === "theme-color";
    });
    const validThemeColorMetas = themeColorMetas.filter(
      (tag) => (tag.attrs.get("content") ?? "").trim().length > 0,
    );

    const hasAppleTouchIcon = tags.some((tag) => {
      if (tag.name !== "link") {
        return false;
      }
      const relTokens = (tag.attrs.get("rel") ?? "")
        .trim()
        .toLowerCase()
        .split(/\s+/);
      const href = (tag.attrs.get("href") ?? "").trim();
      return (
        (relTokens.includes("apple-touch-icon") ||
          relTokens.includes("apple-touch-icon-precomposed")) &&
        href.length > 0
      );
    });

    if (!hasManifestLink) {
      violations.push({
        code: PWA_001_CODE,
        severity: context.severity,
        file: htmlRelPath,
        line: 1,
        message: `HTML document \`${htmlRelPath}\` is missing \`<link rel="manifest" href="...">\`.`,
        fix: `Add \`<link rel="manifest" href="/${path.posix.basename(manifestRelPath)}">\` inside \`<head>\` of \`${htmlRelPath}\`.`,
        docsUrl: PWA_001_DOCS_URL,
      });
    }

    if (validThemeColorMetas.length === 0) {
      violations.push({
        code: PWA_001_CODE,
        severity: context.severity,
        file: htmlRelPath,
        line: 1,
        message: `HTML document \`${htmlRelPath}\` is missing \`<meta name="theme-color" content="...">\`.`,
        fix: `Add \`<meta name="theme-color" content="${manifestThemeColor ?? "#000000"}">\` inside \`<head>\` of \`${htmlRelPath}\`.`,
        docsUrl: PWA_001_DOCS_URL,
      });
    } else if (manifestThemeColor !== undefined) {
      const normalizedManifestColor = manifestThemeColor.trim().toLowerCase();
      const nonMediaMetas = validThemeColorMetas.filter(
        (tag) => (tag.attrs.get("media") ?? "").trim().length === 0,
      );
      if (nonMediaMetas.length > 0) {
        const matchesAny = validThemeColorMetas.some(
          (tag) =>
            (tag.attrs.get("content") ?? "").trim().toLowerCase() ===
            normalizedManifestColor,
        );
        if (!matchesAny) {
          const firstMeta = nonMediaMetas[0];
          violations.push({
            code: PWA_001_CODE,
            severity: context.severity,
            file: htmlRelPath,
            line: firstMeta?.line ?? 1,
            message: `HTML \`<meta name="theme-color">\` (\`${firstMeta?.attrs.get("content") ?? ""}\`) does not match manifest \`theme_color\` (\`${manifestThemeColor}\`).`,
            fix: `Align \`<meta name="theme-color" content="${manifestThemeColor}">\` with \`${manifestRelPath}\` (or use \`media\` queries for color-scheme variants).`,
            docsUrl: PWA_001_DOCS_URL,
          });
        }
      }
    }

    if (!hasAppleTouchIcon) {
      violations.push({
        code: PWA_001_CODE,
        severity: context.severity,
        file: htmlRelPath,
        line: 1,
        message: `HTML document \`${htmlRelPath}\` is missing \`<link rel="apple-touch-icon" href="...">\`.`,
        fix: `Add \`<link rel="apple-touch-icon" href="/apple-touch-icon.png">\` inside \`<head>\` of \`${htmlRelPath}\`.`,
        docsUrl: PWA_001_DOCS_URL,
      });
    }
  }
}

function validateManifestFile(
  context: RuleContext,
  manifestRelPath: string,
  violations: Violation[],
): void {
  const safeManifestPath = resolveSafePathWithinCwd(
    context.cwd,
    manifestRelPath,
  );
  const raw =
    safeManifestPath !== null ? readTextFileSafe(safeManifestPath) : undefined;

  if (safeManifestPath === null || raw === undefined) {
    violations.push({
      code: PWA_001_CODE,
      severity: context.severity,
      file: manifestRelPath,
      line: 1,
      message: `Web app manifest file \`${manifestRelPath}\` does not exist, cannot be read, or resides outside the repository root.`,
      fix: `Create a valid web app manifest inside the repository root at \`${manifestRelPath}\` or update \`pwa.manifestPath\`.`,
      docsUrl: PWA_001_DOCS_URL,
    });
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    violations.push({
      code: PWA_001_CODE,
      severity: context.severity,
      file: manifestRelPath,
      line: 1,
      message: `Web app manifest \`${manifestRelPath}\` is not valid JSON: ${detail}.`,
      fix: `Fix the JSON syntax errors in \`${manifestRelPath}\`.`,
      docsUrl: PWA_001_DOCS_URL,
    });
    return;
  }

  if (!isPlainRecord(parsed)) {
    violations.push({
      code: PWA_001_CODE,
      severity: context.severity,
      file: manifestRelPath,
      line: 1,
      message: `Web app manifest \`${manifestRelPath}\` must be a JSON object.`,
      fix: `Replace the top-level value in \`${manifestRelPath}\` with a Web App Manifest JSON object.`,
      docsUrl: PWA_001_DOCS_URL,
    });
    return;
  }

  const name =
    typeof parsed["name"] === "string" ? parsed["name"].trim() : "";
  const shortName =
    typeof parsed["short_name"] === "string" ? parsed["short_name"].trim() : "";
  if (name.length === 0 && shortName.length === 0) {
    violations.push({
      code: PWA_001_CODE,
      severity: context.severity,
      file: manifestRelPath,
      line: 1,
      message: `Web app manifest \`${manifestRelPath}\` is missing \`name\` and \`short_name\`.`,
      fix: "Add a non-empty `name` and `short_name` to the web app manifest.",
      docsUrl: PWA_001_DOCS_URL,
    });
  }

  const startUrl =
    typeof parsed["start_url"] === "string" ? parsed["start_url"].trim() : "";
  if (startUrl.length === 0) {
    violations.push({
      code: PWA_001_CODE,
      severity: context.severity,
      file: manifestRelPath,
      line: 1,
      message: `Web app manifest \`${manifestRelPath}\` is missing a non-empty \`start_url\`.`,
      fix: "Add `\"start_url\": \"/\"` (or your app's entry route) to the web app manifest.",
      docsUrl: PWA_001_DOCS_URL,
    });
  }

  const display =
    typeof parsed["display"] === "string"
      ? parsed["display"].trim().toLowerCase()
      : "";
  if (!VALID_DISPLAY_MODES.has(display)) {
    violations.push({
      code: PWA_001_CODE,
      severity: context.severity,
      file: manifestRelPath,
      line: findJsonKeyLine(raw, "display"),
      message:
        display.length === 0
          ? `Web app manifest \`${manifestRelPath}\` is missing \`display\`.`
          : `Web app manifest \`${manifestRelPath}\` has unsupported \`display: "${display}"\` for an installable PWA.`,
      fix: 'Set `"display"` to `"standalone"`, `"fullscreen"`, or `"minimal-ui"`.',
      docsUrl: PWA_001_DOCS_URL,
    });
  }

  const icons = parsed["icons"];
  let has192 = false;
  let has512 = false;

  if (!Array.isArray(icons) || icons.length === 0) {
    violations.push({
      code: PWA_001_CODE,
      severity: context.severity,
      file: manifestRelPath,
      line: findJsonKeyLine(raw, "icons"),
      message: `Web app manifest \`${manifestRelPath}\` must define an \`icons\` array with at least \`192x192\` and \`512x512\` icons.`,
      fix: "Add PNG icon entries for `192x192` and `512x512` to the manifest `icons` array.",
      docsUrl: PWA_001_DOCS_URL,
    });
  } else {
    for (const icon of icons) {
      if (!isPlainRecord(icon)) {
        continue;
      }

      const src = typeof icon["src"] === "string" ? icon["src"].trim() : "";
      const sizesRaw =
        typeof icon["sizes"] === "string" ? icon["sizes"].trim() : "";
      const iconType =
        typeof icon["type"] === "string"
          ? icon["type"].trim().toLowerCase()
          : "";
      const purposeRaw =
        typeof icon["purpose"] === "string" ? icon["purpose"].trim() : "";

      const iconLine =
        src.length > 0
          ? findJsonStringValueLine(raw, src)
          : findJsonKeyLine(raw, "icons");

      const declaredSizes = parseDeclaredSizes(sizesRaw);
      if (declaredSizes.includes("192x192")) {
        has192 = true;
      }
      if (declaredSizes.includes("512x512")) {
        has512 = true;
      }

      if (purposeRaw.length > 0) {
        const purposeTokens = new Set(purposeRaw.toLowerCase().split(/\s+/));
        if (purposeTokens.has("any") && purposeTokens.has("maskable")) {
          violations.push({
            code: PWA_001_CODE,
            severity: context.severity,
            file: manifestRelPath,
            line: findJsonStringValueLine(raw, purposeRaw),
            message: `Manifest icon \`${src || "(unnamed)"}\` combines \`any\` and \`maskable\` in \`purpose: "${purposeRaw}"\`.`,
            fix: 'Split regular (`"purpose": "any"`) and safe-zone padded (`"purpose": "maskable"`) icons into separate `icons` entries.',
            docsUrl: PWA_001_DOCS_URL,
          });
        }
      }

      if (src.length === 0 || isExternalOrDataUrl(src)) {
        continue;
      }

      const resolvedIconPath = resolveIconFilePath(
        context.cwd,
        safeManifestPath,
        context.config.pwa?.publicDir,
        src,
      );

      if (resolvedIconPath === undefined) {
        violations.push({
          code: PWA_001_CODE,
          severity: context.severity,
          file: manifestRelPath,
          line: iconLine,
          message: `Manifest icon \`${src}\` does not exist on disk.`,
          fix: `Add the missing icon file for \`${src}\` (or configure \`pwa.publicDir\` if icons live in a custom static root).`,
          docsUrl: PWA_001_DOCS_URL,
        });
        continue;
      }

      const cleanSrcPath = src.split(/[?#]/)[0] ?? src;
      const isPng =
        iconType === "image/png" ||
        path.posix.extname(cleanSrcPath).toLowerCase() === ".png";

      if (isPng) {
        const dims = readPngDimensions(resolvedIconPath);
        if (!dims.ok) {
          violations.push({
            code: PWA_001_CODE,
            severity: context.severity,
            file: manifestRelPath,
            line: iconLine,
            message: `Manifest PNG icon \`${src}\` has an invalid PNG header: ${dims.reason}.`,
            fix: `Replace \`${src}\` with a valid PNG image matching its declared \`sizes\`.`,
            docsUrl: PWA_001_DOCS_URL,
          });
        } else if (
          declaredSizes.length > 0 &&
          !declaredSizes.includes("any")
        ) {
          const actualSize = `${dims.width}x${dims.height}`;
          if (!declaredSizes.includes(actualSize)) {
            violations.push({
              code: PWA_001_CODE,
              severity: context.severity,
              file: manifestRelPath,
              line: iconLine,
              message: `Manifest PNG icon \`${src}\` declares \`sizes: "${sizesRaw}"\` but its PNG IHDR dimensions are \`${actualSize}\`.`,
              fix: `Update \`sizes\` to \`"${actualSize}"\` or regenerate \`${src}\` at the declared dimensions.`,
              docsUrl: PWA_001_DOCS_URL,
            });
          }
        }
      }
    }

    if (!has192) {
      violations.push({
        code: PWA_001_CODE,
        severity: context.severity,
        file: manifestRelPath,
        line: findJsonKeyLine(raw, "icons"),
        message: `Web app manifest \`${manifestRelPath}\` is missing a required \`192x192\` icon.`,
        fix: "Add a `192x192` PNG icon entry to the manifest `icons` array.",
        docsUrl: PWA_001_DOCS_URL,
      });
    }

    if (!has512) {
      violations.push({
        code: PWA_001_CODE,
        severity: context.severity,
        file: manifestRelPath,
        line: findJsonKeyLine(raw, "icons"),
        message: `Web app manifest \`${manifestRelPath}\` is missing a required \`512x512\` icon.`,
        fix: "Add a `512x512` PNG icon entry to the manifest `icons` array.",
        docsUrl: PWA_001_DOCS_URL,
      });
    }
  }

  const manifestThemeColor =
    typeof parsed["theme_color"] === "string" &&
    parsed["theme_color"].trim().length > 0
      ? parsed["theme_color"].trim()
      : undefined;

  validateHtmlParity(context, manifestRelPath, manifestThemeColor, violations);
}

export const pwaManifestAndIconsRule: Rule = {
  code: PWA_001_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title: "Validate PWA web app manifest, PNG icons, and HTML metadata parity",
  description:
    "Auto-enabled when a web app manifest is discovered (ignoring browser-extension `manifest_version` and build-output manifests) or when `pwa.enabled` is `true`. Validates manifest JSON, required fields, `192x192` and `512x512` icons, bans combined `any maskable` purpose, verifies 24-byte PNG `IHDR` dimensions against `sizes`, and checks HTML `<link rel=\"manifest\">`, `theme-color`, and `apple-touch-icon` parity when HTML files are present.",
  remediation: PWA_001_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "pwa.enabled",
    "pwa.manifestPath",
    "pwa.htmlFiles",
    "pwa.publicDir",
    "rules.PWA-001",
    "ignore",
  ],
  examples: {
    lang: "json",
    bad: JSON.stringify(
      {
        name: "My App",
        display: "browser",
        icons: [
          {
            src: "/icon-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any maskable",
          },
        ],
      },
      null,
      2,
    ),
    good: JSON.stringify(
      {
        name: "My App",
        short_name: "MyApp",
        start_url: "/",
        display: "standalone",
        theme_color: "#0f172a",
        icons: [
          {
            src: "/icons/icon-192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/icons/icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/icons/icon-512-maskable.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      null,
      2,
    ),
  },
  docsUrl: PWA_001_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const pwaConfig = context.config.pwa;
    if (pwaConfig?.enabled === false) {
      return [];
    }

    const violations: Violation[] = [];

    if (pwaConfig?.manifestPath !== undefined) {
      validateManifestFile(
        context,
        toPosixPath(pwaConfig.manifestPath),
        violations,
      );
      return violations;
    }

    const candidates = walkFiles(context.cwd, {
      cwd: context.cwd,
      ignore: context.config.ignore,
      predicate: isWebManifestCandidateFile,
    });

    const manifestPaths: string[] = [];
    for (const candidate of candidates) {
      const safeCandidate = resolveSafePathWithinCwd(context.cwd, candidate);
      if (safeCandidate === null) {
        continue;
      }
      const raw = readTextFileSafe(safeCandidate);
      if (raw !== undefined && isWebAppManifestJson(raw)) {
        manifestPaths.push(candidate);
      }
    }

    if (manifestPaths.length === 0) {
      if (pwaConfig?.enabled === true) {
        violations.push({
          code: PWA_001_CODE,
          severity: context.severity,
          file: "manifest.webmanifest",
          line: 1,
          message:
            "`pwa.enabled` is `true` but no web app manifest (`manifest.webmanifest`, `site.webmanifest`, or `manifest.json`) was found.",
          fix: "Add a web app manifest (e.g. `public/manifest.webmanifest`) or set `pwa.manifestPath`.",
          docsUrl: PWA_001_DOCS_URL,
        });
      }
      return violations;
    }

    for (const manifestRelPath of manifestPaths) {
      validateManifestFile(context, manifestRelPath, violations);
    }

    return violations;
  },
};
