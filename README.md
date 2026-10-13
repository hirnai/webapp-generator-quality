# webapp-generator-quality

A CLI-only repository quality tool for `webapp-generator` projects. It inspects a repository, reports GitHub/project best-practice gaps, and can apply safe file-based fixes without mutating GitHub settings.

## Commands

```bash
bun run src/cli.ts quality inspect <repo> --json
bun run src/cli.ts quality plan <repo> --profile standard --json
bun run src/cli.ts quality apply <repo> --profile standard
bun run src/cli.ts quality apply <repo> --profile standard --dry-run
bun run src/cli.ts quality apply <repo> --profile standard --deploy dokku
```

All commands emit structured JSON for future UI consumption.

## Profiles

- `minimal`: CI, Dependabot, PR template
- `standard`: `minimal` plus dependency review, Claude review docs, `SECURITY.md`, and `CODEOWNERS`
- `secure`: `standard` plus manual recommendations for CodeQL, secret scanning, and rulesets

V1 only creates missing files. Existing files are preserved and reported as skipped/unchanged so apply is idempotent.

## Optional CD

Deployment setup is opt-in. Passing `--deploy dokku` adds a managed GitHub Actions CD workflow that deploys to Dokku after the generated `CI` workflow passes on the repository default branch.
The workflow force-updates the Dokku app ref, treating GitHub as the source of truth and Dokku git history as deployment state.

The generated workflow expects repository configuration:

- `DOKKU_HOST`: repository variable or secret
- `DOKKU_APP`: repository variable or secret
- `DOKKU_SSH_PRIVATE_KEY`: repository secret
- `DOKKU_USER`: optional repository variable or secret, defaults to `dokku`

Use `github inspect` or `github plan` with `--deploy dokku` to verify these repository settings. `github apply --deploy dokku` installs missing values only when matching environment variables are present. Non-secret values are stored as repository variables; `DOKKU_SSH_PRIVATE_KEY` is sent to GitHub as a repository secret through stdin and is never included in reports or command arguments.

These commands have separate responsibilities: `quality apply --deploy dokku` only generates or updates repository files, while `github apply --deploy dokku` applies repository variables and secrets for standalone CLI use. UI-triggered runs must continue to apply their `githubRepositorySettings` in the Software Architect runtime; invoking `quality apply` does not install those GitHub settings.

`standard` does not create deployment files unless a deploy target is explicitly requested.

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
- `.github/workflows/deploy.yml` only when `--deploy dokku` is passed

The quality report also checks for a deployment-like GitHub Actions workflow such as `cd.yml`, `deploy.yml`, `deployment.yml`, or `release.yml`. Missing CD is reported as optional unless a deploy target is explicitly requested.

## Development

```bash
bun install
bun run check
```

Source files have a maximum of **1,000 lines**, including comments and blank lines.
`bun run check:file-lines` checks JavaScript and TypeScript files (`.js`, `.jsx`,
`.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) throughout the repository, including
tests and scripts. It includes tracked and non-ignored untracked files; ignored
dependencies/build output and non-source files such as documentation and lockfiles
are excluded. A final newline does not count as an extra line. Split oversized
files by responsibility before submitting a change. The full `bun run check`
command includes this check, so the existing CI enforces the same limit.
