import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { applyRepo } from "../src/apply";
import { renderFileLinesWorkflow } from "../src/file-lines-workflow";
import type { Profile } from "../src/types";
import { withTempRepo, writeJson } from "./helpers";

type Workflow = {
  on: Record<string, unknown>;
  jobs: Record<string, { name: string; steps: Array<{ run?: string }> }>;
};

describe("consumer file line enforcement", () => {
  test("this repository runs the exact workflow generated for consumers", async () => {
    expect(await readFile(new URL("../.github/workflows/file-lines.yml", import.meta.url), "utf8"))
      .toBe(renderFileLinesWorkflow());
  });

  test.each([
    ["minimal", "npm"],
    ["standard", "pnpm"],
    ["secure", "bun"],
    ["minimal", "yarn"],
  ])("%s profile installs a standalone guard for %s with existing CI and no check script", async (profile, manager) => {
    await withTempRepo(async (repoPath) => {
      execFileSync("git", ["init", "-q"], { cwd: repoPath });
      await writeJson(join(repoPath, "package.json"), { packageManager: `${manager}@1.0.0` });
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      const ciPath = join(repoPath, ".github", "workflows", "ci.yml");
      await writeFile(ciPath, "name: Custom CI\n");
      const first = await applyRepo(repoPath, profile as Profile, false);
      expect(first.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/file-lines.yml", status: "applied",
      }));
      expect(await readFile(ciPath, "utf8")).toBe("name: Custom CI\n");
      const content = await readFile(join(repoPath, ".github", "workflows", "file-lines.yml"), "utf8");
      const workflow = Bun.YAML.parse(content) as Workflow;
      expect(Object.keys(workflow.on)).toEqual(["pull_request", "push", "workflow_dispatch"]);
      const job = workflow.jobs["file-lines"]!;
      expect(job.name).toBe("file-lines");
      const command = job.steps.find((step) => step.run)?.run!;
      // Execute the actual generated Actions run block, using Node rather than Bun.
      const run = () => Bun.spawnSync(["bash", "-e", "-c", command], { cwd: repoPath });
      const sourcePath = join(repoPath, "App.vue");
      await writeFile(sourcePath, "<!-- line -->\r\n".repeat(1_001));
      const failed = run();
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr.toString()).toContain("App.vue: 1001 lines exceeds the 1000-line maximum");
      await writeFile(sourcePath, Array.from({ length: 1_000 }, () => "<!-- line -->").join("\n"));
      const passed = run();
      expect(passed.exitCode).toBe(0);
      expect(passed.stdout.toString()).toContain("File line limit passed");
      const second = await applyRepo(repoPath, profile as Profile, false);
      expect(second.appliedFileChanges.every((change) => change.status === "unchanged")).toBe(true);
    });
  });

  test("dry-run plans the workflow; apply repairs managed drift and preserves an unmanaged conflict", async () => {
    await withTempRepo(async (repoPath) => {
      const path = join(repoPath, ".github", "workflows", "file-lines.yml");
      const dryRun = await applyRepo(repoPath, "minimal", true);
      expect(dryRun.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/file-lines.yml", status: "planned",
      }));
      expect(await Bun.file(path).exists()).toBe(false);
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(path, "# Managed by webapp-generator quality\nname: Old Guard\n");
      await applyRepo(repoPath, "minimal", false);
      expect(await readFile(path, "utf8")).toBe(renderFileLinesWorkflow());
      await writeFile(path, "name: User workflow\n");
      const report = await applyRepo(repoPath, "minimal", false);
      expect(await readFile(path, "utf8")).toBe("name: User workflow\n");
      expect(report.appliedFileChanges).toContainEqual(expect.objectContaining({
        path: ".github/workflows/file-lines.yml", action: "manual", status: "skipped",
      }));
      expect(report.checks).toContainEqual(expect.objectContaining({ id: "file_line_limit", status: "warning" }));
    });
  });
});
