# Releasing `red-chalk`

> **Status:** Automated release workflow setup (`.github/workflows/release.yml`, `npm-release` GitHub Environment, and npm Trusted Publishing / OIDC) is intentionally deferred until the first release is ready.

## Planned Release Architecture

When publishing begins, releases will be manual (`workflow_dispatch`), owner-only, and published via npm Trusted Publishing (OIDC) with provenance — without automatic release triggers or long-lived `NPM_TOKEN` secrets.

## Strict SemVer & Rule Code Policy

- **Rule codes are immutable.** Once published (for example, `TS-001`), a rule code must never change meaning or be reassigned.
- **Never reuse retired rule codes.** Deprecated or removed rules retire their code permanently.
- **`patch`**: Bug fixes, false-positive reductions, docs updates, or internal refactors that do not add rules or break behavior.
- **`minor`**: New rules (for example, adding a rule to `static`, `arch`, or `ux`), new opt-in config fields, or non-breaking CLI/reporter enhancements.
- **`major`**: Removing or retiring a rule code, turning a previously passing pattern into a breaking default `error` without opt-in, removing/renaming CLI flags or exit codes, dropping Node.js support, or breaking the `defineConfig` / `RULE_REGISTRY` public API.
