import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import { applyRepo } from "../src/apply";
import { ConcurrentModificationError, exists, writeNewFile } from "../src/fs";
import { PartialApplyError } from "../src/errors";
import { withTempRepo, writeJson } from "./helpers";

describe("applyRepo", () => {
  test("skips a concurrent file creation and continues applying later files", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.3.6", scripts: { lint: "eslint ." } });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");
      let writes = 0;

      const report = await applyRepo(repoPath, "minimal", false, undefined, {
        writeNewFile: async (...args) => {
          writes += 1;
          if (writes === 1) throw new ConcurrentModificationError("created concurrently; leaving it unchanged.");
          await writeNewFile(...args);
        },
      });

      expect(report.appliedFileChanges[0]).toEqual(expect.objectContaining({
        status: "skipped",
        details: "created concurrently; leaving it unchanged.",
      }));
      expect(report.appliedFileChanges.slice(1).every((change) => change.status === "applied")).toBe(true);
    });
  });

  test("preserves resolved later file statuses in a partial report", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.3.6", scripts: { lint: "eslint ." } });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");
      await mkdir(join(repoPath, ".github"));
      await writeFile(join(repoPath, ".github", "pull_request_template.md"), "custom template\n", "utf8");

      try {
        await applyRepo(repoPath, "minimal", false, undefined, {
          writeNewFile: async () => { throw new Error("injected local write failure"); },
        });
        throw new Error("expected apply to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(PartialApplyError);
        const report = (error as PartialApplyError).report;
        if (!("appliedFileChanges" in report)) throw error;
        expect(report.appliedFileChanges.find((change) => change.path === ".github/pull_request_template.md")).toEqual(
          expect.objectContaining({ action: "preserve", status: "skipped", details: expect.stringContaining("preserves") }),
        );
      }
    });
  });

  test.each([1, 2, 3, 4, 5])("reports completed and unattempted files when local write %s fails", async (failureAt) => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.3.6", scripts: { lint: "eslint ." } });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");
      let writes = 0;

      try {
        await applyRepo(repoPath, "minimal", false, undefined, {
          writeNewFile: async (...args) => {
            writes += 1;
            if (writes === failureAt) throw new Error("injected local write failure");
            await writeNewFile(...args);
          },
        });
        throw new Error("expected apply to fail");
      } catch (error) {
        expect(error).toBeInstanceOf(PartialApplyError);
        const report = (error as PartialApplyError).report;
        if (!("appliedFileChanges" in report)) throw error;
        expect(report.appliedFileChanges.filter((change) => change.status === "applied")).toHaveLength(failureAt - 1);
        expect(report.appliedFileChanges.filter((change) => change.status === "failed")).toHaveLength(1);
        expect(report.appliedFileChanges.filter((change) => change.status === "unattempted")).toHaveLength(5 - failureAt);
        for (const change of report.appliedFileChanges.filter((candidate) => candidate.status === "applied")) {
          expect(await exists(join(repoPath, change.path))).toBe(true);
        }
        expect(report.applyError?.retry).toContain("Inspect");
      }
    });
  });

  test("dry-run reports changes without writing files", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { lint: "eslint ." },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const report = await applyRepo(repoPath, "minimal", true);

      expect(report.appliedFileChanges.filter((change) => change.status === "planned")).toHaveLength(5);
      expect(await exists(join(repoPath, ".github", "workflows", "ci.yml"))).toBe(false);
    });
  });

  test("apply creates missing files and is idempotent", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { lint: "eslint .", build: "nuxt build" },
        dependencies: { nuxt: "^4.0.0" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const first = await applyRepo(repoPath, "standard", false);
      const second = await applyRepo(repoPath, "standard", false);
      const ci = await readFile(join(repoPath, ".github", "workflows", "ci.yml"), "utf8");

      expect(first.appliedFileChanges.some((change) => change.status === "applied")).toBe(true);
      expect(second.appliedFileChanges.every((change) => change.status === "unchanged")).toBe(true);
      expect(ci).toContain("run: bun install --frozen-lockfile");
      expect(ci).toContain("run: bun run lint");
      expect(ci).toContain("run: bun run build");
      expect(ci).not.toContain("run: bun run test");
      expect(await exists(join(repoPath, ".github", "workflows", "deploy.yml"))).toBe(false);
    });
  });

  test("replaces a legacy managed dependency-review workflow", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "dependency-review.yml"), [
        "# Managed by webapp-generator quality. Safe to regenerate.",
        "name: Dependency Review",
        "jobs:",
        "  dependency-review:",
        "    steps:",
        "      - uses: actions/dependency-review-action@v5",
        "",
      ].join("\n"), "utf8");
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.3.6" });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const report = await applyRepo(repoPath, "standard", false);
      const workflow = await readFile(join(repoPath, ".github", "workflows", "dependency-review.yml"), "utf8");

      expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/dependency-review.yml",
        action: "update",
        status: "applied",
      }));
      expect(workflow).toContain("run: bun audit --audit-level=moderate");
      expect(workflow).not.toContain("actions/dependency-review-action");
    });
  });

  test("apply creates opt-in image Dokku CD workflow and manual deploy actions when a Dockerfile is present", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "npm@11.0.0",
        scripts: { test: "vitest run" },
      });
      await writeFile(join(repoPath, "Dockerfile"), "FROM scratch", "utf8");

      const report = await applyRepo(repoPath, "standard", false, "dokku");
      const deploy = await readFile(join(repoPath, ".github", "workflows", "deploy.yml"), "utf8");

      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "deploy_workflow_dokku",
          status: "missing",
        }),
      );
      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "deploy_config_dokku",
          status: "manual",
        }),
      );
      expect(report.manualActionsNeeded.map((action) => action.id)).toEqual(
        expect.arrayContaining(["dokku_host", "dokku_app", "dokku_host_key", "dokku_ssh_private_key", "dokku_user"]),
      );
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/deploy.yml",
          status: "applied",
        }),
      );
      expect(deploy).toContain("name: Deploy");
      expect(deploy).toContain("name: Deploy to Dokku");
      expect(deploy).toContain("  push:");
      expect(deploy).not.toContain("workflow_run:");
      expect(deploy).toContain("fetch-depth: 0");
      expect(deploy).toContain("DOKKU_HOST");
      expect(deploy).toContain("DOKKU_APP");
      expect(deploy).toContain("DOKKU_HOST_KEY");
      expect(deploy).toContain("DOKKU_SSH_PRIVATE_KEY");
      expect(deploy).toContain("git:from-image");
    });
  });

  test("updates managed Dokku CD workflow when full history checkout drifts", async () => {
    await withTempRepo(async (repoPath) => {
      await writeFile(join(repoPath, "Dockerfile"), "FROM scratch", "utf8");
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "deploy.yml"), [
        "# Managed by webapp-generator quality. Safe to regenerate.",
        "name: Deploy",
        "on:",
        "  workflow_run:",
        "    workflows:",
        "      - CI",
        "    types:",
        "      - completed",
        "    branches:",
        "      - main",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  deploy:",
        "    name: Deploy to Dokku",
        "    runs-on: ubuntu-latest",
        "    env:",
        "      DOKKU_HOST: ${{ vars.DOKKU_HOST || secrets.DOKKU_HOST }}",
        "      DOKKU_APP: ${{ vars.DOKKU_APP || secrets.DOKKU_APP }}",
        "      DOKKU_USER: ${{ vars.DOKKU_USER || secrets.DOKKU_USER || 'dokku' }}",
        "    steps:",
        "      - name: Checkout",
        "        uses: actions/checkout@v7",
        "        with:",
        "          ref: ${{ github.event.workflow_run.head_sha || github.sha }}",
        "      - name: Configure SSH",
        "        run: printf '%s\\n' \"${{ secrets.DOKKU_SSH_PRIVATE_KEY }}\"",
        "      - name: Deploy to Dokku",
        "        run: git push --force dokku HEAD:master",
        "",
      ].join("\n"), "utf8");
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { test: "bun test" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const report = await applyRepo(repoPath, "standard", false, "dokku");
      const deploy = await readFile(join(repoPath, ".github", "workflows", "deploy.yml"), "utf8");

      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "deploy_workflow_dokku",
          status: "warning",
          details: expect.stringContaining("git:from-image"),
        }),
      );
      expect(report.checks.find(check => check.id === "deploy_workflow_dokku")?.details)
        .toContain("digest verification");
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/deploy.yml",
          action: "update",
          status: "applied",
        }),
      );
      expect(deploy).toContain("fetch-depth: 0");
      expect(deploy).toContain("fromJSON(vars.RUNS_ON ||");
    });
  });

  test("reverts a managed image workflow to git push when the image strategy is no longer selected", async () => {
    const previous = process.env.DOKKU_DOCKERFILE;
    process.env.DOKKU_DOCKERFILE = "docker/Dockerfile";
    try {
      await withTempRepo(async (repoPath) => {
        await writeJson(join(repoPath, "package.json"), {
          packageManager: "bun@1.3.6",
          scripts: { test: "bun test" },
        });
        await writeFile(join(repoPath, "bun.lock"), "", "utf8");

        await applyRepo(repoPath, "standard", false, "dokku");
        delete process.env.DOKKU_DOCKERFILE;
        const report = await applyRepo(repoPath, "standard", false, "dokku");
        const deploy = await readFile(join(repoPath, ".github", "workflows", "deploy.yml"), "utf8");

        expect(report.checks).toContainEqual(expect.objectContaining({
          id: "deploy_workflow_dokku",
          status: "warning",
          details: expect.stringContaining("source-push deployment"),
        }));
        expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
          path: ".github/workflows/deploy.yml",
          action: "update",
          status: "applied",
        }));
        expect(deploy).toContain("git push --force dokku HEAD:master");
        expect(deploy).not.toContain("git:from-image");
      });
    } finally {
      if (previous === undefined) delete process.env.DOKKU_DOCKERFILE;
      else process.env.DOKKU_DOCKERFILE = previous;
    }
  });

  test("updates a managed Dokku workflow that trusts an unauthenticated ssh-keyscan result", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "deploy.yml"), [
        "# Managed by webapp-generator quality. Safe to regenerate.",
        "name: Deploy",
        "on:",
        "  push:",
        "    branches:",
        "      - main",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  deploy:",
        "    name: Deploy to Dokku",
        "    runs-on: ubuntu-latest",
        "    env:",
        "      DOKKU_HOST: ${{ vars.DOKKU_HOST || secrets.DOKKU_HOST }}",
        "      DOKKU_APP: ${{ vars.DOKKU_APP || secrets.DOKKU_APP }}",
        "      DOKKU_USER: ${{ vars.DOKKU_USER || secrets.DOKKU_USER || 'dokku' }}",
        "    steps:",
        "      - name: Checkout",
        "        uses: actions/checkout@v7",
        "        with:",
        "          fetch-depth: 0",
        "      - name: Verify candidate commit is still the current default-branch head",
        "        if: github.event_name == 'push'",
        "        run: |",
        "          branch='main'",
        "          candidate_sha=\"${{ github.sha }}\"",
        "          current_sha=\"$(git ls-remote origin \"refs/heads/$branch\" | cut -f1)\"",
        "          if [ \"$candidate_sha\" != \"$current_sha\" ]; then",
        "            exit 1",
        "          fi",
        "      - name: Configure SSH",
        "        run: |",
        "          printf '%s\\n' \"${{ secrets.DOKKU_SSH_PRIVATE_KEY }}\" > ~/.ssh/dokku",
        "          ssh-keyscan -H \"$DOKKU_HOST\" >> ~/.ssh/known_hosts",
        "      - name: Deploy to Dokku",
        "        run: git push --force dokku HEAD:master",
        "",
      ].join("\n"), "utf8");
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { test: "bun test" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const report = await applyRepo(repoPath, "standard", false, "dokku");
      const deploy = await readFile(join(repoPath, ".github", "workflows", "deploy.yml"), "utf8");

      expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/deploy.yml",
        action: "update",
        status: "applied",
      }));
      expect(deploy).toContain("DOKKU_HOST_KEY");
      expect(deploy).toContain("Verify Dokku host key");
      expect(deploy).not.toContain("ssh-keyscan -H \"$DOKKU_HOST\" >> ~/.ssh/known_hosts");
    });
  });

  test("updates an existing managed Dokku workflow to use RUNS_ON", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { test: "bun test" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      await applyRepo(repoPath, "standard", false, "dokku");
      const deployPath = join(repoPath, ".github", "workflows", "deploy.yml");
      const previous = await readFile(deployPath, "utf8");
      await writeFile(deployPath, previous.replace(
        "runs-on: ${{ fromJSON(vars.RUNS_ON || '[\"ubuntu-latest\"]') }}",
        "runs-on: [self-hosted, Linux, X64]",
      ), "utf8");

      const report = await applyRepo(repoPath, "standard", false, "dokku");
      const deploy = await readFile(deployPath, "utf8");

      expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/deploy.yml",
        action: "update",
        status: "applied",
      }));
      expect(deploy).toContain("fromJSON(vars.RUNS_ON ||");
    });
  });

  test("removes an extra trigger from a managed Dokku workflow", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { test: "bun test" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      await applyRepo(repoPath, "standard", false, "dokku");
      const deployPath = join(repoPath, ".github", "workflows", "deploy.yml");
      const previous = await readFile(deployPath, "utf8");
      await writeFile(deployPath, previous.replace("on:\n  push:", "on:\n  pull_request:\n  push:"), "utf8");

      const report = await applyRepo(repoPath, "standard", false, "dokku");
      const deploy = await readFile(deployPath, "utf8");

      expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/deploy.yml",
        action: "update",
        status: "applied",
      }));
      expect(deploy).not.toContain("pull_request:");
      expect(deploy).toContain("  push:");
      expect(deploy).toContain("workflow_dispatch:");
    });
  });

  test("updates a previously generated Dokku workflow to deploy independently of CI", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "deploy.yml"), [
        "# Managed by webapp-generator quality. Safe to regenerate.",
        "name: Deploy",
        "on:",
        "  workflow_run:",
        "    workflows:",
        "      - Code Quality",
        "jobs:",
        "  deploy:",
        "    if: ${{ github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success' }}",
        "    env:",
        "      DOKKU_HOST: ${{ vars.DOKKU_HOST || secrets.DOKKU_HOST }}",
        "      DOKKU_APP: ${{ vars.DOKKU_APP || secrets.DOKKU_APP }}",
        "      DOKKU_USER: ${{ vars.DOKKU_USER || secrets.DOKKU_USER || 'dokku' }}",
        "    steps:",
        "      - uses: actions/checkout@v7",
        "        with:",
        "          fetch-depth: 0",
        "      - run: printf '%s\\n' \"${{ secrets.DOKKU_SSH_PRIVATE_KEY }}\"",
        "      - run: git push --force dokku HEAD:master",
        "",
      ].join("\n"), "utf8");
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { test: "bun test" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const report = await applyRepo(repoPath, "standard", false, "dokku");
      const deploy = await readFile(join(repoPath, ".github", "workflows", "deploy.yml"), "utf8");

      expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/deploy.yml",
        action: "update",
        status: "applied",
      }));
      expect(deploy).toContain("  push:");
      expect(deploy).not.toContain("workflow_run:");
      expect(deploy).not.toContain("conclusion == 'success'");
      expect(deploy).toContain("if: github.event_name == 'push'");
      expect(deploy).toContain("git ls-remote origin \"refs/heads/$branch\"");
    });
  });

  for (const branch of [`double"quote`, "single'quote"]) {
    test(`keeps a generated Dokku workflow idempotent for the ${branch} branch`, async () => {
      await withTempRepo(async (repoPath) => {
        execFileSync("git", ["init", "-q", "-b", branch], { cwd: repoPath });
        await writeJson(join(repoPath, "package.json"), {
          packageManager: "bun@1.3.6",
          scripts: { test: "bun test" },
        });
        await writeFile(join(repoPath, "bun.lock"), "", "utf8");

        await applyRepo(repoPath, "standard", false, "dokku");
        const second = await applyRepo(repoPath, "standard", false, "dokku");

        expect(second.appliedFileChanges.every((change) => change.status === "unchanged")).toBe(true);
      });
    });
  }

  test("regenerates a managed Dokku workflow after the default branch is renamed", async () => {
    await withTempRepo(async (repoPath) => {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoPath });
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { test: "bun test" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      await applyRepo(repoPath, "standard", false, "dokku");
      execFileSync("git", ["branch", "-m", "trunk"], { cwd: repoPath });

      const report = await applyRepo(repoPath, "standard", false, "dokku");
      const deploy = await readFile(join(repoPath, ".github", "workflows", "deploy.yml"), "utf8");

      expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/deploy.yml",
        action: "update",
        status: "applied",
      }));
      expect(deploy).toContain("      - 'trunk'");
      expect(deploy).toContain("branch='trunk'");
      expect(deploy).not.toContain("'main'");
    });
  });

  test("preserves existing files", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "ci.yml"), "name: Custom\n", "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      await applyRepo(repoPath, "minimal", false);

      expect(await readFile(join(repoPath, ".github", "workflows", "ci.yml"), "utf8")).toBe("name: Custom\n");
    });
  });

  test("updates managed Code Review workflow when required permissions drift", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), [
        "# Managed by webapp-generator quality. Safe to regenerate.",
        "name: Code Review",
        "on:",
        "  issue_comment:",
        "    types: [created]",
        "permissions:",
        "  contents: read",
        "  issues: write",
        "  pull-requests: write",
        "jobs:",
        "  claude:",
        "    name: custom-review-name",
        "    steps:",
        "      - run: echo custom setup",
        "      - uses: anthropics/claude-code-action@v1",
        "",
      ].join("\n"), "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await applyRepo(repoPath, "standard", false);
      const workflow = await readFile(join(repoPath, ".github", "workflows", "claude.yml"), "utf8");

      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "claude_workflow",
          status: "warning",
        }),
      );
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/claude.yml",
          action: "update",
          status: "applied",
        }),
      );
      expect(workflow).toContain("actions: read");
      expect(workflow).toContain("uses: anthropics/claude-code-action@v1");
      expect(workflow).toContain("name: custom-review-name");
      expect(workflow).toContain("run: echo custom setup");
    });
  });

  test("updates old managed Code Review workflow names", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), [
        "# Managed by webapp-generator quality. Safe to regenerate.",
        "name: Claude",
        "permissions:",
        "  contents: read",
        "  issues: write",
        "  pull-requests: write",
        "  actions: read",
        "  id-token: write",
        "jobs:",
        "  claude:",
        "    name: claude",
        "    steps:",
        "      - uses: anthropics/claude-code-action@v1",
        "",
      ].join("\n"), "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await applyRepo(repoPath, "standard", false);
      const workflow = await readFile(join(repoPath, ".github", "workflows", "claude.yml"), "utf8");

      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "claude_workflow",
          status: "warning",
        }),
      );
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/claude.yml",
          action: "update",
          status: "applied",
        }),
      );
      expect(workflow).toContain("name: Code Review");
      expect(workflow).toContain("    name: code-review");
      expect(workflow).not.toContain("name: Claude");
      expect(workflow).not.toContain("    name: claude");
    });
  });

  test("does not overwrite Code Review workflow when missing permissions cannot be patched", async () => {
    await withTempRepo(async (repoPath) => {
      const originalWorkflow = [
        "name: Code Review",
        "on:",
        "  issue_comment:",
        "    types: [created]",
        "jobs:",
        "  claude:",
        "    permissions:",
        "      actions: none",
        "    steps:",
        "      - uses: anthropics/claude-code-action@v1",
        "",
      ].join("\n");
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), originalWorkflow, "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await applyRepo(repoPath, "standard", false);
      const workflow = await readFile(join(repoPath, ".github", "workflows", "claude.yml"), "utf8");

      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "claude_workflow",
          status: "warning",
        }),
      );
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/claude.yml",
          action: "manual",
          status: "skipped",
        }),
      );
      expect(workflow).toBe(originalWorkflow);
    });
  });

  test("does not auto-update unmanaged Code Review workflow permissions", async () => {
    await withTempRepo(async (repoPath) => {
      const originalWorkflow = [
        "name: Code Review",
        "permissions:",
        "  contents: read",
        "  issues: write",
        "  pull-requests: write",
        "jobs:",
        "  claude:",
        "    steps:",
        "      - uses: anthropics/claude-code-action@v1",
        "",
      ].join("\n");
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), originalWorkflow, "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await applyRepo(repoPath, "standard", false);
      const workflow = await readFile(join(repoPath, ".github", "workflows", "claude.yml"), "utf8");

      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "claude_workflow",
          status: "warning",
        }),
      );
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/claude.yml",
          action: "manual",
          status: "skipped",
        }),
      );
      expect(workflow).toBe(originalWorkflow);
    });
  });

  test("updates managed Code Review workflow names when permissions still need manual repair", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), [
        "# Managed by webapp-generator quality. Safe to regenerate.",
        "name: Claude",
        "on:",
        "  issue_comment:",
        "    types: [created]",
        "jobs:",
        "  claude:",
        "    name: claude",
        "    permissions:",
        "      contents: read",
        "    steps:",
        "      - uses: anthropics/claude-code-action@v1",
        "",
      ].join("\n"), "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await applyRepo(repoPath, "standard", false);
      const workflow = await readFile(join(repoPath, ".github", "workflows", "claude.yml"), "utf8");

      expect(report.checks).toContainEqual(
        expect.objectContaining({
          id: "claude_workflow",
          status: "warning",
        }),
      );
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/claude.yml",
          action: "update",
          status: "applied",
        }),
      );
      expect(workflow).toContain("name: Code Review");
      expect(workflow).toContain("    name: code-review");
      expect(workflow).not.toContain("name: Claude");
      expect(workflow).not.toContain("    name: claude");
      expect(workflow).not.toContain("actions: read");
    });
  });

  test("refuses to write through a symlinked .github directory", async () => {
    await withTempRepo(async (repoPath) => {
      const externalPath = await mkdtemp(join(tmpdir(), "quality-external-"));
      try {
        await symlink(externalPath, join(repoPath, ".github"), "dir");
        await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

        const report = await applyRepo(repoPath, "minimal", false);

        const ciChange = report.appliedFileChanges.find((change) => change.path === ".github/workflows/ci.yml");
        expect(ciChange?.status).toBe("skipped");
        expect(ciChange?.details).toMatch(/symlink/i);
        expect(await readdir(externalPath)).toEqual([]);
        expect(await readlink(join(repoPath, ".github"))).toBe(externalPath);
      } finally {
        await rm(externalPath, { recursive: true, force: true });
      }
    });
  });

  test("leaves a dangling output symlink unchanged instead of writing through it", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      const target = join(repoPath, "..", "quality-dangling-target-does-not-exist");
      const linkPath = join(repoPath, ".github", "workflows", "ci.yml");
      await symlink(target, linkPath);
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await applyRepo(repoPath, "minimal", false);

      const ciChange = report.appliedFileChanges.find((change) => change.path === ".github/workflows/ci.yml");
      expect(ciChange?.status).toBe("skipped");
      expect(ciChange?.details).toMatch(/symlink/i);
      expect(await readlink(linkPath)).toBe(target);
    });
  });
});
