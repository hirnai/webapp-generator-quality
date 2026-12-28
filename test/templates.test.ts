import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderCiWorkflow, renderClaudeWorkflow, renderDependabot, renderDependencyReviewWorkflow, renderDokkuDeployWorkflow, renderRunnerSelectionWorkflow } from "../src/templates";
import type { DetectedStack } from "../src/types";

const baseDetected: DetectedStack = {
  packageManager: "bun",
  packageManagerSource: "bun.lock",
  defaultBranch: "main",
  scripts: ["lint", "typecheck", "test", "build"],
  hasPackageJson: true,
  hasDockerfile: true,
  hasGitHubActionsWorkflows: true,
  deploymentWorkflows: ["deploy.yml"],
  frameworks: ["nuxt"],
};

describe("templates", () => {
  test("renders Bun CI with frozen install and only detected scripts", () => {
    const ci = renderCiWorkflow(baseDetected);

    expect(ci).toContain("uses: actions/checkout@v7");
    expect(ci).toContain("uses: ./.github/workflows/runner-selection.yml");
    expect(ci).toContain("name: select-ci-runner");
    expect(ci).toContain("runs-on: ${{ fromJSON(needs.select_runner.outputs.runs_on) }}");
    expect(ci).toContain('npm install --prefix "$RUNNER_TEMP/bun" --no-save bun@latest');
    expect(ci).toContain("run: bun install --frozen-lockfile");
    expect(ci).toContain("run: bun run lint");
    expect(ci).toContain("run: bun run typecheck");
    expect(ci).toContain("run: bun run test");
    expect(ci).toContain("run: bun run build");
    expect(ci).not.toContain("test:e2e");
  });

  test("renders npm CI commands for npm repos", () => {
    const ci = renderCiWorkflow({
      ...baseDetected,
      packageManager: "npm",
      packageManagerSource: "package-lock.json",
      scripts: ["test"],
    });

    expect(ci).toContain("run: npm ci");
    expect(ci).toContain("run: npm run test");
  });

  test.each([
    ["npm", undefined],
    ["pnpm", "10.0.0"],
    ["yarn", undefined],
  ] as const)("renders Node 26 setup for %s repos", (packageManager, packageManagerVersion) => {
    const ci = renderCiWorkflow({
      ...baseDetected,
      packageManager,
      packageManagerSource: `${packageManager}-lock.yaml`,
      packageManagerVersion,
    });

    expect(ci).toContain("node-version: 26");
    expect(ci).not.toMatch(/node-version: (?:22|24)/);
  });

  test.each([
    ["package.json#packageManager", "10.0.0"],
    ["pnpm-lock.yaml", "10"],
  ])("renders an explicit pnpm version detected from %s", (source, version) => {
    const ci = renderCiWorkflow({
      ...baseDetected,
      packageManager: "pnpm",
      packageManagerSource: source,
      packageManagerVersion: version,
    });

    expect(ci).toContain("uses: pnpm/action-setup@v4");
    expect(ci).toContain(`          version: ${version}`);
    expect(ci).toContain("run: pnpm install --frozen-lockfile");
  });

  test("rejects pnpm workflows with unsupported version metadata", () => {
    expect(() => renderCiWorkflow({
      ...baseDetected,
      packageManager: "pnpm",
      packageManagerSource: "package.json#packageManager",
      packageManagerVersionError: "packageManager must use an exact version.",
    })).toThrow("Cannot render pnpm CI");
  });

  test("renders dependabot ecosystems for npm, actions, and docker", () => {
    const dependabot = renderDependabot(baseDetected);

    expect(dependabot).toContain("package-ecosystem: npm");
    expect(dependabot).toContain("package-ecosystem: github-actions");
    expect(dependabot).toContain("package-ecosystem: docker");
  });

  test("renders a Bun dependency audit that works for private repos", () => {
    const workflow = renderDependencyReviewWorkflow(baseDetected);

    expect(workflow).toContain("name: dependency-review");
    expect(workflow).toContain("uses: ./.github/workflows/runner-selection.yml");
    expect(workflow).toContain("runs-on: ${{ fromJSON(needs.select_runner.outputs.runs_on) }}");
    expect(workflow).toContain("push:");
    expect(workflow).toContain("      - 'main'");
    expect(workflow).toContain("schedule:");
    expect(workflow).toContain("uses: actions/checkout@v7");
    expect(workflow).toContain('npm install --prefix "$RUNNER_TEMP/bun" --no-save bun@latest');
    expect(workflow).toContain("run: bun audit --audit-level=moderate");
    expect(workflow).not.toContain("dependency-review-action");
  });

  test("pins a supported Bun version for dependency auditing", () => {
    const workflow = renderDependencyReviewWorkflow({ ...baseDetected, packageManagerVersion: "1.4.5" });
    expect(workflow).toContain('npm install --prefix "$RUNNER_TEMP/bun" --no-save bun@1.4.5');
  });

  test("rejects Bun versions without audit severity filtering", () => {
    expect(() => renderDependencyReviewWorkflow({
      ...baseDetected,
      packageManagerVersion: "1.2.20",
    })).toThrow("upgrade to Bun 1.2.21 or newer");
  });

  test("renders the detected non-main default branch for dependency audit pushes", () => {
    const workflow = renderDependencyReviewWorkflow({ ...baseDetected, defaultBranch: "trunk" });
    expect(workflow).toContain("      - 'trunk'");
  });

  test("rejects dependency audit generation without a package manager", () => {
    expect(() => renderDependencyReviewWorkflow({
      ...baseDetected,
      packageManager: "unknown",
      packageManagerSource: "none",
      hasPackageJson: false,
    })).toThrow("no supported package manager or package manifest");
  });

  test("rejects dependency audit workflows with unsupported package-manager version metadata", () => {
    expect(() => renderDependencyReviewWorkflow({
      ...baseDetected,
      packageManager: "pnpm",
      packageManagerVersionError: "packageManager must use an exact version.",
    })).toThrow("Cannot render dependency audit: packageManager must use an exact version.");
  });

  test.each([
    ["npm", "npm audit --audit-level=moderate"],
    ["pnpm", "pnpm audit --audit-level=moderate"],
    ["yarn", "yarn npm audit --severity moderate"],
  ] as const)("renders a moderate-or-higher %s dependency audit", (packageManager, command) => {
    const workflow = renderDependencyReviewWorkflow({
      ...baseDetected,
      packageManager,
      packageManagerSource: packageManager === "npm" ? "package-lock.json" : `${packageManager}-lock.yaml`,
      packageManagerVersion: packageManager === "pnpm" ? "10.0.0" : undefined,
    });
    expect(workflow).toContain(`run: ${command}`);
  });

  test("renders the Yarn Classic audit command for Yarn 1", () => {
    const workflow = renderDependencyReviewWorkflow({
      ...baseDetected,
      packageManager: "yarn",
      packageManagerSource: "package.json#packageManager",
      packageManagerVersion: "1.22.22",
    });

    expect(workflow).toContain("run: yarn audit --level moderate");
    expect(workflow).not.toContain("yarn npm audit");
  });

  test("renders the Yarn Classic audit command for a v1 lockfile", () => {
    const workflow = renderDependencyReviewWorkflow({
      ...baseDetected,
      packageManager: "yarn",
      packageManagerSource: "yarn.lock",
      packageManagerVersion: "1",
    });

    expect(workflow).toContain("run: yarn audit --level moderate");
  });

  test("renders Code Review workflow", () => {
    const workflow = renderClaudeWorkflow();

    expect(workflow).toContain("name: Code Review");
    expect(workflow).toContain("name: code-review");
    expect(workflow).toContain("issue_comment:");
    expect(workflow).toContain("contains(github.event.comment.body, '@claude')");
    expect(workflow).toContain("uses: actions/checkout@v7");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain("uses: anthropics/claude-code-action@v1");
    expect(workflow).toContain("secrets.CLAUDE_CODE_OAUTH_TOKEN");
    expect(workflow).toContain("actions: read");
    expect(workflow).toContain("uses: ./.github/workflows/runner-selection.yml");
    expect(workflow).toContain("runs-on: ${{ fromJSON(needs.select_runner.outputs.runs_on) }}");
    expect(workflow).toContain("if: success() && contains(github.event.comment.body, '@claude')");
    expect(workflow).toContain("github.event.comment.author_association == 'COLLABORATOR'");
  });

  test("runs selector on GitHub-hosted and uses owner-selected runner labels", async () => {
    const workflow = renderRunnerSelectionWorkflow();

    expect(workflow).toContain("on:\n  workflow_call:");
    expect(workflow).toContain("runs-on: ubuntu-latest");
    expect(workflow).toContain("Event or PR is not allowed by the selected runner policy.");
    expect(workflow.match(/^\s*PR_AUTHOR:/gm)).toHaveLength(1);
    expect(workflow).toContain("            *)");
    expect(workflow).toContain("untrusted_pr=true");
    expect(workflow).toContain("RUNS_ON: ${{ vars.RUNS_ON || '[\"ubuntu-latest\"]' }}");
    expect(workflow).toContain('runs_on="$(jq -c . <<< "$RUNS_ON")"');
    expect(workflow).toContain("RUNS_ON must be a non-empty JSON array");
    expect(await Bun.file(".github/workflows/runner-selection.yml").text()).toBe(`${workflow.trimEnd()}\n`);
  });

  test("runner selector allows same-repository Dependabot CI and fails closed on forks or other events", () => {
    const workflow = renderRunnerSelectionWorkflow();
    const parsed = Bun.YAML.parse(workflow) as {
      jobs: { select: { steps: Array<{ run: string }> } };
    };
    const script = parsed.jobs.select.steps[0]!.run;
    const runSelector = (eventName: string, extraEnv: Record<string, string> = {}) =>
      Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", 'gh() { echo "$INVENTORY"; return "$API_STATUS"; }\n' + script], {
        env: {
          ...process.env,
          EVENT_NAME: eventName,
          API_STATUS: "0",
          INVENTORY: JSON.stringify({ runners: [
            { status: "offline", labels: [{ name: "gpu" }] },
            { status: "online", busy: true, labels: ["self-hosted", "linux", "x64"].map(name => ({ name })) },
            { status: "online", labels: [{ name: "arm64" }] },
          ] }),
          RUNS_ON: '["ubuntu-latest"]',
          GITHUB_REPOSITORY: "hirnai/example",
          GITHUB_OUTPUT: "/dev/null",
          PR_HEAD_REPOSITORY: "hirnai/example",
          PR_AUTHOR: "benmarten",
          ...extraEnv,
        },
      });

    expect(runSelector("push", { API_STATUS: "1" }).exitCode).toBe(0);
    for (const labels of [["gpu"], ["linux", "arm64"], ["missing"]]) {
      const result = runSelector("push", { RUNS_ON: JSON.stringify(labels) });
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("No online runner matches all RUNS_ON labels " + JSON.stringify(labels));
    }
    const denied = runSelector("push", { RUNS_ON: '["gpu"]', API_STATUS: "1" });
    expect(denied.exitCode).toBe(1);
    expect(denied.stderr.toString()).toContain("RUNNER_READ_TOKEN");
    expect(runSelector("push", { RUNS_ON: '["self-hosted","Linux","X64"]' }).exitCode).toBe(0);
    expect(runSelector("push", { RUNS_ON: "self-hosted" }).exitCode).toBe(1);
    const outputPath = join(tmpdir(), `quality-runner-output-${randomUUID()}`);
    try {
      const prettyPrinted = runSelector("push", {
        RUNS_ON: '[\n  "ubuntu-latest"\n]',
        GITHUB_OUTPUT: outputPath,
      });
      expect(prettyPrinted.exitCode).toBe(0);
      expect(readFileSync(outputPath, "utf8")).toBe('runs_on=["ubuntu-latest"]\n');
    } finally {
      rmSync(outputPath, { force: true });
    }
    expect(runSelector("pull_request").exitCode).toBe(0);
    expect(runSelector("pull_request", { PR_HEAD_REPOSITORY: "attacker/fork" }).exitCode).toBe(1);
    expect(runSelector("pull_request", { PR_AUTHOR: "dependabot[bot]" }).exitCode).toBe(0);
    expect(runSelector("pull_request_review_comment", { PR_AUTHOR: "dependabot[bot]" }).exitCode).toBe(1);
    expect(runSelector("issue_comment", { ISSUE_IS_PR: "false" }).exitCode).toBe(1);
    expect(runSelector("pull_request_target").exitCode).toBe(1);
    expect(runSelector("workflow_run").exitCode).toBe(1);
    expect(runSelector("pull_request_review").exitCode).toBe(1);
  });

  test("renders the git-push Dokku CD workflow when no Dockerfile or override is available", () => {
    const workflow = renderDokkuDeployWorkflow({ ...baseDetected, hasDockerfile: false, defaultBranch: "master" });

    expect(workflow).toContain("name: Deploy");
    expect(workflow).toContain("name: Deploy to Dokku");
    expect(workflow).toContain("runs-on: ${{ fromJSON(vars.RUNS_ON || '[\"ubuntu-latest\"]') }}");
    expect(workflow).toContain("  push:");
    expect(workflow).not.toContain("pull_request:");
    expect(workflow).not.toContain("pull_request_target:");
    expect(workflow).not.toContain("workflow_run:");
    expect(workflow).not.toContain("Code Quality");
    expect(workflow).toContain("      - 'master'");
    expect(workflow).not.toContain("conclusion == 'success'");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain("DOKKU_HOST: ${{ vars.DOKKU_HOST || secrets.DOKKU_HOST }}");
    expect(workflow).toContain("DOKKU_APP: ${{ vars.DOKKU_APP || secrets.DOKKU_APP }}");
    expect(workflow).toContain("DOKKU_HOST_KEY: ${{ vars.DOKKU_HOST_KEY || secrets.DOKKU_HOST_KEY }}");
    expect(workflow).toContain("DOKKU_USER: ${{ vars.DOKKU_USER || secrets.DOKKU_USER || 'dokku' }}");
    expect(workflow).toContain("secrets.DOKKU_SSH_PRIVATE_KEY");
    expect(workflow).toContain("printf '%s\\n' \"$DOKKU_SSH_PRIVATE_KEY\" > ~/.ssh/dokku");
    expect(workflow).not.toContain("printf '%s\\n' \"${{ secrets.DOKKU_SSH_PRIVATE_KEY }}\"");
    expect(workflow).not.toContain("ssh-keyscan -H \"$DOKKU_HOST\" >> ~/.ssh/known_hosts");
    expect(workflow).toContain("Verify Dokku host key");
    expect(workflow).toContain("does not match the pinned DOKKU_HOST_KEY");
    expect(workflow).toContain("StrictHostKeyChecking=yes");
    expect(workflow).toContain("git push --force dokku HEAD:master");
    expect(workflow).not.toContain("git:from-image");
    expect(workflow).not.toContain("packages: write");
  });

  test("renders the image Dokku CD workflow when a Dockerfile is present", () => {
    const workflow = renderDokkuDeployWorkflow({ ...baseDetected, hasDockerfile: true, defaultBranch: "master" });

    expect(workflow).toContain("packages: write");
    expect(workflow).toContain("docker/build-push-action");
    expect(workflow).toContain("git:from-image");
    expect(workflow).toContain("git:report");
    expect(workflow).not.toMatch(/git remote add|git push|ps:rebuild/);
  });

  test("renders the image Dokku CD workflow when DOKKU_DOCKERFILE is configured", () => {
    const workflow = renderDokkuDeployWorkflow({
      ...baseDetected,
      hasDockerfile: false,
      dokkuDockerfile: "docker/Dockerfile",
      defaultBranch: "master",
    });

    expect(workflow).toContain("packages: write");
    expect(workflow).toContain("file: ${{ vars.DOKKU_DOCKERFILE || 'Dockerfile' }}");
    expect(workflow).toContain("git:from-image");
    expect(workflow).not.toContain("git push --force dokku");
  });

  test("deploys automatically from pushes to the default branch", () => {
    const workflow = renderDokkuDeployWorkflow({ ...baseDetected, defaultBranch: "master" });

    expect(workflow).toContain("  push:");
    expect(workflow).not.toContain("github.event.workflow_run");
  });

  test("verifies the candidate commit is still the current default-branch head before deploying", () => {
    const workflow = renderDokkuDeployWorkflow({ ...baseDetected, defaultBranch: "master" });

    expect(workflow).toContain("Verify candidate commit is still the current default-branch head");
    expect(workflow).toContain("if: github.event_name == 'push'");
    expect(workflow).toContain("branch='master'");
    expect(workflow).toContain('git ls-remote origin "refs/heads/$branch"');
    expect(workflow).toContain('candidate_sha="${{ github.sha }}"');
    expect(workflow).toContain('if [ "$candidate_sha" != "$current_sha" ]; then');
    expect(workflow).toContain("exit 1");
  });

  test("shell-escapes a default branch name containing shell metacharacters in the freshness check", () => {
    const workflow = renderDokkuDeployWorkflow({ ...baseDetected, defaultBranch: 'a$(id)"`;|&b' });

    expect(workflow).toContain("branch='a$(id)\"`;|&b'");
    expect(workflow).not.toContain('git ls-remote origin "refs/heads/a$(id)');
  });

  test("shell-escapes a default branch name containing a single quote in the freshness check", () => {
    const workflow = renderDokkuDeployWorkflow({ ...baseDetected, defaultBranch: "a'b" });

    expect(workflow).toContain("branch='a'\\''b'");
  });

  test("defines manual dispatch with its own ref input, separate from automatic deployment", () => {
    const workflow = renderDokkuDeployWorkflow(baseDetected);

    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("inputs:");
    expect(workflow).toContain("ref:");
    expect(workflow).toContain("ref: ${{ github.event.inputs.ref || github.sha }}");
    expect(workflow).not.toContain("conclusion == 'success'");
  });

  test("quotes default branch names that would otherwise be unsafe plain YAML scalars", () => {
    const ci = renderCiWorkflow({ ...baseDetected, defaultBranch: "yes" });
    const deploy = renderDokkuDeployWorkflow({ ...baseDetected, defaultBranch: "yes" });

    expect(ci).toContain("      - 'yes'");
    expect(deploy).toContain("      - 'yes'");
  });
});
