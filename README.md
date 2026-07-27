# webapp-generator-quality

A CLI-only repository quality tool for `webapp-generator` projects. It inspects a repository, reports GitHub/project best-practice gaps, and can apply safe file-based fixes without mutating GitHub settings.

## Commands

```bash
bun run src/cli.ts quality inspect <repo> --json
bun run src/cli.ts quality plan <repo> --profile standard --json
bun run src/cli.ts quality apply <repo> --profile standard
bun run src/cli.ts quality apply <repo> --profile standard --dry-run
```

All commands emit structured JSON for future UI consumption.

## Profiles

- `minimal`: CI, Dependabot, PR template
- `standard`: `minimal` plus dependency review, Claude review docs, `SECURITY.md`, and `CODEOWNERS`
- `secure`: `standard` plus manual recommendations for CodeQL, secret scanning, and rulesets

V1 only creates missing files. Existing files are preserved and reported as skipped/unchanged so apply is idempotent.

## Generated Files

- `.github/workflows/ci.yml`
- `.github/dependabot.yml`
- `.github/workflows/dependency-review.yml`
- `.github/pull_request_template.md`
- `CLAUDE.md`
- `REVIEW.md`
- `SECURITY.md`
- `.github/CODEOWNERS`
- `.editorconfig`

The quality report also checks for a deployment-like GitHub Actions workflow such as `cd.yml`, `deploy.yml`, `deployment.yml`, or `release.yml`. The tool reports missing CD as a manual setup item because provider commands and required secrets are repository-specific.

## Development

```bash
bun install
bun run check
```
