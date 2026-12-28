# red-chalk

Deterministic, agent-native verification CLI for TypeScript apps and web frontends.

## Requirements

- Node.js `>=26.0.0` (see `.nvmrc`)
- `playwright` (optional peer dependency — required only when running `--tier ux` rules)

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
  },
  queues: {
    provider: "bullmq",
    dir: "src/queues",
  },
  nestjs: {
    enabled: true,
    srcDir: "src",
  },
  ux: {
    baseUrl: "http://localhost:3000",
    headless: true,
  },
  localRulesDir: ".red-chalk/rules",
});
```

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

## Documentation

- [Rule Reference](docs/rules.md) — auto-generated from `RULE_REGISTRY` (`pnpm docs:gen` / `pnpm docs:check`)
- [Releasing Guide](docs/releasing.md) — manual OIDC release process and SemVer policy
- [Security Policy](SECURITY.md) — private vulnerability disclosure
