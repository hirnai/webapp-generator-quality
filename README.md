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
- `standard`: `minimal` plus dependency audit, Claude review docs, `SECURITY.md`, and `CODEOWNERS`
- `secure`: `standard` plus manual recommendations for CodeQL, secret scanning, and rulesets

## Runner selection

Generated CI, dependency audit, Claude review, and Dokku deployment workflows
default to GitHub-hosted `ubuntu-latest` runners. A repository owner can select
another runner pool by setting the GitHub Actions repository variable `RUNS_ON`
to a JSON array of labels, for example `["self-hosted","Linux","X64"]`.
The selector job itself always runs on `ubuntu-latest`, so setup does not queue
waiting for a self-hosted runner just to select a pool. There is no automatic
fallback. For custom pools, set the Actions secret `RUNNER_READ_TOKEN` to a
fine-grained token with read-only Administration access to this repository
(also configure a Dependabot secret for Dependabot CI). The selector checks
for one online runner with all requested labels and fails if none match or
the inventory cannot be read. Busy runners count as online.
`RUNS_ON` must be a non-empty JSON array. The Dokku deployment workflow reads
the same variable directly. The selector rejects fork pull requests before work
is sent to the selected pool and allows same-repository Dependabot CI. The
Claude comment workflow also rejects Dependabot PRs, so its secret-backed
review job cannot run for them. For private repositories, keep
GitHub's **Run workflows from fork pull requests** setting disabled
(`run_workflows_from_fork_pull_requests: false`). This tool does not change
GitHub settings. Public repositories need a separate runner approval and
isolation policy before using self-hosted pull request workflows.

Apply creates missing files and preserves existing custom files. Managed workflows
with supported repairs, including the file line limit, can be updated; repeated
applies are idempotent.

For pnpm repositories, generated CI passes an explicit version to
`pnpm/action-setup`. An exact `packageManager` value such as `pnpm@10.0.0` is
used as-is. If pnpm is detected only from `pnpm-lock.yaml`, the generator uses
pnpm 10 as its documented compatibility baseline; projects requiring another
release should add an exact `packageManager` value. Malformed values and ranges
are reported as a prerequisite and CI generation is skipped rather than emitting
a workflow that cannot install pnpm.

## Optional CD

For deployment setup independent of quality, use:

```sh
bun run src/cli.ts deployment inspect <repo> --json
bun run src/cli.ts deployment plan <repo> --json
bun run src/cli.ts deployment apply <repo> [--dry-run]
```

These commands manage only `.github/workflows/deploy.yml`. Inspection also reads GitHub repository and inherited organization variables and SSH secret metadata using `gh`. Set `DOKKU_HOST`, `DOKKU_APP`, `DOKKU_HOST_KEY`, and `DOKKU_USER` in the environment to check the selected target values. `DOKKU_USER` defaults to `dokku`. Set `DOKKU_DOCKERFILE` in the environment to opt in to image deploys when the repository has no root `Dockerfile`. Secret-backed target values are discoverable, but cannot be compared with explicitly selected values; inspection reports this limitation. Environment-scoped settings are not inspected because the managed workflow does not select an environment. Applying the workflow preserves quality files and repository policy; the Software Architect deployment job installs GitHub deployment variables and the SSH secret separately. After merging a setup PR, run a deployment check to verify the default branch. Ready describes setup, not a successful live deployment.

Deployment setup is opt-in. Passing `--deploy dokku` adds a managed GitHub Actions CD workflow that deploys to Dokku on every push to the repository default branch, independently of Code Quality results. Pull requests do not deploy. The generated workflow selects a strategy per repository:

- **Image deploy (opt-in):** selected when the repository has a root `Dockerfile` or `DOKKU_DOCKERFILE` is configured at generation time. A build job signs in to GHCR with its job-scoped `GITHUB_TOKEN` and publishes `ghcr.io/<owner>/<repo>:sha-<full commit SHA>` in lowercase. Manual dispatch can select a ref, and the tag uses the checked-out commit. The deploy job has only `contents: read`. On pushes it checks that the commit is still the default-branch head, then runs `git:from-image` over SSH with the published `image@sha256:<digest>`. Dokku pulls the built image; all application builds run in Actions.
- **Git-push deploy:** selected when no Dockerfile is detected and `DOKKU_DOCKERFILE` is not configured. The workflow keeps the existing source push so Dokku can build the app with its detected buildpack. No Dockerfile or GHCR setup is required.

To opt in to image deploys, add a root `Dockerfile`, or set `DOKKU_DOCKERFILE` in the environment when running `deployment plan` or `deployment apply` and as a repository variable for workflow runs. On the image path, provide a Docker-capable runner and allow the build job to write the GHCR package (`packages: write`). Optional repository variables `DOKKU_IMAGE` (full lowercase GHCR name without tag or digest) and `DOKKU_DOCKERFILE` (repository-relative path) override the defaults. The build context is the repository root.

Image deploys use Dokku 0.24+ for `git:from-image`, and per-app registry access is available in Dokku 0.25+. On the host, configure `dokku registry:login <app> ghcr.io <username> <token>` with a separate credential granted read access to that package (`read:packages`). Keep the token out of logs and shell history. Inspection checks local files and GitHub settings only. Repositories that keep the git-push strategy need none of these image-specific prerequisites.

**Verification and rollback (image path)** — The workflow fails unless `dokku git:report <app> --git-source-image` returns the exact published image name and digest. Record known-good references and retain their images in GHCR. To roll back, run `dokku git:from-image <app> <previous-image>@sha256:<previous-digest>` and verify the report again. The next default-branch push deploys a new image. Git-push deployments keep their existing behavior; roll them back by reverting the default-branch commit and pushing.
Automatic deploys run directly for pushes to the resolved default branch and verify that the candidate commit is still the current branch head at deploy time, so a stale queued run cannot force a rollback. Manual `workflow_dispatch` runs are authorized separately (by the repository-write access GitHub already requires) and can target an explicit `ref`.
Because Code Quality does not gate deployment, protect the default branch with required checks and PR-only merges if failing changes must not reach Dokku.

The generated workflow expects repository configuration:

- `DOKKU_HOST`: repository variable or secret
- `DOKKU_APP`: repository variable or secret
- `DOKKU_HOST_KEY`: repository variable or secret with the pinned Dokku SSH host key
- `DOKKU_SSH_PRIVATE_KEY`: repository secret
- `DOKKU_USER`: optional repository variable or secret, defaults to `dokku`
- `DOKKU_IMAGE`: optional repository variable on the image path for the untagged lowercase GHCR image name, defaults to `ghcr.io/<owner>/<repo>`
- `DOKKU_DOCKERFILE`: optional repository variable on the image path for the repository-relative Dockerfile path, defaults to `Dockerfile`; setting it at generation time also opts a repository without a root Dockerfile into image deploys

Pin `DOKKU_HOST_KEY` independently of deployment, for example from a trusted network:

```sh
ssh-keyscan -H dokku.example.com
```

Store the returned known_hosts line as `DOKKU_HOST_KEY`. Before deploying, the workflow scans the host, compares the scanned key with the pinned value, and writes only the pinned key to `known_hosts`. A missing, unreachable, or mismatched host key fails before any SSH deploy command; the unauthenticated scan result is never trusted on its own. Workflow secrets and trust values are passed through environment variables rather than interpolated into shell source.

Use `github inspect` or `github plan` with `--deploy dokku` to verify these repository settings. `github apply --deploy dokku` installs missing values only when matching environment variables are present. Non-secret values are stored as repository variables; `DOKKU_SSH_PRIVATE_KEY` is sent to GitHub as a repository secret through stdin and is never included in reports or command arguments.

These commands have separate responsibilities: `quality apply --deploy dokku` only generates or updates repository files, while `github apply --deploy dokku` applies repository variables and secrets for standalone CLI use. UI-triggered runs must continue to apply their `githubRepositorySettings` in the Software Architect runtime; invoking `quality apply` does not install those GitHub settings.

`standard` does not create deployment files unless a deploy target is explicitly requested.

## Generated Files

- `.github/workflows/ci.yml`
- `.github/workflows/runner-selection.yml`
- `.github/dependabot.yml`
- `.github/workflows/dependency-review.yml` (package-manager audit; no GitHub Advanced Security required)
- `.github/pull_request_template.md`
- `CLAUDE.md`
- `REVIEW.md`
- `SECURITY.md`
- `.github/CODEOWNERS`
- `.editorconfig`
- `.github/workflows/deploy.yml` only when `--deploy dokku` is passed

The quality report also checks for a deployment-like GitHub Actions workflow such as `cd.yml`, `deploy.yml`, `deployment.yml`, or `release.yml`. Missing CD is reported as optional unless a deploy target is explicitly requested.

## Repositories without JavaScript tooling

Inspection preserves existing project CI for Rust, Go, Python, shell, Make, and
other ecosystems. When a compliant `ci.yml` already contains project commands,
`package_manager` and `ci_scripts` are marked `applicable: false` with a passing
status and an explanation. No `package.json` or JavaScript project scripts are
required. This describes quality setup; it does not claim the project tests ran.

Missing or drifted CI, runtime-only fallback workflows, and JavaScript package
configuration errors still warn. Automatic generation of new CI remains based
on JavaScript package scripts; native projects should supply their own commands.
After upgrading, rerun inspection to replace warnings stored in older reports.

## Consumer repository file limit

Every profile installs a single **Code Quality** workflow at
`.github/workflows/ci.yml`. The source-file limit runs before dependency
installation and the repository's existing checks in the same job. Its embedded
Node checker requires no consumer dependency or script and rejects source files
above **1,000 lines**, including comments and blank lines.

Run `bun run src/cli.ts quality apply <repo> --profile standard` to adopt it.
Existing `check` or `ci` jobs, or a single unambiguous unconditional project job
(such as `repo-checks`), are patched in place, preserving their
job names, custom steps, other jobs, and triggers. The managed guard is refreshed
on subsequent applies. The old managed `file-lines.yml` is removed only after CI
has a valid replacement. Unsupported workflows and custom legacy guards are
preserved and reported for manual migration. Review the generated diff and commit
it; updating this tool alone does not modify consumer repositories.

New workflows publish the `check` status. After committing the migration, run
`bun run src/cli.ts github apply <owner/repo> --profile standard` to require it.
This adds `check` before removing the obsolete `file-lines` requirement, retaining
other existing required checks on otherwise compliant protection. For custom job
names such as `ci`, configure that actual status manually instead. App-bound legacy checks and ruleset-based
requirements need manual migration; failed cleanup is reported as blocked. GitHub plan or permission restrictions
are reported as blocked. An existing managed Dokku deployment is kept on the strategy selected for the
repository (image when a Dockerfile or `DOKKU_DOCKERFILE` is configured, otherwise git push); custom
deployment workflows are preserved for manual review.

The generated dependency audit runs on pull requests, default-branch pushes, a weekly
schedule, and manual dispatch. It checks production and development dependencies and
fails for moderate-or-higher advisories using the repository's package manager. It
does not rely on GitHub Advanced Security, so it also works for private repositories.
Generated Bun audits require Bun 1.2.21 or newer because that release added severity
filtering; an older version pinned in `packageManager` is reported for manual upgrade.
The job continues to report the `dependency-review` status-check name so existing
branch protection and rulesets do not require migration when the audit implementation
is regenerated. Repositories with no supported package manifest skip generation and
report the missing package-manager prerequisite for manual attention. Previously
generated workflows that use `actions/dependency-review-action` are replaced on the
next `quality apply`; custom dependency workflows are preserved.
Branch protection and rulesets remain external GitHub plan and administration
controls; generating this workflow does not enable or claim to enable them.

## Development

```bash
bun install
bun run check
```

Development and the full check suite require Go 1.25.1. Workflow linting runs
`actionlint` from its Go module at the pinned `v1.7.12` tag; Go verifies downloaded
module content using `go.sum`/the checksum database and caches it after the first run.

Source files have a maximum of **1,000 lines**, including comments and blank lines.
`bun run check:file-lines` checks JavaScript and TypeScript files (`.js`, `.jsx`,
`.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`), Vue/Svelte/Astro components
(`.vue`, `.svelte`, `.astro`), and Rust files (`.rs`) throughout the repository, including
tests and scripts. It includes tracked and non-ignored untracked files; ignored
dependencies/build output and non-source files such as documentation and lockfiles
are excluded. A final newline does not count as an extra line. Split oversized
files by responsibility before submitting a change. The full `bun run check`
command includes this check, so the existing CI enforces the same limit.

### Non-source and third-party files

Qt Linguist `.ts` XML catalogs are recognized by their XML declaration and TS
root instead of being mistaken for TypeScript. Authored TypeScript in the same
folder remains checked.

Declare actual upstream or generated files using reviewed, staged/tracked Git
attributes. For example, a vendored subtree can be declared explicitly:

```gitattributes
# Upstream dependency; maintained in its source repository.
tinygrad_repo/** linguist-vendored
# Generated output; edit the generator instead.
generated/client/** linguist-generated=true
```

Only `set`/`true` attributes exclude a file. `unset`/`false` keeps it checked.
Unstaged or global attribute rules do not change this policy. Directory names
and `.min.js` suffixes alone do not create exemptions. The local checker and
embedded CI checker share this policy and return excluded paths/reasons; passing
CLI output includes the excluded-file count. First-party sources retain the
same 1,000-line boundary and tracked-exception requirements.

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
