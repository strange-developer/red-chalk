import { openSync, closeSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  getAstCache,
  getBooleanLiteralValue,
  getNumericLiteralValue,
  getObjectProperty,
  getPropertyName,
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
  isHtmlFile,
  isTestFile,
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
  "Provide a valid Web App Manifest (JSON `manifest.webmanifest`/`manifest.json` or Next.js App Router `app/manifest.{ts,js}`) with `name`/`short_name`, `start_url`, a valid `display` mode (`standalone`, `fullscreen`, or `minimal-ui`), separate `192x192` and `512x512` icons whose PNG `IHDR` dimensions match `sizes` (never combining `any` and `maskable` in one icon `purpose`), and matching HTML `<link rel=\"manifest\">`, `<meta name=\"theme-color\">`, and `<link rel=\"apple-touch-icon\">` tags when HTML files are present.";

const VALID_DISPLAY_MODES = new Set(["standalone", "fullscreen", "minimal-ui"]);
const CODE_MANIFEST_EXTENSIONS = new Set([".ts", ".js", ".mts", ".mjs"]);
const NEXT_APP_MANIFEST_BASENAMES = new Set([
  "manifest.ts",
  "manifest.js",
  "manifest.mts",
  "manifest.mjs",
]);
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
    // Check ancestor `public`/`static` directories and sibling `public`/`static` dirs at each ancestor up to cwd
    // (supports Next.js `apps/web/src/app/manifest.ts` -> `apps/web/public/...` and monorepo sub-apps).
    let cursor = manifestDir;
    while (isWithinDirectory(cursor, realCwd)) {
      const base = path.basename(cursor).toLowerCase();
      if (base === "public" || base === "static") {
        candidates.push(path.resolve(cursor, stripped));
      }
      candidates.push(path.resolve(cursor, "public", stripped));
      candidates.push(path.resolve(cursor, "static", stripped));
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
    let cursor = manifestDir;
    while (isWithinDirectory(cursor, realCwd)) {
      candidates.push(path.resolve(cursor, "public", cleanSrc));
      candidates.push(path.resolve(cursor, "static", cleanSrc));
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      cursor = parent;
    }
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

interface ManifestLineLookup {
  keyLine(key: string): number;
  iconLine(iconIndex: number, src: string): number;
  iconPurposeLine(iconIndex: number, purpose: string): number;
}

function isCodeManifestPath(relPath: string): boolean {
  return CODE_MANIFEST_EXTENSIONS.has(
    path.posix.extname(toPosixPath(relPath)).toLowerCase(),
  );
}

function isNextAppManifestCandidateFile(relPath: string): boolean {
  const normalized = toPosixPath(relPath);
  if (isTestFile(normalized)) {
    return false;
  }
  const segments = normalized.split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg !== undefined && HTML_BUILD_EXCLUDED_SEGMENTS.has(seg)) {
      return false;
    }
  }
  const base = path.posix.basename(normalized).toLowerCase();
  if (!NEXT_APP_MANIFEST_BASENAMES.has(base)) {
    return false;
  }
  const parentDir = path.posix.dirname(normalized);
  return path.posix.basename(parentDir).toLowerCase() === "app";
}

function collectScopeBindings(
  statements: readonly unknown[],
  out: Map<string, AstNode>,
): void {
  for (const stmt of statements) {
    if (!isAstNode(stmt)) {
      continue;
    }
    const target =
      stmt.type === "ExportNamedDeclaration" && isAstNode(stmt["declaration"])
        ? stmt["declaration"]
        : stmt;
    if (
      target.type === "FunctionDeclaration" &&
      isAstNode(target["id"]) &&
      typeof target["id"]["name"] === "string"
    ) {
      out.set(target["id"]["name"], target);
    } else if (
      target.type === "VariableDeclaration" &&
      Array.isArray(target["declarations"])
    ) {
      for (const decl of target["declarations"]) {
        if (!isAstNode(decl) || decl.type !== "VariableDeclarator") {
          continue;
        }
        const id = decl["id"];
        const init = unwrapExpression(decl["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined
        ) {
          out.set(id["name"], init);
        }
      }
    }
  }
}

function resolveAstNode(
  rawNode: unknown,
  bindings: ReadonlyMap<string, AstNode>,
  visited = new Set<string>(),
): AstNode | undefined {
  const expr = unwrapExpression(rawNode);
  if (expr === undefined) {
    return undefined;
  }
  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const name = expr["name"];
    if (!visited.has(name) && bindings.has(name)) {
      const nextVisited = new Set(visited);
      nextVisited.add(name);
      return resolveAstNode(bindings.get(name), bindings, nextVisited);
    }
  }
  return expr;
}

function evalStaticAstValue(
  rawNode: unknown,
  bindings: ReadonlyMap<string, AstNode>,
  visited = new Set<string>(),
): unknown {
  const expr = unwrapExpression(rawNode);
  if (expr === undefined) {
    return undefined;
  }

  const str = getStringLiteralValue(expr);
  if (str !== undefined) {
    return str;
  }

  const boolVal = getBooleanLiteralValue(expr);
  if (boolVal !== undefined) {
    return boolVal;
  }

  const numVal = getNumericLiteralValue(expr);
  if (numVal !== undefined) {
    return numVal;
  }

  if (expr.type === "Literal" && expr["value"] === null) {
    return null;
  }

  if (expr.type === "TemplateLiteral") {
    const quasis = expr["quasis"];
    const expressions = expr["expressions"];
    if (Array.isArray(quasis) && Array.isArray(expressions)) {
      let out = "";
      for (let i = 0; i < quasis.length; i += 1) {
        const quasi = quasis[i];
        if (!isAstNode(quasi)) {
          return undefined;
        }
        const valObj = quasi["value"];
        const part =
          typeof valObj === "object" && valObj !== null
            ? ((valObj as Record<string, unknown>)["cooked"] ??
              (valObj as Record<string, unknown>)["raw"])
            : undefined;
        if (typeof part !== "string") {
          return undefined;
        }
        out += part;
        if (i < expressions.length) {
          const evaluated = evalStaticAstValue(expressions[i], bindings, visited);
          if (typeof evaluated !== "string" && typeof evaluated !== "number") {
            return undefined;
          }
          out += String(evaluated);
        }
      }
      return out;
    }
  }

  if (expr.type === "BinaryExpression" && expr["operator"] === "+") {
    const left = evalStaticAstValue(expr["left"], bindings, visited);
    const right = evalStaticAstValue(expr["right"], bindings, visited);
    if (typeof left === "string" && typeof right === "string") {
      return left + right;
    }
    return undefined;
  }

  if (expr.type === "Identifier" && typeof expr["name"] === "string") {
    const name = expr["name"];
    if (!visited.has(name) && bindings.has(name)) {
      const nextVisited = new Set(visited);
      nextVisited.add(name);
      return evalStaticAstValue(bindings.get(name), bindings, nextVisited);
    }
    return undefined;
  }

  if (expr.type === "ObjectExpression" && Array.isArray(expr["properties"])) {
    const obj: Record<string, unknown> = {};
    for (const prop of expr["properties"]) {
      if (!isAstNode(prop)) {
        continue;
      }
      if (prop.type === "SpreadElement") {
        const spreadVal = evalStaticAstValue(prop["argument"], bindings, visited);
        if (isPlainRecord(spreadVal)) {
          Object.assign(obj, spreadVal);
        }
        continue;
      }
      if (prop.type !== "Property") {
        continue;
      }
      const key =
        prop["computed"] === true
          ? getStringLiteralValue(prop["key"])
          : getPropertyName(prop["key"]);
      if (key === undefined) {
        continue;
      }
      obj[key] = evalStaticAstValue(prop["value"], bindings, visited);
    }
    return obj;
  }

  if (expr.type === "ArrayExpression" && Array.isArray(expr["elements"])) {
    const arr: unknown[] = [];
    for (const el of expr["elements"]) {
      if (isAstNode(el) && el.type === "SpreadElement") {
        const spreadVal = evalStaticAstValue(el["argument"], bindings, visited);
        if (Array.isArray(spreadVal)) {
          arr.push(...spreadVal);
        }
      } else {
        arr.push(evalStaticAstValue(el, bindings, visited));
      }
    }
    return arr;
  }

  return undefined;
}

function findReturnedManifestObject(
  fnNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
): { readonly objNode: AstNode; readonly bindings: ReadonlyMap<string, AstNode> } | undefined {
  const fnBindings = new Map(bindings);
  const body = fnNode["body"];

  if (fnNode.type === "ArrowFunctionExpression" && fnNode["expression"] === true) {
    const resolved = resolveAstNode(body, fnBindings);
    if (resolved !== undefined && resolved.type === "ObjectExpression") {
      return { objNode: resolved, bindings: fnBindings };
    }
    return undefined;
  }

  if (isAstNode(body) && body.type === "BlockStatement" && Array.isArray(body["body"])) {
    collectScopeBindings(body["body"], fnBindings);
  }

  let foundObj: AstNode | undefined;
  walkAst(body, {
    enter(node) {
      if (foundObj !== undefined) {
        return false;
      }
      if (isFunctionNode(node)) {
        return false;
      }
      if (node.type === "VariableDeclarator") {
        const id = node["id"];
        const init = unwrapExpression(node["init"]);
        if (
          isAstNode(id) &&
          id.type === "Identifier" &&
          typeof id["name"] === "string" &&
          init !== undefined &&
          !fnBindings.has(id["name"])
        ) {
          fnBindings.set(id["name"], init);
        }
      } else if (node.type === "ReturnStatement") {
        const resolved = resolveAstNode(node["argument"], fnBindings);
        if (resolved !== undefined && resolved.type === "ObjectExpression") {
          foundObj = resolved;
          return false;
        }
      }
      return undefined;
    },
  });

  if (foundObj !== undefined) {
    return { objNode: foundObj, bindings: fnBindings };
  }
  return undefined;
}

function flattenArrayElementNodes(
  arrNode: AstNode,
  bindings: ReadonlyMap<string, AstNode>,
  visited = new Set<string>(),
): readonly (AstNode | undefined)[] {
  const elements = arrNode["elements"];
  if (!Array.isArray(elements)) {
    return [];
  }
  const out: (AstNode | undefined)[] = [];
  for (const el of elements) {
    if (isAstNode(el) && el.type === "SpreadElement") {
      const resolved = resolveAstNode(el["argument"], bindings, visited);
      if (resolved !== undefined && resolved.type === "ArrayExpression") {
        out.push(...flattenArrayElementNodes(resolved, bindings, visited));
      }
    } else {
      out.push(resolveAstNode(el, bindings, visited));
    }
  }
  return out;
}

function extractCodeManifest(parsed: ParsedFile): {
  readonly data: Record<string, unknown>;
  readonly lineLookup: ManifestLineLookup;
} | undefined {
  const programBody = parsed.program.body as readonly unknown[];
  const topBindings = new Map<string, AstNode>();
  collectScopeBindings(programBody, topBindings);

  let defaultDecl: AstNode | undefined;
  for (const stmt of programBody) {
    if (isAstNode(stmt) && stmt.type === "ExportDefaultDeclaration") {
      defaultDecl = stmt;
      break;
    }
  }
  if (defaultDecl === undefined) {
    return undefined;
  }

  const resolvedDefault = resolveAstNode(defaultDecl["declaration"], topBindings);
  if (resolvedDefault === undefined) {
    return undefined;
  }

  let objNode: AstNode | undefined;
  let evalBindings: ReadonlyMap<string, AstNode> = topBindings;

  if (resolvedDefault.type === "ObjectExpression") {
    objNode = resolvedDefault;
  } else if (isFunctionNode(resolvedDefault)) {
    const found = findReturnedManifestObject(resolvedDefault, topBindings);
    if (found !== undefined) {
      objNode = found.objNode;
      evalBindings = found.bindings;
    }
  }

  if (objNode === undefined) {
    return undefined;
  }

  const evaluated = evalStaticAstValue(objNode, evalBindings);
  if (!isPlainRecord(evaluated)) {
    return undefined;
  }

  const objLine = lineNumberFromOffset(
    parsed.lineStarts,
    typeof objNode.start === "number" ? objNode.start : 0,
  );
  const keyLines = new Map<string, number>();
  const props = objNode["properties"];
  if (Array.isArray(props)) {
    for (const prop of props) {
      if (!isAstNode(prop) || prop.type !== "Property") {
        continue;
      }
      const key =
        prop["computed"] === true
          ? getStringLiteralValue(prop["key"])
          : getPropertyName(prop["key"]);
      if (key !== undefined && !keyLines.has(key)) {
        const start = typeof prop.start === "number" ? prop.start : 0;
        keyLines.set(key, lineNumberFromOffset(parsed.lineStarts, start));
      }
    }
  }

  const iconLines = new Map<number, number>();
  const iconPurposeLines = new Map<number, number>();
  const iconsProp = getObjectProperty(objNode, "icons");
  if (iconsProp !== undefined) {
    const iconsArr = resolveAstNode(iconsProp["value"], evalBindings);
    if (iconsArr !== undefined && iconsArr.type === "ArrayExpression") {
      const iconNodes = flattenArrayElementNodes(iconsArr, evalBindings);
      for (let i = 0; i < iconNodes.length; i += 1) {
        const iconNode = iconNodes[i];
        if (iconNode === undefined || iconNode.type !== "ObjectExpression") {
          continue;
        }
        const iconObjLine = lineNumberFromOffset(
          parsed.lineStarts,
          typeof iconNode.start === "number" ? iconNode.start : 0,
        );
        const srcProp = getObjectProperty(iconNode, "src");
        iconLines.set(
          i,
          srcProp !== undefined && typeof srcProp.start === "number"
            ? lineNumberFromOffset(parsed.lineStarts, srcProp.start)
            : iconObjLine,
        );
        const purposeProp = getObjectProperty(iconNode, "purpose");
        iconPurposeLines.set(
          i,
          purposeProp !== undefined && typeof purposeProp.start === "number"
            ? lineNumberFromOffset(parsed.lineStarts, purposeProp.start)
            : iconObjLine,
        );
      }
    }
  }

  const lineLookup: ManifestLineLookup = {
    keyLine(key: string): number {
      return keyLines.get(key) ?? objLine;
    },
    iconLine(iconIndex: number): number {
      return iconLines.get(iconIndex) ?? keyLines.get("icons") ?? objLine;
    },
    iconPurposeLine(iconIndex: number): number {
      return (
        iconPurposeLines.get(iconIndex) ??
        iconLines.get(iconIndex) ??
        keyLines.get("icons") ??
        objLine
      );
    },
  };

  return { data: evaluated, lineLookup };
}

function validateManifestObject(
  context: RuleContext,
  manifestRelPath: string,
  safeManifestPath: string,
  parsed: Record<string, unknown>,
  lineLookup: ManifestLineLookup,
  violations: Violation[],
): void {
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
      line: lineLookup.keyLine("display"),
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
      line: lineLookup.keyLine("icons"),
      message: `Web app manifest \`${manifestRelPath}\` must define an \`icons\` array with at least \`192x192\` and \`512x512\` icons.`,
      fix: "Add PNG icon entries for `192x192` and `512x512` to the manifest `icons` array.",
      docsUrl: PWA_001_DOCS_URL,
    });
  } else {
    for (let idx = 0; idx < icons.length; idx += 1) {
      const icon = icons[idx];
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

      const iconLine = lineLookup.iconLine(idx, src);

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
            line: lineLookup.iconPurposeLine(idx, purposeRaw),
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
        line: lineLookup.keyLine("icons"),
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
        line: lineLookup.keyLine("icons"),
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

function validateManifestFile(
  context: RuleContext,
  manifestRelPath: string,
  violations: Violation[],
  explicit = false,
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

  if (isCodeManifestPath(manifestRelPath)) {
    const parsedFile = getAstCache(context).parseFile(
      safeManifestPath,
      manifestRelPath,
    );
    if (parsedFile === null) {
      violations.push({
        code: PWA_001_CODE,
        severity: context.severity,
        file: manifestRelPath,
        line: 1,
        message: `Web app manifest module \`${manifestRelPath}\` could not be parsed.`,
        fix: `Fix the TypeScript/JavaScript syntax errors in \`${manifestRelPath}\`.`,
        docsUrl: PWA_001_DOCS_URL,
      });
      return;
    }

    const extracted = extractCodeManifest(parsedFile);
    if (extracted === undefined) {
      if (explicit) {
        violations.push({
          code: PWA_001_CODE,
          severity: context.severity,
          file: manifestRelPath,
          line: 1,
          message: `Web app manifest module \`${manifestRelPath}\` does not have a statically extractable default-exported manifest object.`,
          fix: `Export a default function returning a manifest object literal (e.g. \`export default function manifest(): MetadataRoute.Manifest { return { ... }; }\`) or default-export an object literal.`,
          docsUrl: PWA_001_DOCS_URL,
        });
      }
      return;
    }

    validateManifestObject(
      context,
      manifestRelPath,
      safeManifestPath,
      extracted.data,
      extracted.lineLookup,
      violations,
    );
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

  const jsonLineLookup: ManifestLineLookup = {
    keyLine(key: string): number {
      return findJsonKeyLine(raw, key);
    },
    iconLine(_iconIndex: number, src: string): number {
      return src.length > 0
        ? findJsonStringValueLine(raw, src)
        : findJsonKeyLine(raw, "icons");
    },
    iconPurposeLine(_iconIndex: number, purpose: string): number {
      return findJsonStringValueLine(raw, purpose);
    },
  };

  validateManifestObject(
    context,
    manifestRelPath,
    safeManifestPath,
    parsed,
    jsonLineLookup,
    violations,
  );
}

export const pwaManifestAndIconsRule: Rule = {
  code: PWA_001_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title: "Validate PWA web app manifest, PNG icons, and HTML metadata parity",
  description:
    "Auto-enabled when a JSON web app manifest or Next.js App Router `app/manifest.{ts,js}` module is discovered (ignoring browser-extension `manifest_version` and build-output manifests) or when `pwa.enabled` is `true`. Validates manifest JSON or statically extracted `app/manifest.{ts,js}` default exports, required fields, `192x192` and `512x512` icons, bans combined `any maskable` purpose, verifies 24-byte PNG `IHDR` dimensions against `sizes`, and checks HTML `<link rel=\"manifest\">`, `theme-color`, and `apple-touch-icon` parity when HTML files are present.",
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
        true,
      );
      return violations;
    }

    const candidates = walkFiles(context.cwd, {
      cwd: context.cwd,
      ignore: context.config.ignore,
      predicate: (relPath) =>
        isWebManifestCandidateFile(relPath) ||
        isNextAppManifestCandidateFile(relPath),
    });

    const manifestPaths: string[] = [];
    for (const candidate of candidates) {
      const safeCandidate = resolveSafePathWithinCwd(context.cwd, candidate);
      if (safeCandidate === null) {
        continue;
      }
      if (isCodeManifestPath(candidate)) {
        manifestPaths.push(candidate);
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
            "`pwa.enabled` is `true` but no web app manifest (`manifest.webmanifest`, `site.webmanifest`, `manifest.json`, or Next.js `app/manifest.{ts,js}`) was found.",
          fix: "Add a web app manifest (e.g. `public/manifest.webmanifest` or `app/manifest.ts`) or set `pwa.manifestPath`.",
          docsUrl: PWA_001_DOCS_URL,
        });
      }
      return violations;
    }

    for (const manifestRelPath of manifestPaths) {
      validateManifestFile(context, manifestRelPath, violations, false);
    }

    return violations;
  },
};
