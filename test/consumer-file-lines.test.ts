import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { applyRepo } from "../src/apply";
import { codeQualityWorkflowDrift, repairCodeQualityWorkflow } from "../src/code-quality-workflow";
import { renderCiWorkflow } from "../src/templates";
import { detectRepo } from "../src/detect";
import type { Profile } from "../src/types";
import { withTempRepo, writeJson } from "./helpers";

type Workflow = { jobs: Record<string, { steps: Array<{ run?: string }> }> };

describe("unified code quality", () => {
  test("this repository runs the managed guard inside CI", async () => {
    const ci = await readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
    expect(codeQualityWorkflowDrift(ci)).toBeNull();
    expect(await Bun.file(new URL("../.github/workflows/file-lines.yml", import.meta.url)).exists()).toBe(false);
  });

  test.each([
    ["minimal", "npm"], ["standard", "pnpm"], ["secure", "bun"], ["minimal", "yarn"],
  ])("%s integrates a working guard for %s", async (profile, manager) => {
    await withTempRepo(async (repoPath) => {
      execFileSync("git", ["init", "-q"], { cwd: repoPath });
      const version = manager === "bun" ? "1.2.21" : "1.0.0";
      await writeJson(join(repoPath, "package.json"), { packageManager: `${manager}@${version}` });
      await applyRepo(repoPath, profile as Profile, false);
      const content = await readFile(join(repoPath, ".github/workflows/ci.yml"), "utf8");
      expect(content).toContain("name: Code Quality");
      const workflow = Bun.YAML.parse(content) as Workflow;
      const command = workflow.jobs.check!.steps.find((step) => step.run?.includes("QUALITY_FILE_LINES"))!.run!;
      const run = () => Bun.spawnSync(["bash", "-e", "-c", command], { cwd: repoPath });
      const source = join(repoPath, "App.vue");
      await writeFile(source, "<!-- line -->\r\n".repeat(1_001));
      expect(run().exitCode).toBe(1);
      await writeFile(source, "<!-- line -->\n".repeat(1_000));
      expect(run().exitCode).toBe(0);
      const second = await applyRepo(repoPath, profile as Profile, false);
      expect(second.appliedFileChanges.every((change) => change.status === "unchanged")).toBe(true);
    });
  });

  test("generated workflows enforce the Rust file boundary", async () => {
    await withTempRepo(async (repoPath) => {
      execFileSync("git", ["init", "-q"], { cwd: repoPath });
      await writeJson(join(repoPath, "package.json"), { packageManager: "npm@1.0.0" });
      await applyRepo(repoPath, "minimal", false);
      const content = await readFile(join(repoPath, ".github/workflows/ci.yml"), "utf8");
      const workflow = Bun.YAML.parse(content) as Workflow;
      const command = workflow.jobs.check!.steps.find((step) => step.run?.includes("QUALITY_FILE_LINES"))!.run!;
      const run = () => Bun.spawnSync(["bash", "-e", "-c", command], { cwd: repoPath });
      const source = join(repoPath, "main.rs");

      await writeFile(source, "// line\n".repeat(1_001));
      const failed = run();
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr.toString()).toContain("main.rs: 1001 lines exceeds the 1000-line maximum");

      await writeFile(source, "// line\n".repeat(1_000));
      expect(run().exitCode).toBe(0);
    });
  });

  test("migration preserves custom jobs and steps and deletes only the redundant managed guard", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github/workflows"), { recursive: true });
      const path = join(repoPath, ".github/workflows/ci.yml");
      const legacy = join(repoPath, ".github/workflows/file-lines.yml");
      const original = renderCiWorkflow(await detectRepo(repoPath))
        .replace(/      # BEGIN managed source file limit\n[\s\S]*?      # END managed source file limit\n/, "")
        .replace("name: Code Quality", "name: CI")
        + "  smoke:\n    runs-on: ubuntu-latest\n    steps:\n      - run: docker build .\n";
      await writeFile(path, original);
      await writeFile(legacy, "# Managed by webapp-generator quality\nname: File Line Limit\n");
      const dry = await applyRepo(repoPath, "minimal", true);
      expect(dry.appliedFileChanges).toContainEqual(expect.objectContaining({ path: ".github/workflows/file-lines.yml", action: "delete", status: "planned" }));
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await Bun.file(legacy).exists()).toBe(true);
      await applyRepo(repoPath, "minimal", false);
      const updated = await readFile(path, "utf8");
      expect(codeQualityWorkflowDrift(updated)).toBeNull();
      expect(updated).toContain("      - run: docker build .");
      expect(await Bun.file(legacy).exists()).toBe(false);
      await writeFile(legacy, "name: Custom guard\n");
      await applyRepo(repoPath, "minimal", false);
      expect(await readFile(legacy, "utf8")).toBe("name: Custom guard\n");
    });
  });

  test("unsupported CI keeps the existing guard and requests manual migration", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github/workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github/workflows/ci.yml"), "name: Custom CI\n");
      const legacy = join(repoPath, ".github/workflows/file-lines.yml");
      await writeFile(legacy, "# Managed by webapp-generator quality\n");
      const result = await applyRepo(repoPath, "minimal", false);
      expect(result.appliedFileChanges).toContainEqual(expect.objectContaining({ path: ".github/workflows/ci.yml", action: "manual" }));
      expect(await Bun.file(legacy).exists()).toBe(true);
    });
  });

  test("checkout block scalars stay intact and plain apply migrates managed deployment off CI", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github/workflows"), { recursive: true });
      const ci = renderCiWorkflow(await detectRepo(repoPath))
        .replace(/      # BEGIN managed source file limit\n[\s\S]*?      # END managed source file limit\n/, "")
        .replace("name: Code Quality", "name: CI")
        .replace(
          "    runs-on: ${{ fromJSON(needs.select_runner.outputs.runs_on || '[\"ubuntu-latest\"]') }}",
          "    runs-on: [self-hosted, macOS, ARM64]",
        )
        .replace("uses: actions/checkout@v7", "uses: actions/checkout@v7\n        with:\n          ssh-key: |\n            src\n            test");
      await writeFile(join(repoPath, ".github/workflows/ci.yml"), ci);
      const deploy = "# Managed by webapp-generator quality\nname: Deploy\non:\n  workflow_run:\n    workflows:\n      - CI\njobs:\n  custom: keep-me\n";
      await writeFile(join(repoPath, ".github/workflows/deploy.yml"), deploy);
      await applyRepo(repoPath, "minimal", false);
      const updated = Bun.YAML.parse(await readFile(join(repoPath, ".github/workflows/ci.yml"), "utf8")) as any;
      expect(updated.jobs.check.steps[0].with["ssh-key"]).toBe("src\ntest\n");
      expect(updated.jobs.check["runs-on"]).toEqual(["self-hosted", "macOS", "ARM64"]);
      expect(updated.jobs.check.steps[1].name).toBe("Setup Node");
      expect(updated.jobs.check.steps[1].with["node-version"]).toBe(26);
      const updatedDeploy = await readFile(join(repoPath, ".github/workflows/deploy.yml"), "utf8");
      expect(updatedDeploy).toContain("  push:");
      expect(updatedDeploy).not.toContain("workflow_run:");
      expect(updatedDeploy).not.toContain("Code Quality");
    });
  });

  test("conditional jobs and alternate checkouts cannot be certified", async () => {
    const ci = renderCiWorkflow(await detectRepo(import.meta.dir));
    expect(repairCodeQualityWorkflow(ci.replace("  check:\n", "  check:\n    if: false\n"))).toBeNull();
    expect(repairCodeQualityWorkflow(ci.replace("uses: actions/checkout@v7", "uses: actions/checkout@v7\n        with:\n          path: elsewhere"))).toBeNull();
  });
});
