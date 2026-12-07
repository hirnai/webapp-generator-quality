import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { inspectRepo, planRepo } from "../src/plan";
import { applyRepo } from "../src/apply";
import { repairCodeQualityWorkflow } from "../src/code-quality-workflow";
import { withTempRepo, writeJson } from "./helpers";

const workflow = (command: string) => `name: CI
on:
  pull_request:
  push:
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - name: Project checks
        run: ${command}
`;

describe("language-neutral existing CI inspection", () => {
  test.each(["cargo test --workspace", "go test ./...", "python -m unittest", "sh -n scripts/*.sh", "make check"])("preserves %s without requiring JavaScript tooling", async command => {
    await withTempRepo(async repo => {
      await mkdir(join(repo, ".github/workflows"), { recursive: true });
      const ci = repairCodeQualityWorkflow(workflow(command).replace("  check:\n", "  repo-checks:\n"))!;
      await writeFile(join(repo, ".github/workflows/ci.yml"), ci);
      const report = await inspectRepo(repo);
      expect(report.detected.hasPackageJson).toBe(false);
      expect(report.checks.find(check => check.id === "ci_workflow")?.status).toBe("pass");
      for (const id of ["package_manager", "ci_scripts", "dependency_review"]) expect(report.checks.find(check => check.id === id)).toMatchObject({ status: "pass", applicable: false });
      expect(await readFile(join(repo, ".github/workflows/ci.yml"), "utf8")).toBe(ci);
      expect(report.plannedFileChanges).toEqual([]);
    });
  });

  test("keeps warnings when CI is absent, drifted, or only verifies a runtime", async () => {
    await withTempRepo(async repo => {
      const assertWarning = async () => {
        const report = await inspectRepo(repo);
        expect(report.checks.find(check => check.id === "ci_scripts")).toMatchObject({ status: "warning" });
      };
      await assertWarning();
      await mkdir(join(repo, ".github/workflows"), { recursive: true });
      await writeFile(join(repo, ".github/workflows/ci.yml"), workflow("cargo test"));
      await assertWarning();
      const emptyRepo = join(repo, "empty");
      await mkdir(join(emptyRepo, ".github/workflows"), { recursive: true });
      const fallback = await planRepo(emptyRepo, { profile: "minimal", includeContent: true });
      const ciChange = fallback.plannedFileChanges.find(change => change.path.endsWith("ci.yml"));
      expect(ciChange).toMatchObject({ action: "manual", status: "skipped" });
      expect(ciChange?.details).toContain("repository's native build and test commands");
      expect(ciChange?.details).not.toContain("existing project CI was detected");
      expect(ciChange?.content).toBeUndefined();
      expect(fallback.plannedFileChanges.some(change => change.content?.includes("bun install"))).toBe(false);
      expect(fallback.checks.find(check => check.id === "ci_workflow")).toMatchObject({
        status: "warning",
        details: "No JavaScript package manager is available to generate this workflow. Add the repository's native build and test commands manually.",
      });
      // With no workflow to inspect, ci_scripts must remain a warning.
      expect((await inspectRepo(emptyRepo)).checks.find(check => check.id === "ci_scripts")?.status).toBe("warning");
    });
  });

  test("does not claim no project CI exists when another native workflow is present", async () => {
    await withTempRepo(async repo => {
      await mkdir(join(repo, ".github/workflows"), { recursive: true });
      const nativeWorkflowPath = join(repo, ".github/workflows/build.yml");
      await writeFile(nativeWorkflowPath, workflow("cargo test --workspace"));

      const report = await planRepo(repo, { profile: "minimal", includeContent: true });
      const ciChange = report.plannedFileChanges.find(change => change.path.endsWith("ci.yml"));

      expect(ciChange).toBeUndefined();
      const ciCheck = report.checks.find(check => check.id === "ci_workflow");
      expect(ciCheck?.details).not.toContain("No JavaScript package manager is available");
      expect(ciCheck?.details).not.toContain("is missing and can be created safely");
      expect(await readFile(nativeWorkflowPath, "utf8")).toBe(workflow("cargo test --workspace"));
    });
  });

  test("keeps manual native CI actions skipped during apply", async () => {
    await withTempRepo(async repo => {
      const report = await applyRepo(repo, "minimal", false);
      const ciChange = report.appliedFileChanges.find(change => change.path.endsWith("ci.yml"));

      expect(ciChange).toMatchObject({ action: "manual", status: "skipped" });
      expect(ciChange?.content).toBeUndefined();
      expect(await readFile(join(repo, ".github/workflows/ci.yml"), "utf8").catch(() => null)).toBeNull();
    });
  });

  test("does not waive an existing broken managed audit in a native repository", async () => {
    await withTempRepo(async repo => {
      await mkdir(join(repo, ".github/workflows"), { recursive: true });
      await writeFile(join(repo, ".github/workflows/ci.yml"), repairCodeQualityWorkflow(workflow("cargo test"))!);
      await writeFile(join(repo, ".github/workflows/dependency-review.yml"), "# Managed by webapp-generator quality\njobs: {}\n");
      expect((await inspectRepo(repo)).checks.find(check => check.id === "dependency_review")).toMatchObject({ status: "warning" });
    });
  });

  test("keeps JavaScript package and version problems applicable", async () => {
    await withTempRepo(async repo => {
      await mkdir(join(repo, ".github/workflows"), { recursive: true });
      await writeFile(join(repo, ".github/workflows/ci.yml"), repairCodeQualityWorkflow(workflow("make check"))!);
      await writeJson(join(repo, "package.json"), { packageManager: "pnpm@latest" });
      expect((await inspectRepo(repo)).checks.find(check => check.id === "package_manager")).toMatchObject({ status: "warning" });
      expect((await inspectRepo(repo)).checks.find(check => check.id === "dependency_review")).toMatchObject({ status: "missing" });
      await writeFile(join(repo, "package.json"), "{ broken json");
      expect((await inspectRepo(repo)).checks.find(check => check.id === "package_manager")).toMatchObject({ status: "warning" });
      expect((await inspectRepo(repo)).checks.find(check => check.id === "dependency_review")).toMatchObject({ status: "missing" });
    });
  });
});
