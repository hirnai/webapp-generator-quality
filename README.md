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

- `minimal`: CI, source file line limit workflow, Dependabot, PR template
- `standard`: `minimal` plus dependency review, Claude review docs, `SECURITY.md`, and `CODEOWNERS`
- `secure`: `standard` plus manual recommendations for CodeQL, secret scanning, and rulesets

Apply creates missing files and preserves existing custom files. Managed workflows
with supported repairs, including the file line limit, can be updated; repeated
applies are idempotent.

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
- `.github/workflows/file-lines.yml`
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

## Consumer repository file limit

Every profile installs `.github/workflows/file-lines.yml`. Its `file-lines` job
fails when a source file exceeds **1,000 lines**, including comments and blank
lines. It runs on pull requests and pushes and can also be dispatched manually.
The workflow embeds the same checker used locally here, requires no dependency
installation or consumer `check` script, and is independent of any existing CI.

To adopt it in an existing consumer repository:

1. Run `bun run src/cli.ts quality apply <repo> --profile standard`.
2. Commit and push the generated workflow.
3. Run `bun run src/cli.ts github apply <owner/repo> --profile standard` to require
   `file-lines` in default-branch protection, or add that required check manually
   in the repository's ruleset. This is separate from generating repository files.

The new required check is added to otherwise compliant protection without
replacing existing checks. If GitHub permissions or plan restrictions prevent
configuration, the report marks it blocked. Managed file-limit workflows are
refreshed on subsequent applies. An unmanaged file at the same path is preserved
and reported for manual repair; it is not certified as enforcing the limit.
Existing consumer repositories receive these changes when the tool is rerun;
updating the generator alone does not modify them.

## Development

```bash
bun install
bun run check
```

Source files have a maximum of **1,000 lines**, including comments and blank lines.
`bun run check:file-lines` checks JavaScript and TypeScript files (`.js`, `.jsx`,
`.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) and Vue/Svelte/Astro components
(`.vue`, `.svelte`, `.astro`) throughout the repository, including
tests and scripts. It includes tracked and non-ignored untracked files; ignored
dependencies/build output and non-source files such as documentation and lockfiles
are excluded. A final newline does not count as an extra line. Split oversized
files by responsibility before submitting a change. The full `bun run check`
command includes this check, so the existing CI enforces the same limit.

### Tracked exceptions

An existing oversized file may use a first-line comment with a fixed cap and a
GitHub issue URL (after the shebang for executable scripts):

```ts
// file-lines-exception: max=1481 issue=https://github.com/owner/repo/issues/123
```

Vue/markup files use `<!-- file-lines-exception: max=1481 issue=https://github.com/owner/repo/issues/123 -->`.
The cap includes the exception comment. The checker prints accepted exceptions,
fails if a file grows beyond its cap, and requires removal of the comment once
the file reaches 1,000 lines or fewer. Malformed exceptions fail the check.
Issue URLs are validated syntactically; the check does not query GitHub.
Reviewers should only approve exceptions for existing debt with a tracking issue,
and must not raise caps to accommodate growth.
