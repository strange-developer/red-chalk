# red-chalk

Deterministic, agent-native verification CLI for TypeScript apps and web frontends.

## Requirements

- Node.js `>=26.0.0` (see `.nvmrc`)
- `playwright` (optional peer dependency — required only when running `ux` tier rules; `--tier all` skips `ux` when `ux.baseUrl` is unset)

## Quickstart

```bash
pnpm add -D red-chalk
```

Run checks:

```bash
# Default: static tier, zero-ANSI agent format
npx red-chalk check

# Run specific tiers or formats
npx red-chalk check --tier static --format human
npx red-chalk check --tier all --format json
npx red-chalk check --changed

# Use a custom config file
npx red-chalk check --config ./red-chalk.config.ts

# List registered rules
npx red-chalk rules
npx red-chalk rules --format human
npx red-chalk rules --format json
```

## Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | Pass (no `error` violations) |
| `1` | One or more `error` violations found |
| `2` | Configuration or runtime failure |

## Configuration

Create `red-chalk.config.ts` in your project root:

```ts
import { defineConfig } from "red-chalk";

export default defineConfig({
  tiers: {
    static: true,
    arch: true,
    ux: true,
  },
  rules: {
    "TS-001": "error",
  },
  ignore: ["generated"],
  database: {
    dialect: "postgres",
    schemaPath: "prisma/schema.prisma",
    tenantColumns: ["tenant_id"],
  },
  queues: {
    provider: "bullmq",
    dir: "src/queues",
  },
  nestjs: {
    enabled: true,
    srcDir: "src",
  },
  pwa: {
    enabled: true,
    manifestPath: "public/manifest.webmanifest",
  },
  security: {
    requireCsp: true,
    requireHsts: true,
  },
  finops: {
    llmClients: ["openai", "@anthropic-ai/sdk"],
  },
  ux: {
    baseUrl: "http://localhost:3000",
    headless: true,
  },
  localRulesDir: ".red-chalk/rules",
});
```

All config blocks (`database`, `queues`, `nestjs`, `pwa`, `security`, `finops`, `ux`) are optional and strictly validated against unknown keys.

## Output Formats

- **`agent`** (default): Zero-ANSI, token-efficient numbered list with exact rule code, location, message, fix hint, and docs URL.
- **`human`**: Concise readable summary for interactive terminal runs.
- **`json`**: Structured JSON output for tooling and CI pipelines.

Example `agent` output:

```text
[FAIL] red-chalk (tier: static) — 1 error
1. [TS-001] src/example.ts:12
   Disallowed type escape hatch `as any`.
   Fix: Replace `as any` with `unknown` and narrow with a type guard.
   Docs: docs/rules.md#ts-001
```

## Local Metrics & `stats`

Run metrics logging is **100% opt-in**, local-only (zero network calls), and records only the project basename, timings, counts, and rule codes (never file paths or violation messages).

Resolution precedence: `--stats-file <path>` > `RED_CHALK_STATS_FILE` > `config.statsFile`.

```bash
# Append metrics for a single run
npx red-chalk check --stats-file ~/.red-chalk/stats.jsonl

# Or enable across projects via environment variable
export RED_CHALK_STATS_FILE=~/.red-chalk/stats.jsonl
npx red-chalk check

# Summarize recorded runs (agent | human | json)
npx red-chalk stats
npx red-chalk stats --format human --project my-app --since 7
npx red-chalk stats --stats-file ~/.red-chalk/stats.jsonl --format json
```

Repository config also supports an optional `statsFile` field, which is strictly confined to the repository root:

```ts
export default defineConfig({
  statsFile: ".red-chalk/stats.jsonl",
});
```

- When `--stats-file` or `RED_CHALK_STATS_FILE` is set without `--config`, `red-chalk stats` skips loading `red-chalk.config.ts`.
- Append I/O failures emit `[WARN]` on `stderr` only, preserving `check` `stdout` purity and exit code.

## Documentation

- [Rule Reference](docs/rules.md) — auto-generated from `RULE_REGISTRY` (`pnpm docs:gen` / `pnpm docs:check`)
- [Releasing Guide](docs/releasing.md) — manual OIDC release process and SemVer policy
- [Security Policy](SECURITY.md) — private vulnerability disclosure
