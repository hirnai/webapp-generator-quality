import { managedFileLinesSteps } from "./code-quality-workflow";
import type { DetectedStack, PackageManager, ScriptName } from "./types";

export function renderCiWorkflow(detected: DetectedStack): string {
  if (detected.packageManagerVersionError) {
    throw new Error(`Cannot render pnpm CI: ${detected.packageManagerVersionError}`);
  }
  const install = installCommand(detected.packageManager);
  const setup = setupSteps(detected);
  const scriptSteps = detected.scripts.map((script) => renderScriptStep(script, detected.packageManager));
  const fallback = scriptSteps.length
    ? ""
    : `
      - name: Verify runtime
        run: ${runtimeVersionCommand(detected.packageManager)}
`;

  return trimYaml(`name: Code Quality

on:
  pull_request:
  push:
    branches:
      - ${yamlSingleQuoted(detected.defaultBranch)}
  workflow_dispatch:

permissions:
  contents: read

jobs:
  select_runner:
    name: select-ci-runner
    uses: ./.github/workflows/runner-selection.yml
    secrets:
      RUNNER_READ_TOKEN: \${{ secrets.RUNNER_READ_TOKEN }}

  check:
    needs: select_runner
    runs-on: \${{ fromJSON(needs.select_runner.outputs.runs_on) }}

    steps:
      - name: Checkout
        uses: actions/checkout@v7
${managedFileLinesSteps()}
${setup}
      - name: Install dependencies
        run: ${install}
${scriptSteps.join("")}${fallback}
`);
}

export function renderDependabot(detected: DetectedStack): string {
  const ecosystems = [
    dependabotEntry("npm", "/", "weekly"),
    dependabotEntry("github-actions", "/", "weekly"),
  ];

  if (detected.hasDockerfile) {
    ecosystems.push(dependabotEntry("docker", "/", "weekly"));
  }

  return trimYaml(`version: 2
updates:
${ecosystems.join("")}`);
}

export function renderDependencyReviewWorkflow(detected: DetectedStack): string {
  if (detected.packageManager === "unknown") {
    throw new Error("Cannot render dependency audit: no supported package manager or package manifest was detected.");
  }
  if (detected.packageManagerVersionError) {
    throw new Error(`Cannot render dependency audit: ${detected.packageManagerVersionError}`);
  }
  const compatibilityError = dependencyAuditCompatibilityError(detected);
  if (compatibilityError) {
    throw new Error(`Cannot render dependency audit: ${compatibilityError}`);
  }
  return trimYaml(`# Managed by webapp-generator quality. Safe to regenerate.
name: Dependency Audit

on:
  pull_request:
  push:
    branches:
      - ${yamlSingleQuoted(detected.defaultBranch)}
  schedule:
    - cron: '17 4 * * 1'
  workflow_dispatch:

permissions:
  contents: read

jobs:
  select_runner:
    name: select-dependency-review-runner
    uses: ./.github/workflows/runner-selection.yml
    secrets:
      RUNNER_READ_TOKEN: \${{ secrets.RUNNER_READ_TOKEN }}

  dependency-audit:
    # Keep this check name stable for repositories that already require it.
    name: dependency-review
    needs: select_runner
    runs-on: \${{ fromJSON(needs.select_runner.outputs.runs_on) }}
    steps:
      - name: Checkout
        uses: actions/checkout@v7
${setupSteps(detected)}
      - name: Audit dependencies
        run: ${auditCommand(detected)}
`);
}

export type DokkuDeployStrategy = "image" | "git-push";

/** Image deploys are opt-in: a detected Dockerfile or an explicit DOKKU_DOCKERFILE selects them. */
export function dokkuDeployStrategy(detected: DetectedStack): { strategy: DokkuDeployStrategy; reason: string } {
  const dockerfile = detected.dokkuDockerfile?.trim();
  if (dockerfile) {
    return { strategy: "image", reason: `DOKKU_DOCKERFILE is configured as ${dockerfile}.` };
  }
  if (detected.hasDockerfile) {
    return { strategy: "image", reason: "A Dockerfile is present at the repository root." };
  }
  return {
    strategy: "git-push",
    reason: "No Dockerfile is present at the repository root and DOKKU_DOCKERFILE is not configured.",
  };
}

export function renderDokkuDeployWorkflow(detected: DetectedStack): string {
  return dokkuDeployStrategy(detected).strategy === "image"
    ? renderDokkuImageDeployWorkflow(detected)
    : renderDokkuGitPushDeployWorkflow(detected);
}

function renderDokkuImageDeployWorkflow(detected: DetectedStack): string {
  const defaultBranch = yamlSingleQuoted(detected.defaultBranch);
  return trimYaml(`# Managed by webapp-generator quality. Safe to regenerate.
name: Deploy

on:
  push:
    branches:
      - ${defaultBranch}
  workflow_dispatch:
    inputs:
      ref:
        description: Git ref to deploy. Defaults to the current default-branch head. Manual dispatch is authorized by repository write access and may target an explicit ref.
        required: false
        type: string

permissions:
  contents: read

concurrency:
  group: dokku-production
  cancel-in-progress: false

jobs:
  build:
    runs-on: \${{ fromJSON(vars.RUNS_ON || '["ubuntu-latest"]') }}
    permissions:
      contents: read
      packages: write
    outputs:
      image: \${{ steps.meta.outputs.image }}
      digest: \${{ steps.publish.outputs.digest }}
    steps:
      - uses: actions/checkout@v7
        with:
          ref: \${{ github.event.inputs.ref || github.sha }}
          persist-credentials: false

      - name: Identify image and commit
        id: meta
        env:
          IMAGE: \${{ vars.DOKKU_IMAGE }}
        run: |
          image="\${IMAGE:-ghcr.io/\${GITHUB_REPOSITORY,,}}"
          [[ "$image" =~ ^ghcr[.]io/[a-z0-9._/-]+$ ]] || { echo "::error::Expected an untagged GHCR image name"; exit 1; }
          echo "image=$image" >> "$GITHUB_OUTPUT"
          echo "tag=$image:sha-$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"

      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: \${{ github.actor }}
          password: \${{ secrets.GITHUB_TOKEN }}

      - name: Build and publish image
        id: publish
        uses: docker/build-push-action@v6
        with:
          context: .
          file: \${{ vars.DOKKU_DOCKERFILE || 'Dockerfile' }}
          tags: \${{ steps.meta.outputs.tag }}
          push: true

  deploy:
    needs: build
    permissions:
      contents: read
    name: Deploy to Dokku
    runs-on: \${{ fromJSON(vars.RUNS_ON || '["ubuntu-latest"]') }}
    env:
      IMAGE: \${{ needs.build.outputs.image }}
      DIGEST: \${{ needs.build.outputs.digest }}
      DOKKU_HOST: \${{ vars.DOKKU_HOST || secrets.DOKKU_HOST }}
      DOKKU_APP: \${{ vars.DOKKU_APP || secrets.DOKKU_APP }}
      DOKKU_USER: \${{ vars.DOKKU_USER || secrets.DOKKU_USER || 'dokku' }}
      DOKKU_HOST_KEY: \${{ vars.DOKKU_HOST_KEY || secrets.DOKKU_HOST_KEY }}
    steps:
      - name: Checkout
        uses: actions/checkout@v7
        with:
          ref: \${{ github.event.inputs.ref || github.sha }}
          fetch-depth: 0

      - name: Verify candidate commit is still the current default-branch head
        if: github.event_name == 'push'
        run: |
          branch=${shellSingleQuoted(detected.defaultBranch)}
          candidate_sha="\${{ github.sha }}"
          current_sha="$(git ls-remote origin "refs/heads/$branch" | cut -f1)"
          if [ "$candidate_sha" != "$current_sha" ]; then
            echo "::error::Refusing to deploy $candidate_sha: $branch is now at $current_sha. This run is stale (an out-of-order completion or a rerun of an old run) and would roll production back." >&2
            exit 1
          fi

      - name: Validate deploy configuration
        env:
          DOKKU_SSH_PRIVATE_KEY: \${{ secrets.DOKKU_SSH_PRIVATE_KEY }}
        run: |
          test -n "$DOKKU_HOST" || { echo "::error::DOKKU_HOST is required." >&2; exit 1; }
          test -n "$DOKKU_APP" || { echo "::error::DOKKU_APP is required." >&2; exit 1; }
          test -n "$DOKKU_HOST_KEY" || { echo "::error::DOKKU_HOST_KEY is required. Configure the pinned Dokku SSH host key in deployment settings." >&2; exit 1; }
          test -n "$DOKKU_SSH_PRIVATE_KEY" || { echo "::error::DOKKU_SSH_PRIVATE_KEY is required." >&2; exit 1; }

      - name: Configure SSH
        env:
          DOKKU_SSH_PRIVATE_KEY: \${{ secrets.DOKKU_SSH_PRIVATE_KEY }}
        run: |
          mkdir -p ~/.ssh
          umask 077
          printf '%s\\n' "$DOKKU_SSH_PRIVATE_KEY" > ~/.ssh/dokku
          chmod 600 ~/.ssh/dokku

      - name: Verify Dokku host key
        run: |
          host="$DOKKU_HOST"
          expected="$DOKKU_HOST_KEY"
          test -n "$host" || { echo "::error::DOKKU_HOST is required to verify the Dokku host key." >&2; exit 1; }
          test -n "$expected" || { echo "::error::DOKKU_HOST_KEY is required. Configure the pinned Dokku SSH host key in deployment settings." >&2; exit 1; }
          key_material() {
            awk '
              NF >= 2 && $1 !~ /^#/ {
                if ($1 ~ /^(ssh-|ecdsa-|sk-)/) {
                  print $1 " " $2
                } else if (NF >= 3) {
                  print $2 " " $3
                }
              }
            ' | sort -u
          }
          expected_keys="$(printf '%s\\n' "$expected" | key_material)"
          test -n "$expected_keys" || { echo "::error::DOKKU_HOST_KEY does not contain a valid SSH host key. Use the output of ssh-keyscan for the Dokku host." >&2; exit 1; }
          scanned="$(ssh-keyscan -T 10 -H "$host" 2>/dev/null || true)"
          scanned_keys="$(printf '%s\\n' "$scanned" | key_material)"
          test -n "$scanned_keys" || { echo "::error::Could not retrieve an SSH host key for $host. Refusing to deploy." >&2; exit 1; }
          matched=0
          while IFS= read -r key; do
            test -n "$key" || continue
            if grep -Fqx -- "$key" <<< "$scanned_keys"; then
              matched=1
              break
            fi
          done <<< "$expected_keys"
          test "$matched" -eq 1 || { echo "::error::The SSH host key for $host does not match the pinned DOKKU_HOST_KEY. Refusing to deploy." >&2; exit 1; }
          mkdir -p ~/.ssh
          umask 077
          : > ~/.ssh/known_hosts
          while IFS= read -r key; do
            test -n "$key" || continue
            printf '%s %s\\n' "$host" "$key" >> ~/.ssh/known_hosts
          done <<< "$expected_keys"

      - name: Deploy to Dokku
        run: |
          [[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "::error::Invalid published digest"; exit 1; }
          ssh -i ~/.ssh/dokku -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$HOME/.ssh/known_hosts "$DOKKU_USER@$DOKKU_HOST" git:from-image "$DOKKU_APP" "$IMAGE@$DIGEST"

      - name: Verify deployed image digest
        run: |
          actual="$(ssh -i ~/.ssh/dokku -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$HOME/.ssh/known_hosts "$DOKKU_USER@$DOKKU_HOST" git:report "$DOKKU_APP" --git-source-image)"
          if [ "$actual" != "$IMAGE@$DIGEST" ]; then
            echo "::error::Dokku source image does not match $IMAGE@$DIGEST" >&2
            exit 1
          fi
`);
}

function renderDokkuGitPushDeployWorkflow(detected: DetectedStack): string {
  const defaultBranch = yamlSingleQuoted(detected.defaultBranch);
  return trimYaml(`# Managed by webapp-generator quality. Safe to regenerate.
name: Deploy

on:
  push:
    branches:
      - ${defaultBranch}
  workflow_dispatch:
    inputs:
      ref:
        description: Git ref to deploy. Defaults to the current default-branch head. Manual dispatch is authorized by repository write access and may target an explicit ref.
        required: false
        type: string

permissions:
  contents: read

concurrency:
  group: dokku-production
  cancel-in-progress: false

jobs:
  deploy:
    name: Deploy to Dokku
    runs-on: \${{ fromJSON(vars.RUNS_ON || '["ubuntu-latest"]') }}
    env:
      DOKKU_HOST: \${{ vars.DOKKU_HOST || secrets.DOKKU_HOST }}
      DOKKU_APP: \${{ vars.DOKKU_APP || secrets.DOKKU_APP }}
      DOKKU_USER: \${{ vars.DOKKU_USER || secrets.DOKKU_USER || 'dokku' }}
      DOKKU_HOST_KEY: \${{ vars.DOKKU_HOST_KEY || secrets.DOKKU_HOST_KEY }}
    steps:
      - name: Checkout
        uses: actions/checkout@v7
        with:
          ref: \${{ github.event.inputs.ref || github.sha }}
          fetch-depth: 0

      - name: Verify candidate commit is still the current default-branch head
        if: github.event_name == 'push'
        run: |
          branch=${shellSingleQuoted(detected.defaultBranch)}
          candidate_sha="\${{ github.sha }}"
          current_sha="$(git ls-remote origin "refs/heads/$branch" | cut -f1)"
          if [ "$candidate_sha" != "$current_sha" ]; then
            echo "::error::Refusing to deploy $candidate_sha: $branch is now at $current_sha. This run is stale (an out-of-order completion or a rerun of an old run) and would roll production back." >&2
            exit 1
          fi

      - name: Validate deploy configuration
        env:
          DOKKU_SSH_PRIVATE_KEY: \${{ secrets.DOKKU_SSH_PRIVATE_KEY }}
        run: |
          test -n "$DOKKU_HOST" || { echo "::error::DOKKU_HOST is required." >&2; exit 1; }
          test -n "$DOKKU_APP" || { echo "::error::DOKKU_APP is required." >&2; exit 1; }
          test -n "$DOKKU_HOST_KEY" || { echo "::error::DOKKU_HOST_KEY is required. Configure the pinned Dokku SSH host key in deployment settings." >&2; exit 1; }
          test -n "$DOKKU_SSH_PRIVATE_KEY" || { echo "::error::DOKKU_SSH_PRIVATE_KEY is required." >&2; exit 1; }

      - name: Configure SSH
        env:
          DOKKU_SSH_PRIVATE_KEY: \${{ secrets.DOKKU_SSH_PRIVATE_KEY }}
        run: |
          mkdir -p ~/.ssh
          umask 077
          printf '%s\\n' "$DOKKU_SSH_PRIVATE_KEY" > ~/.ssh/dokku
          chmod 600 ~/.ssh/dokku

      - name: Verify Dokku host key
        run: |
          host="$DOKKU_HOST"
          expected="$DOKKU_HOST_KEY"
          test -n "$host" || { echo "::error::DOKKU_HOST is required to verify the Dokku host key." >&2; exit 1; }
          test -n "$expected" || { echo "::error::DOKKU_HOST_KEY is required. Configure the pinned Dokku SSH host key in deployment settings." >&2; exit 1; }
          key_material() {
            awk '
              NF >= 2 && $1 !~ /^#/ {
                if ($1 ~ /^(ssh-|ecdsa-|sk-)/) {
                  print $1 " " $2
                } else if (NF >= 3) {
                  print $2 " " $3
                }
              }
            ' | sort -u
          }
          expected_keys="$(printf '%s\\n' "$expected" | key_material)"
          test -n "$expected_keys" || { echo "::error::DOKKU_HOST_KEY does not contain a valid SSH host key. Use the output of ssh-keyscan for the Dokku host." >&2; exit 1; }
          scanned="$(ssh-keyscan -T 10 -H "$host" 2>/dev/null || true)"
          scanned_keys="$(printf '%s\\n' "$scanned" | key_material)"
          test -n "$scanned_keys" || { echo "::error::Could not retrieve an SSH host key for $host. Refusing to deploy." >&2; exit 1; }
          matched=0
          while IFS= read -r key; do
            test -n "$key" || continue
            if grep -Fqx -- "$key" <<< "$scanned_keys"; then
              matched=1
              break
            fi
          done <<< "$expected_keys"
          test "$matched" -eq 1 || { echo "::error::The SSH host key for $host does not match the pinned DOKKU_HOST_KEY. Refusing to deploy." >&2; exit 1; }
          mkdir -p ~/.ssh
          umask 077
          : > ~/.ssh/known_hosts
          while IFS= read -r key; do
            test -n "$key" || continue
            printf '%s %s\\n' "$host" "$key" >> ~/.ssh/known_hosts
          done <<< "$expected_keys"

      - name: Deploy to Dokku
        run: |
          git remote add dokku "$DOKKU_USER@$DOKKU_HOST:$DOKKU_APP"
          # GitHub main is the source of truth; Dokku app git history is deployment state.
          GIT_SSH_COMMAND="ssh -i ~/.ssh/dokku -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$HOME/.ssh/known_hosts" git push --force dokku HEAD:master
`);
}

export function renderClaudeWorkflow(): string {
  return trimYaml(`# Managed by webapp-generator quality. Safe to regenerate.
name: Code Review

on:
  issue_comment:
    types:
      - created
  pull_request_review_comment:
    types:
      - created

permissions:
  contents: read
  issues: write
  pull-requests: write
  actions: read
  id-token: write

jobs:
  select_runner:
    name: select-review-runner
    if: contains(github.event.comment.body, '@claude') && (github.event_name != 'issue_comment' || github.event.issue.pull_request != null) && (github.event.comment.author_association == 'OWNER' || github.event.comment.author_association == 'MEMBER' || github.event.comment.author_association == 'COLLABORATOR')
    uses: ./.github/workflows/runner-selection.yml
    secrets:
      RUNNER_READ_TOKEN: \${{ secrets.RUNNER_READ_TOKEN }}

  claude:
    name: code-review
    needs: select_runner
    if: success() && contains(github.event.comment.body, '@claude')
    runs-on: \${{ fromJSON(needs.select_runner.outputs.runs_on) }}
    steps:
      - name: Checkout
        uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - name: Claude Code
        uses: anthropics/claude-code-action@v1
        with:
          claude_code_oauth_token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
`);
}

export function renderRunnerSelectionWorkflow(): string {
  return trimYaml(`# Managed by webapp-generator quality. Safe to regenerate.
name: Reusable runner selection

on:
  workflow_call:
    secrets:
      RUNNER_READ_TOKEN:
        required: false
    outputs:
      runs_on:
        description: Runner labels selected by the repository's RUNS_ON variable.
        value: \${{ jobs.select.outputs.runs_on }}

jobs:
  select:
    name: select-runner
    runs-on: ubuntu-latest
    outputs:
      runs_on: \${{ steps.select.outputs.runs_on }}
    steps:
      - name: Reject untrusted pull request code
        id: select
        env:
          GH_TOKEN: \${{ secrets.RUNNER_READ_TOKEN || github.token }}
          RUNS_ON: \${{ vars.RUNS_ON || '["ubuntu-latest"]' }}
          EVENT_NAME: \${{ github.event_name }}
          GITHUB_TOKEN: \${{ github.token }}
          GITHUB_REPOSITORY: \${{ github.repository }}
          ISSUE_NUMBER: \${{ github.event.issue.number }}
          ISSUE_IS_PR: \${{ github.event.issue.pull_request != null }}
          PR_HEAD_REPOSITORY: \${{ github.event.pull_request.head.repo.full_name }}
          PR_AUTHOR: \${{ github.event.pull_request.user.login }}
        shell: bash
        run: |
          untrusted_pr=false
          case "$EVENT_NAME" in
            push|schedule|workflow_dispatch)
              ;;
            pull_request)
              if [[ "$PR_HEAD_REPOSITORY" != "$GITHUB_REPOSITORY" || -z "$PR_AUTHOR" ]]; then
                untrusted_pr=true
              fi
              ;;
            pull_request_review_comment)
              if [[ "$PR_HEAD_REPOSITORY" != "$GITHUB_REPOSITORY" || -z "$PR_AUTHOR" || "$PR_AUTHOR" == "dependabot[bot]" ]]; then
                untrusted_pr=true
              fi
              ;;
            issue_comment)
              if [[ "$ISSUE_IS_PR" != "true" ]]; then
                untrusted_pr=true
              else
                pull_request=$(curl --fail-with-body --silent --show-error \\
                  -H "Accept: application/vnd.github+json" \\
                  -H "Authorization: Bearer $GITHUB_TOKEN" \\
                  -H "X-GitHub-Api-Version: 2022-11-28" \\
                  "https://api.github.com/repos/$GITHUB_REPOSITORY/pulls/$ISSUE_NUMBER")
                pr_head_repository=$(jq -r '.head.repo.full_name // ""' <<< "$pull_request")
                pr_author=$(jq -r '.user.login // ""' <<< "$pull_request")
                if [[ "$pr_head_repository" != "$GITHUB_REPOSITORY" || -z "$pr_author" || "$pr_author" == "dependabot[bot]" ]]; then
                  untrusted_pr=true
                fi
              fi
              ;;
            *)
              untrusted_pr=true
              ;;
          esac

          if [[ "$untrusted_pr" == "true" ]]; then
            echo "::error::Event or PR is not allowed by the selected runner policy." >&2
            exit 1
          fi

          if ! jq -e 'type == "array" and length > 0 and all(.[]; type == "string" and length > 0)' <<< "$RUNS_ON" >/dev/null; then
            echo "::error::RUNS_ON must be a non-empty JSON array of runner labels." >&2
            exit 1
          fi
          runs_on="$(jq -c . <<< "$RUNS_ON")"
          # Standard GitHub-hosted images are absent from the self-hosted inventory.
          if ! jq -e 'length == 1 and (.[0] | ascii_downcase | test("^(ubuntu-(latest|22[.]04|24[.]04|26[.]04)(-arm)?|ubuntu-slim|windows-(latest|2022|2025)|macos-(latest|14|15|26)(-intel)?)$"))' <<< "$runs_on" >/dev/null; then
            if ! inventory=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runners?per_page=100"); then
              echo "::error::Cannot verify RUNS_ON $runs_on. Check RUNNER_READ_TOKEN (repository Administration read permission)." >&2
              exit 1
            fi
            if ! jq -se --argjson labels "$runs_on" '
              ($labels | map(ascii_downcase)) as $required |
              any(.[].runners[]; .status == "online" and
                ($required - [.labels[].name | ascii_downcase] == []))
            ' <<< "$inventory" >/dev/null; then
              echo "::error::No online runner matches all RUNS_ON labels $runs_on." >&2
              exit 1
            fi
          fi
          echo "runs_on=$runs_on" >> "$GITHUB_OUTPUT"
`);
}

export function renderPullRequestTemplate(): string {
  return `## Summary

- 

## Validation

- [ ] Tests added or updated where needed
- [ ] Documentation updated where needed
- [ ] \`bun run check\` passes

## Risk

- [ ] Rollback or mitigation is understood
`;
}

export function renderClaudeMd(): string {
  return `# CLAUDE.md

Guidance for AI coding agents working in this repository.

## Project Rules

- Prefer small, reviewable changes.
- Preserve existing behavior unless a task explicitly changes it.
- Run the narrowest relevant checks before handing work back.
- Do not overwrite user changes or generated secrets.

## Quality Gates

- Use \`bun run check\` as the default full local verification command when available.
- Keep generated files deterministic and idempotent.
- Dependency audit findings are real security failures. Repair dependencies; do not delete, skip, or soften the audit to make CI pass.
- Recheck quality after repairs. An empty setup diff is a no-op, not a delivered quality improvement.
`;
}

export function renderReviewMd(): string {
  return `# Review Guide

Use this checklist for human and AI-assisted reviews.

- Verify the change matches the stated goal.
- Check tests cover changed behavior and likely regressions.
- Review security-sensitive inputs, file writes, authentication, and secrets.
- Confirm generated artifacts are deterministic.
- Prefer explicit follow-up issues over broad unrelated refactors.
`;
}

export function renderSecurityMd(): string {
  return `# Security Policy

## Reporting a Vulnerability

Please report suspected vulnerabilities privately to the repository maintainers.
Include the affected component, reproduction steps, impact, and any suggested fix.

## Supported Versions

Security fixes are applied to the default branch unless a release branch is documented.
`;
}

export function renderCodeowners(): string {
  return `# Default ownership for repository changes.
* @maintainers
`;
}

export function renderEditorConfig(): string {
  return `root = true

[*]
charset = utf-8
end_of_line = lf
indent_style = space
indent_size = 2
insert_final_newline = true
trim_trailing_whitespace = true

[*.md]
trim_trailing_whitespace = false
`;
}

function setupSteps(detected: DetectedStack): string {
  const { packageManager } = detected;
  if (packageManager === "bun") {
    const version = detected.packageManagerVersion ?? "latest";
    return `      - name: Setup Node
        uses: actions/setup-node@v7
        with:
          node-version: 26
      - name: Setup Bun
        run: |
          npm install --prefix "$RUNNER_TEMP/bun" --no-save bun@${version}
          echo "$RUNNER_TEMP/bun/node_modules/.bin" >> "$GITHUB_PATH"
`;
  }

  if (packageManager === "unknown") return "";

  if (packageManager === "pnpm") {
    if (!detected.packageManagerVersion) {
      throw new Error("Cannot render pnpm CI without a pnpm version. Pin packageManager in package.json or add pnpm-lock.yaml.");
    }
    return `      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: ${detected.packageManagerVersion}
      - name: Setup Node
        uses: actions/setup-node@v7
        with:
          node-version: 26
          cache: pnpm
`;
  }

  if (packageManager === "yarn") {
    return `      - name: Setup Node
        uses: actions/setup-node@v7
        with:
          node-version: 26
          cache: yarn
`;
  }

  return `      - name: Setup Node
        uses: actions/setup-node@v7
        with:
          node-version: 26
          cache: npm
`;
}

export function dependencyAuditCompatibilityError(detected: DetectedStack): string | null {
  if (detected.packageManager !== "bun" || !detected.packageManagerVersion) return null;
  const [major = 0, minor = 0, patch = 0] = detected.packageManagerVersion.split(".", 3).map(Number);
  if (major > 1 || major === 1 && (minor > 2 || minor === 2 && patch >= 21)) return null;
  return `Bun ${detected.packageManagerVersion} does not support the required --audit-level option; upgrade to Bun 1.2.21 or newer.`;
}

function installCommand(packageManager: PackageManager): string {
  if (packageManager === "bun" || packageManager === "unknown") return "bun install --frozen-lockfile";
  if (packageManager === "pnpm") return "pnpm install --frozen-lockfile";
  if (packageManager === "yarn") return "yarn install --immutable";
  return "npm ci";
}

function runtimeVersionCommand(packageManager: PackageManager): string {
  if (packageManager === "bun" || packageManager === "unknown") return "bun --version";
  if (packageManager === "pnpm") return "pnpm --version";
  if (packageManager === "yarn") return "yarn --version";
  return "npm --version";
}

function auditCommand(detected: DetectedStack): string {
  const { packageManager } = detected;
  if (packageManager === "bun" || packageManager === "unknown") return "bun audit --audit-level=moderate";
  if (packageManager === "pnpm") return "pnpm audit --audit-level=moderate";
  if (packageManager === "yarn") {
    return detected.packageManagerVersion?.split(".", 1)[0] === "1"
      ? "yarn audit --level moderate"
      : "yarn npm audit --severity moderate";
  }
  return "npm audit --audit-level=moderate";
}

function renderScriptStep(script: ScriptName, packageManager: PackageManager): string {
  return `      - name: Run ${script}
        run: ${scriptCommand(script, packageManager)}
`;
}

function scriptCommand(script: ScriptName, packageManager: PackageManager): string {
  if (packageManager === "bun" || packageManager === "unknown") return `bun run ${script}`;
  if (packageManager === "yarn") return `yarn ${script}`;
  return `${packageManager} run ${script}`;
}

function dependabotEntry(ecosystem: string, directory: string, interval: string): string {
  return `  - package-ecosystem: ${ecosystem}
    directory: "${directory}"
    schedule:
      interval: ${interval}
`;
}

function trimYaml(value: string): string {
  return `${value.trimEnd()}\n`;
}

/**
 * Renders a value as a single-quoted YAML scalar, safe for branch names that could
 * otherwise be misparsed as YAML plain scalars (e.g. "true", "null", values containing
 * ":" or "#"). The same escaping is valid inside a GitHub Actions expression string
 * (`'` is escaped as `''` in both grammars), so this also covers `if:` comparisons.
 */
function yamlSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Renders a value as a single-quoted POSIX shell word, safe to embed directly in a
 * `run:` script. Branch names may contain shell metacharacters (`"`, `` ` ``, `$()`,
 * `;`, `|`, `&`, ...) that git permits but bash would otherwise interpret; single
 * quotes suppress all expansion, so the only escape needed is for an embedded `'`
 * itself (close the quote, emit an escaped literal quote, reopen the quote).
 */
function shellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
