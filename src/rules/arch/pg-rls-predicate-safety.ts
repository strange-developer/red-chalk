import path from "node:path";
import { discoverSqlMigrations, readTextFileSafe } from "../../core/files.ts";
import {
  replayPostgresMigrations,
  type PgPolicyState,
  type PgTableState,
  type SqlMigrationFile,
  type SqlToken,
} from "../../core/sql.ts";
import {
  formatRuleDocsUrl,
  type Rule,
  type RuleContext,
  type Severity,
  type Violation,
} from "../../core/types.ts";

const PG_006_CODE = "PG-006";
const PG_006_DOCS_URL = formatRuleDocsUrl(PG_006_CODE);

export const PG_006_REMEDIATION =
  "Wrap `current_setting(...)` calls in RLS policy predicates inside a scalar subquery `(SELECT ...)` so PostgreSQL caches the value via an InitPlan instead of evaluating it per row, and guard `::uuid` / `CAST(... AS uuid)` casts with `nullif(current_setting(...), '')` (or an explicit regex/non-empty check) so empty or unset GUCs return `NULL` instead of throwing `22P02`.";

interface ParenPair {
  readonly open: number;
  readonly close: number;
  readonly isSelectSubquery: boolean;
}

const SQL_NON_FUNC_KEYWORDS = new Set([
  "select",
  "from",
  "where",
  "and",
  "or",
  "not",
  "in",
  "exists",
  "case",
  "when",
  "then",
  "else",
  "end",
  "is",
  "as",
  "any",
  "all",
  "some",
  "distinct",
  "between",
  "like",
  "ilike",
  "similar",
  "to",
  "using",
  "check",
  "with",
]);

const PASSTHROUGH_STRING_FUNCTIONS = new Set([
  "trim",
  "btrim",
  "ltrim",
  "rtrim",
  "lower",
  "upper",
  "coalesce",
]);

const GUARD_FUNCTIONS = new Set([
  "regexp_match",
  "regexp_matches",
  "regexp_like",
  "length",
  "char_length",
  "character_length",
  "octet_length",
]);

function isKw(token: SqlToken | undefined, keyword: string): boolean {
  return token !== undefined && token.kind === "word" && token.value === keyword;
}

function isSym(token: SqlToken | undefined, symbol: string): boolean {
  return token !== undefined && token.kind === "symbol" && token.value === symbol;
}

function isEmptyStringToken(token: SqlToken | undefined): boolean {
  return token !== undefined && token.kind === "string" && token.value === "";
}

function buildParenPairs(tokens: readonly SqlToken[]): readonly ParenPair[] {
  const stack: number[] = [];
  const pairs: ParenPair[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (isSym(tokens[i], "(")) {
      stack.push(i);
    } else if (isSym(tokens[i], ")")) {
      const open = stack.pop();
      if (open !== undefined) {
        const nextTok = tokens[open + 1];
        const isSelectSubquery = isKw(nextTok, "select") || isKw(nextTok, "with");
        pairs.push({ open, close: i, isSelectSubquery });
      }
    }
  }
  return pairs;
}

function findMatchingClose(
  pairs: readonly ParenPair[],
  openIndex: number,
): number {
  for (const pair of pairs) {
    if (pair.open === openIndex) {
      return pair.close;
    }
  }
  return -1;
}

function findInnermostEnclosingPair(
  pairs: readonly ParenPair[],
  spanStart: number,
  spanEnd: number,
): ParenPair | undefined {
  let best: ParenPair | undefined;
  for (const pair of pairs) {
    if (pair.open < spanStart && pair.close > spanEnd) {
      if (best === undefined || (pair.open > best.open && pair.close < best.close)) {
        best = pair;
      }
    }
  }
  return best;
}

function isInsideSelectSubquery(
  pairs: readonly ParenPair[],
  callStart: number,
  callClose: number,
): boolean {
  return pairs.some(
    (pair) =>
      pair.isSelectSubquery && pair.open < callStart && pair.close > callClose,
  );
}

function splitTopLevelCommasWithRanges(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
): readonly { readonly start: number; readonly end: number }[] {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  let segStart = start;
  let depth = 0;
  for (let i = start; i <= end; i += 1) {
    if (isSym(tokens[i], "(")) {
      depth += 1;
    } else if (isSym(tokens[i], ")")) {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && isSym(tokens[i], ",")) {
      ranges.push({ start: segStart, end: i - 1 });
      segStart = i + 1;
    }
  }
  if (segStart <= end) {
    ranges.push({ start: segStart, end });
  }
  return ranges;
}

function isEmptyStringExprSlice(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
): boolean {
  let s = start;
  let e = end;
  while (s <= e && isSym(tokens[s], "(") && isSym(tokens[e], ")")) {
    s += 1;
    e -= 1;
  }
  if (s > e) {
    return false;
  }
  // Empty string literal '' or ''::text / ''::varchar / CAST('' AS text)
  if (isEmptyStringToken(tokens[s])) {
    if (s === e) {
      return true;
    }
    if (isSym(tokens[s + 1], "::")) {
      return true;
    }
  }
  if (
    isKw(tokens[s], "cast") &&
    isSym(tokens[s + 1], "(") &&
    isEmptyStringToken(tokens[s + 2]) &&
    isKw(tokens[s + 3], "as")
  ) {
    return true;
  }
  return false;
}

function matchCastTypeAt(
  tokens: readonly SqlToken[],
  typeStart: number,
  limitExclusive: number,
): { readonly kind: "uuid" | "text" | "other"; readonly nextIndex: number } {
  let idx = typeStart;
  if (
    idx + 2 < limitExclusive &&
    isKw(tokens[idx], "pg_catalog") &&
    isSym(tokens[idx + 1], ".")
  ) {
    idx += 2;
  }
  const tok = tokens[idx];
  if (tok === undefined || idx >= limitExclusive) {
    return { kind: "other", nextIndex: idx };
  }
  if (isKw(tok, "uuid")) {
    return { kind: "uuid", nextIndex: idx + 1 };
  }
  if (isKw(tok, "text") || isKw(tok, "varchar") || isKw(tok, "bpchar")) {
    let nextIdx = idx + 1;
    if (isSym(tokens[nextIdx], "(")) {
      let depth = 0;
      while (nextIdx < limitExclusive) {
        if (isSym(tokens[nextIdx], "(")) {
          depth += 1;
        } else if (isSym(tokens[nextIdx], ")")) {
          depth -= 1;
          if (depth === 0) {
            nextIdx += 1;
            break;
          }
        }
        nextIdx += 1;
      }
    }
    return { kind: "text", nextIndex: nextIdx };
  }
  if (
    isKw(tok, "character") &&
    idx + 1 < limitExclusive &&
    isKw(tokens[idx + 1], "varying")
  ) {
    return { kind: "text", nextIndex: idx + 2 };
  }
  return { kind: "other", nextIndex: idx + 1 };
}

function getFunctionPrefixStart(
  tokens: readonly SqlToken[],
  openIndex: number,
): { readonly funcName: string; readonly start: number } | undefined {
  const fnTok = tokens[openIndex - 1];
  if (fnTok === undefined || (fnTok.kind !== "word" && fnTok.kind !== "quoted_ident")) {
    return undefined;
  }
  if (fnTok.kind === "word" && SQL_NON_FUNC_KEYWORDS.has(fnTok.value)) {
    return undefined;
  }
  const fnName = fnTok.value.toLowerCase();
  if (
    openIndex >= 3 &&
    isSym(tokens[openIndex - 2], ".") &&
    isKw(tokens[openIndex - 3], "pg_catalog")
  ) {
    return { funcName: fnName, start: openIndex - 3 };
  }
  return { funcName: fnName, start: openIndex - 1 };
}

function analyzeUuidCastForCall(
  tokens: readonly SqlToken[],
  pairs: readonly ParenPair[],
  callIdx: number,
  callClose: number,
): { readonly hasUuidCast: boolean; readonly wrappedInNullif: boolean } {
  let spanStart =
    callIdx >= 2 &&
    isSym(tokens[callIdx - 1], ".") &&
    isKw(tokens[callIdx - 2], "pg_catalog")
      ? callIdx - 2
      : callIdx;
  let spanEnd = callClose;
  let wrappedInNullif = false;

  for (let steps = 0; steps < 32; steps += 1) {
    // 1. Immediate postfix ::type cast
    if (isSym(tokens[spanEnd + 1], "::")) {
      const matched = matchCastTypeAt(tokens, spanEnd + 2, tokens.length);
      if (matched.kind === "uuid") {
        return { hasUuidCast: true, wrappedInNullif };
      }
      if (matched.kind === "text") {
        spanEnd = matched.nextIndex - 1;
        continue;
      }
      return { hasUuidCast: false, wrappedInNullif };
    }

    // CASE ... THEN/ELSE <span..> END
    if (
      (isKw(tokens[spanStart - 1], "then") || isKw(tokens[spanStart - 1], "else")) &&
      (isKw(tokens[spanEnd + 1], "end") ||
        isKw(tokens[spanEnd + 1], "when") ||
        isKw(tokens[spanEnd + 1], "else"))
    ) {
      let caseStart = -1;
      let caseNest = 0;
      let pDepth = 0;
      for (let i = spanStart - 1; i >= 0; i -= 1) {
        if (isSym(tokens[i], ")")) {
          pDepth += 1;
        } else if (isSym(tokens[i], "(")) {
          if (pDepth === 0) {
            break;
          }
          pDepth -= 1;
        } else if (pDepth === 0) {
          if (isKw(tokens[i], "end")) {
            caseNest += 1;
          } else if (isKw(tokens[i], "case")) {
            if (caseNest === 0) {
              caseStart = i;
              break;
            }
            caseNest -= 1;
          }
        }
      }
      if (caseStart !== -1) {
        let caseEnd = -1;
        let endNest = 0;
        let eDepth = 0;
        for (let i = spanEnd + 1; i < tokens.length; i += 1) {
          if (isSym(tokens[i], "(")) {
            eDepth += 1;
          } else if (isSym(tokens[i], ")")) {
            if (eDepth === 0) {
              break;
            }
            eDepth -= 1;
          } else if (eDepth === 0) {
            if (isKw(tokens[i], "case")) {
              endNest += 1;
            } else if (isKw(tokens[i], "end")) {
              if (endNest === 0) {
                caseEnd = i;
                break;
              }
              endNest -= 1;
            }
          }
        }
        if (caseEnd !== -1) {
          spanStart = caseStart;
          spanEnd = caseEnd;
          continue;
        }
      }
    }

    // 2. Move outward to innermost enclosing paren pair
    const enclosing = findInnermostEnclosingPair(pairs, spanStart, spanEnd);
    if (enclosing === undefined) {
      break;
    }

    const fnPrefix = getFunctionPrefixStart(tokens, enclosing.open);
    if (fnPrefix !== undefined) {
      // CAST(expr AS type)
      if (fnPrefix.funcName === "cast") {
        let asIdx = -1;
        let depth = 0;
        for (let i = spanEnd + 1; i < enclosing.close; i += 1) {
          if (isSym(tokens[i], "(")) {
            depth += 1;
          } else if (isSym(tokens[i], ")")) {
            depth = Math.max(0, depth - 1);
          } else if (depth === 0 && isKw(tokens[i], "as")) {
            asIdx = i;
            break;
          }
        }
        if (asIdx !== -1) {
          const matched = matchCastTypeAt(tokens, asIdx + 1, enclosing.close);
          if (matched.kind === "uuid") {
            return { hasUuidCast: true, wrappedInNullif };
          }
          if (matched.kind === "text") {
            spanStart = fnPrefix.start;
            spanEnd = enclosing.close;
            continue;
          }
        }
        return { hasUuidCast: false, wrappedInNullif };
      }

      // NULLIF(expr, '')
      if (fnPrefix.funcName === "nullif") {
        const argRanges = splitTopLevelCommasWithRanges(
          tokens,
          enclosing.open + 1,
          enclosing.close - 1,
        );
        const firstArg = argRanges[0];
        const secondArg = argRanges[1];
        if (
          firstArg !== undefined &&
          secondArg !== undefined &&
          spanStart >= firstArg.start &&
          spanEnd <= firstArg.end &&
          isEmptyStringExprSlice(tokens, secondArg.start, secondArg.end)
        ) {
          wrappedInNullif = true;
        }
        spanStart = fnPrefix.start;
        spanEnd = enclosing.close;
        continue;
      }

      // Pass-through string functions (trim, btrim, lower, upper, coalesce)
      if (PASSTHROUGH_STRING_FUNCTIONS.has(fnPrefix.funcName)) {
        spanStart = fnPrefix.start;
        spanEnd = enclosing.close;
        continue;
      }

      // Other function call (e.g. regexp_match, length, custom helper) does not directly cast to uuid
      return { hasUuidCast: false, wrappedInNullif };
    }

    // Grouping parentheses (expr) or scalar subquery (SELECT expr)
    const directlyWrapped =
      enclosing.open + 1 === spanStart && enclosing.close - 1 === spanEnd;
    const selectWrapped =
      isKw(tokens[enclosing.open + 1], "select") &&
      enclosing.open + 2 === spanStart &&
      enclosing.close - 1 === spanEnd;

    if (directlyWrapped || selectWrapped) {
      spanStart = enclosing.open;
      spanEnd = enclosing.close;
      continue;
    }

    break;
  }

  return { hasUuidCast: false, wrappedInNullif };
}

function extractSettingName(
  tokens: readonly SqlToken[],
  callIdx: number,
  callClose: number,
): string | undefined {
  const firstArg = tokens[callIdx + 2];
  if (firstArg !== undefined && firstArg.kind === "string" && callIdx + 2 < callClose) {
    return firstArg.value;
  }
  return undefined;
}

interface CurrentSettingCall {
  readonly callIdx: number;
  readonly callClose: number;
  readonly settingName?: string;
}

function findAllCurrentSettingCalls(
  tokens: readonly SqlToken[],
  pairs: readonly ParenPair[],
): readonly CurrentSettingCall[] {
  const calls: CurrentSettingCall[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (isKw(tokens[i], "current_setting") && isSym(tokens[i + 1], "(")) {
      const close = findMatchingClose(pairs, i + 1);
      if (close !== -1) {
        const settingName = extractSettingName(tokens, i, close);
        calls.push({
          callIdx: i,
          callClose: close,
          ...(settingName !== undefined ? { settingName } : {}),
        });
      }
    }
  }
  return calls;
}

function expandGuardSpan(
  tokens: readonly SqlToken[],
  pairs: readonly ParenPair[],
  callIdx: number,
  callClose: number,
): { readonly start: number; readonly end: number; readonly insideGuardFunc: boolean } {
  let start =
    callIdx >= 2 &&
    isSym(tokens[callIdx - 1], ".") &&
    isKw(tokens[callIdx - 2], "pg_catalog")
      ? callIdx - 2
      : callIdx;
  let end = callClose;

  for (let steps = 0; steps < 16; steps += 1) {
    if (isSym(tokens[end + 1], "::")) {
      const matched = matchCastTypeAt(tokens, end + 2, tokens.length);
      if (matched.kind === "text") {
        end = matched.nextIndex - 1;
        continue;
      }
    }
    const enclosing = findInnermostEnclosingPair(pairs, start, end);
    if (enclosing === undefined) {
      break;
    }
    const fnPrefix = getFunctionPrefixStart(tokens, enclosing.open);
    if (fnPrefix !== undefined) {
      if (GUARD_FUNCTIONS.has(fnPrefix.funcName)) {
        return { start: fnPrefix.start, end: enclosing.close, insideGuardFunc: true };
      }
      if (PASSTHROUGH_STRING_FUNCTIONS.has(fnPrefix.funcName)) {
        start = fnPrefix.start;
        end = enclosing.close;
        continue;
      }
      break;
    }
    const directlyWrapped =
      enclosing.open + 1 === start && enclosing.close - 1 === end;
    const selectWrapped =
      isKw(tokens[enclosing.open + 1], "select") &&
      enclosing.open + 2 === start &&
      enclosing.close - 1 === end;
    if (directlyWrapped || selectWrapped) {
      start = enclosing.open;
      end = enclosing.close;
      continue;
    }
    break;
  }

  return { start, end, insideGuardFunc: false };
}

function hasPredicateGuardForSetting(
  tokens: readonly SqlToken[],
  pairs: readonly ParenPair[],
  allCalls: readonly CurrentSettingCall[],
  targetCall: CurrentSettingCall,
): boolean {
  for (const call of allCalls) {
    if (
      targetCall.settingName !== undefined &&
      call.settingName !== undefined &&
      call.settingName !== targetCall.settingName
    ) {
      continue;
    }

    const { start, end, insideGuardFunc } = expandGuardSpan(
      tokens,
      pairs,
      call.callIdx,
      call.callClose,
    );

    // Inside regexp_match(...) / regexp_like(...) / length(...) / char_length(...)
    if (insideGuardFunc) {
      return true;
    }

    // Regex operator: ~, ~*, !~, !~*, SIMILAR TO
    if (
      isSym(tokens[end + 1], "~") ||
      (isSym(tokens[end + 1], "!") && isSym(tokens[end + 2], "~")) ||
      (isKw(tokens[end + 1], "similar") && isKw(tokens[end + 2], "to"))
    ) {
      return true;
    }

    // Non-empty string check: expr <> '' / expr != '' / '' <> expr / '' != expr
    if (
      (isSym(tokens[end + 1], "<>") || isSym(tokens[end + 1], "!=")) &&
      isEmptyStringToken(tokens[end + 2])
    ) {
      return true;
    }
    if (
      isEmptyStringToken(tokens[start - 2]) &&
      (isSym(tokens[start - 1], "<>") || isSym(tokens[start - 1], "!="))
    ) {
      return true;
    }

    // CASE WHEN current_setting(...) = '' THEN NULL ELSE current_setting(...)::uuid END
    const checksEqualEmpty =
      (isSym(tokens[end + 1], "=") && isEmptyStringToken(tokens[end + 2])) ||
      (isEmptyStringToken(tokens[start - 2]) && isSym(tokens[start - 1], "="));
    if (checksEqualEmpty && end < targetCall.callIdx) {
      let sawCaseBefore = false;
      for (let i = start - 1; i >= 0; i -= 1) {
        if (isKw(tokens[i], "case")) {
          sawCaseBefore = true;
          break;
        }
      }
      if (sawCaseBefore) {
        for (let i = end + 1; i < targetCall.callIdx; i += 1) {
          if (isKw(tokens[i], "else")) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

function inspectPolicyPredicate(
  tokens: readonly SqlToken[],
  clauseName: "USING" | "WITH CHECK",
  table: PgTableState,
  policy: PgPolicyState,
  file: string,
  severity: Severity,
  out: Violation[],
): void {
  const pairs = buildParenPairs(tokens);
  const calls = findAllCurrentSettingCalls(tokens, pairs);
  if (calls.length === 0) {
    return;
  }

  for (const call of calls) {
    const callTok = tokens[call.callIdx];
    const line = callTok?.line ?? policy.line;
    const settingExample = call.settingName ?? "app.tenant_id";

    // 1. InitPlan check: must be wrapped inside an enclosing (SELECT ...) subquery
    if (!isInsideSelectSubquery(pairs, call.callIdx, call.callClose)) {
      out.push({
        code: PG_006_CODE,
        severity,
        file,
        line,
        message: `RLS policy \`${policy.name}\` on \`${table.qualified}\` (${clauseName}) calls \`current_setting(...)\` without an InitPlan scalar subquery \`(SELECT ...)\`, causing per-row evaluation.`,
        fix: `Wrap \`current_setting(...)\` inside a scalar subquery so PostgreSQL evaluates it once per query via InitPlan (e.g. \`(SELECT nullif(current_setting('${settingExample}', true), '')::uuid)\`).`,
        docsUrl: PG_006_DOCS_URL,
      });
    }

    // 2. Unsafe ::uuid / CAST(... AS uuid) without nullif(..., '') or empty-string/regex guard
    const castAnalysis = analyzeUuidCastForCall(
      tokens,
      pairs,
      call.callIdx,
      call.callClose,
    );
    if (
      castAnalysis.hasUuidCast &&
      !castAnalysis.wrappedInNullif &&
      !hasPredicateGuardForSetting(tokens, pairs, calls, call)
    ) {
      out.push({
        code: PG_006_CODE,
        severity,
        file,
        line,
        message: `RLS policy \`${policy.name}\` on \`${table.qualified}\` (${clauseName}) casts \`current_setting(...)\` to \`uuid\` without empty-string protection (unset or empty GUC \`''::uuid\` fails with SQLSTATE \`22P02\`).`,
        fix: `Wrap \`current_setting(...)\` in \`nullif(..., '')\` before casting to \`uuid\` inside a scalar subquery (e.g. \`(SELECT nullif(current_setting('${settingExample}', true), '')::uuid)\`).`,
        docsUrl: PG_006_DOCS_URL,
      });
    }
  }
}

export const pgRlsPredicateSafetyRule: Rule = {
  code: PG_006_CODE,
  tier: "arch",
  defaultSeverity: "error",
  title:
    "Require safe InitPlan and null-safe casts for current_setting() in RLS policies",
  description:
    "Replays forward PostgreSQL migrations per migration root and inspects active Row Level Security policy `USING` and `WITH CHECK` predicates (including `ALTER POLICY` updates and dynamic `DO $$ EXECUTE format(...)` loops), flagging `current_setting(...)` calls not wrapped in an InitPlan `(SELECT ...)` subquery and unguarded `::uuid` / `CAST(... AS uuid)` casts without `nullif(..., '')`.",
  remediation: PG_006_REMEDIATION,
  configKeys: [
    "tiers.arch",
    "database.migrationsDir",
    "database.dialect",
    "rules.PG-006",
    "ignore",
  ],
  examples: {
    lang: "sql",
    bad: [
      "CREATE POLICY invoices_tenant_isolation ON invoices",
      "  USING (tenant_id = current_setting('app.tenant_id', true)::uuid);",
    ].join("\n"),
    good: [
      "CREATE POLICY invoices_tenant_isolation ON invoices",
      "  USING (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid))",
      "  WITH CHECK (tenant_id = (SELECT nullif(current_setting('app.tenant_id', true), '')::uuid));",
    ].join("\n"),
  },
  docsUrl: PG_006_DOCS_URL,
  run(context: RuleContext): readonly Violation[] {
    const dialect = context.config.database.dialect;
    if (dialect !== undefined && dialect !== "postgres") {
      return [];
    }

    const groups = discoverSqlMigrations(context, { respectChangedOnly: false });
    if (groups.length === 0) {
      return [];
    }

    const violations: Violation[] = [];

    for (const group of groups) {
      const migrations: SqlMigrationFile[] = [];
      for (const file of group.files) {
        const content = readTextFileSafe(path.resolve(context.cwd, file));
        if (content !== undefined) {
          migrations.push({ file, content });
        }
      }

      const state = replayPostgresMigrations(migrations);
      const liveTables = [...state.tables.values()].sort(
        (a, b) =>
          a.file.localeCompare(b.file) ||
          a.line - b.line ||
          a.qualified.localeCompare(b.qualified),
      );

      for (const table of liveTables) {
        if (table.isTemp) {
          continue;
        }

        const policies = [...table.policies.values()].sort(
          (a, b) =>
            a.file.localeCompare(b.file) ||
            a.line - b.line ||
            a.name.localeCompare(b.name),
        );

        for (const policy of policies) {
          if (policy.usingTokens !== undefined) {
            inspectPolicyPredicate(
              policy.usingTokens,
              "USING",
              table,
              policy,
              policy.usingFile ?? policy.file,
              context.severity,
              violations,
            );
          }
          if (policy.withCheckTokens !== undefined) {
            inspectPolicyPredicate(
              policy.withCheckTokens,
              "WITH CHECK",
              table,
              policy,
              policy.withCheckFile ?? policy.file,
              context.severity,
              violations,
            );
          }
        }
      }
    }

    return violations.sort(
      (a, b) =>
        a.file.localeCompare(b.file) ||
        (a.line ?? 0) - (b.line ?? 0) ||
        a.message.localeCompare(b.message),
    );
  },
};
