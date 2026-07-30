import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { applyRepo } from "../src/apply";
import { exists } from "../src/fs";
import { withTempRepo, writeJson } from "./helpers";

describe("applyRepo", () => {
  test("dry-run reports changes without writing files", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { lint: "eslint ." },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const report = await applyRepo(repoPath, "minimal", true);

      expect(report.appliedFileChanges.filter((change) => change.status === "planned")).toHaveLength(4);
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

  test("apply creates opt-in Dokku CD workflow and manual deploy actions", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "npm@11.0.0",
        scripts: { test: "vitest run" },
      });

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
        expect.arrayContaining(["dokku_host", "dokku_app", "dokku_ssh_private_key", "dokku_user"]),
      );
      expect(report.appliedFileChanges).toContainEqual(
        expect.objectContaining({
          path: ".github/workflows/deploy.yml",
          status: "applied",
        }),
      );
      expect(deploy).toContain("name: Deploy");
      expect(deploy).toContain("name: Deploy to Dokku");
      expect(deploy).toContain("workflow_run:");
      expect(deploy).toContain("fetch-depth: 0");
      expect(deploy).toContain("DOKKU_HOST");
      expect(deploy).toContain("DOKKU_APP");
      expect(deploy).toContain("DOKKU_SSH_PRIVATE_KEY");
      expect(deploy).toContain("git push --force dokku HEAD:master");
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
        "      actions: write",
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
});
