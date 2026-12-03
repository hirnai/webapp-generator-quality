import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { applyRepo } from "../src/apply";
import { shouldAttachHybridPrerequisite } from "../src/hybrid";
import { planRepo } from "../src/plan";
import { withTempRepo, writeJson } from "./helpers";

const DRIFTED_CLAUDE_WORKFLOW = [
  "# Managed by webapp-generator quality. Safe to regenerate.",
  "name: Claude",
  "on:",
  "  issue_comment:",
  "    types: [created]",
  "jobs:",
  "  claude:",
  "    name: claude",
  "    steps:",
  "      - uses: anthropics/claude-code-action@v1",
  "",
].join("\n");

const USER_MAINTAINED_CLAUDE_WORKFLOW = [
  "name: Claude Code",
  "on:",
  "  issue_comment:",
  "    types: [created]",
  "permissions:",
  "  contents: read",
  "  issues: write",
  "  pull-requests: write",
  "  actions: read",
  "jobs:",
  "  claude:",
  "    steps:",
  "      - uses: anthropics/claude-code-action@v1",
  "        with:",
  "          claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}",
  "",
].join("\n");

const LEGACY_DEPENDENCY_WORKFLOW = [
  "# Managed by webapp-generator quality. Safe to regenerate.",
  "jobs:",
  "  dependency-review:",
  "    steps:",
  "      - uses: actions/dependency-review-action@v5",
  "",
].join("\n");

const OLD_MANAGED_RUNNER_SELECTION = [
  "# Managed by webapp-generator quality. Safe to regenerate.",
  "name: Reusable runner selection",
  "jobs:",
  "  select:",
  "    runs-on: [self-hosted, Linux, X64]",
  "",
].join("\n");

describe("planRepo", () => {
  test("plans the reusable runner selector alongside minimal CI", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.3.6", scripts: { test: "bun test" } });

      const report = await planRepo(repoPath, { profile: "minimal", includeContent: true });
      const runnerChange = report.plannedFileChanges.find(
        (change) => change.path === ".github/workflows/runner-selection.yml",
      );

      expect(runnerChange).toMatchObject({ action: "create", status: "planned" });
      expect(runnerChange?.content).toContain("name: Reusable runner selection");
      expect(report.plannedFileChanges.find((change) => change.path === ".github/workflows/ci.yml")?.content)
        .toContain("uses: ./.github/workflows/runner-selection.yml");
    });
  });

  test("plans migration of an existing managed self-hosted-only runner selector", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.3.6", scripts: { test: "bun test" } });
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "runner-selection.yml"), OLD_MANAGED_RUNNER_SELECTION);

      const report = await planRepo(repoPath, { profile: "minimal", includeContent: true });
      const runnerChange = report.plannedFileChanges.find(
        (change) => change.path === ".github/workflows/runner-selection.yml",
      );

      expect(runnerChange).toMatchObject({ action: "update", status: "planned" });
      expect(runnerChange?.content).toContain("runs-on: ubuntu-latest");
      expect(runnerChange?.content).toContain("vars.RUNS_ON");
    });
  });

  test("skips dependency audit generation when no package manifest is detected", async () => {
    await withTempRepo(async (repoPath) => {
      const report = await planRepo(repoPath, { profile: "standard", includeContent: true });
      const auditChange = report.plannedFileChanges.find(
        (change) => change.path === ".github/workflows/dependency-review.yml",
      );

      expect(auditChange).toMatchObject({ action: "manual", status: "skipped" });
      expect(auditChange?.details).toContain("no supported package manager or package manifest");
      expect(auditChange?.content).toBeUndefined();
    });
  });

  test("warns when an unknown package manager blocks legacy workflow migration", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "dependency-review.yml"), LEGACY_DEPENDENCY_WORKFLOW);

      const report = await planRepo(repoPath, { profile: "standard", includeContent: true });
      const auditChange = report.plannedFileChanges.find(
        (change) => change.path === ".github/workflows/dependency-review.yml",
      );

      expect(auditChange).toMatchObject({ action: "manual", status: "skipped" });
      expect(auditChange?.details).toContain("existing managed dependency-review-action workflow remains");
    });
  });

  test("warns when a custom legacy dependency workflow is preserved", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(
        join(repoPath, ".github", "workflows", "dependency-review.yml"),
        LEGACY_DEPENDENCY_WORKFLOW.replace(/^# Managed.*\n/, ""),
      );
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.3.6" });

      const report = await planRepo(repoPath, { profile: "standard", includeContent: true });
      const auditChange = report.plannedFileChanges.find(
        (change) => change.path === ".github/workflows/dependency-review.yml",
      );

      expect(auditChange).toMatchObject({ action: "preserve", status: "skipped" });
      expect(auditChange?.details).toContain("must be migrated manually");
    });
  });

  test("skips dependency audit generation for an incompatible pinned Bun", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager: "bun@1.2.20" });

      const report = await planRepo(repoPath, { profile: "standard", includeContent: true });
      const auditChange = report.plannedFileChanges.find(
        (change) => change.path === ".github/workflows/dependency-review.yml",
      );

      expect(auditChange).toMatchObject({ action: "manual", status: "skipped" });
      expect(auditChange?.details).toContain("upgrade to Bun 1.2.21 or newer");
    });
  });

  test("reports invalid pnpm metadata without planning a broken CI workflow", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager: "pnpm@latest" });

      const report = await planRepo(repoPath, { profile: "minimal", includeContent: true });
      const ciChange = report.plannedFileChanges.find((change) => change.path === ".github/workflows/ci.yml");
      const packageManagerCheck = report.checks.find((check) => check.id === "package_manager");

      expect(ciChange).toMatchObject({ action: "manual", status: "skipped" });
      expect(ciChange?.content).toBeUndefined();
      expect(packageManagerCheck).toMatchObject({ status: "warning" });
      expect(packageManagerCheck?.details).toContain("must pin pnpm to an exact version");
    });
  });

  test("does not expose previousContent by default", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), DRIFTED_CLAUDE_WORKFLOW, "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await planRepo(repoPath, { profile: "standard", includeContent: true });

      const claudeChange = report.plannedFileChanges.find((change) => change.path === ".github/workflows/claude.yml");
      expect(claudeChange?.action).toBe("update");
      expect(claudeChange?.content).toBeDefined();
      expect(claudeChange?.previousContent).toBeUndefined();
    });
  });

  test("exposes previousContent only when the caller explicitly opts in", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), DRIFTED_CLAUDE_WORKFLOW, "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await planRepo(repoPath, {
        profile: "standard",
        includeContent: true,
        includePreviousContent: true,
      });

      const claudeChange = report.plannedFileChanges.find((change) => change.path === ".github/workflows/claude.yml");
      expect(claudeChange?.previousContent).toBe(DRIFTED_CLAUDE_WORKFLOW);
    });
  });

  test("preserves a valid unmarked Claude workflow without planning a rewrite", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), USER_MAINTAINED_CLAUDE_WORKFLOW, "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      const report = await planRepo(repoPath, { profile: "standard", includeContent: true });
      const claudeChange = report.plannedFileChanges.find((change) => change.path === ".github/workflows/claude.yml");

      expect(claudeChange).toMatchObject({ action: "preserve", status: "skipped" });
      expect(claudeChange?.content).toBeUndefined();
      expect(report.checks).toContainEqual(expect.objectContaining({ id: "claude_workflow", status: "pass" }));
    });
  });

  test("recognizes a real no-op apply report containing preserved files", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { test: "bun test" },
      });
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "claude.yml"), USER_MAINTAINED_CLAUDE_WORKFLOW, "utf8");

      await applyRepo(repoPath, "standard", false);
      const report = await applyRepo(repoPath, "standard", false);
      const workflow = await Bun.file(join(repoPath, ".github", "workflows", "claude.yml")).text();

      expect(report.plannedFileChanges.length).toBeGreaterThan(0);
      expect(report.plannedFileChanges.every((change) => change.action === "preserve" && change.status === "skipped")).toBe(true);
      expect(report.appliedFileChanges.every((change) => change.action === "preserve" && change.status === "unchanged")).toBe(true);
      expect(shouldAttachHybridPrerequisite({ command: "apply", dryRun: false, report })).toBe(true);
      expect(workflow).toBe(USER_MAINTAINED_CLAUDE_WORKFLOW);
    });
  });
});
