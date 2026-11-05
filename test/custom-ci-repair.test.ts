import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { codeQualityWorkflowDrift, repairCodeQualityWorkflow } from "../src/code-quality-workflow";
import { applyRepo } from "../src/apply";
import { inspectRepo, planRepo } from "../src/plan";
import { withTempRepo, writeJson } from "./helpers";
const fixture = () => Bun.file(new URL("./fixtures/mortality-custom-ci.yml", import.meta.url)).text();

test("automatically repairs MortalityWatch's custom push-only matrix CI without replacing its checks", async () => {
  const original = await fixture();
  const repaired = repairCodeQualityWorkflow(original)!;
  expect(repaired).toBeString();
  const before = Bun.YAML.parse(original) as any;
  const after = Bun.YAML.parse(repaired) as any;
  expect(after.name).toBe(before.name);
  expect(after.on).toEqual({ push: null, pull_request: null });
  expect(after.jobs.e2e).toEqual(before.jobs.e2e);
  const { steps, ...job } = after.jobs.checks;
  const { steps: oldSteps, ...oldJob } = before.jobs.checks;
  expect(job).toEqual(oldJob);
  expect(steps[0]).toEqual(oldSteps[0]);
  expect(steps.slice(3)).toEqual(oldSteps.slice(1));
  expect(steps[2].name).toBe("Enforce 1,000 lines per source file");
  expect(codeQualityWorkflowDrift(repaired)).toBeNull();
  expect(repairCodeQualityWorkflow(repaired)).toBe(repaired);
  await withTempRepo(async repo => {
    await writeJson(join(repo, "package.json"), { packageManager: "bun@1.3.14" });
    await mkdir(join(repo, ".github/workflows"), { recursive: true });
    await writeFile(join(repo, ".github/workflows/ci.yml"), original);
    expect((await planRepo(repo, { profile: "standard", includeContent: true })).plannedFileChanges.find(change => change.path.endsWith("ci.yml"))?.action).toBe("update");
    await applyRepo(repo, "standard", false);
    expect((await inspectRepo(repo)).checks.find(check => check.id === "ci_workflow")?.status).toBe("pass");
    const content = await readFile(join(repo, ".github/workflows/ci.yml"), "utf8");
    await applyRepo(repo, "standard", false);
    expect(await readFile(join(repo, ".github/workflows/ci.yml"), "utf8")).toBe(content);
  });
});

test.each(["push", "[push]", "[push, pull_request]"])("supports standard GitHub event syntax %s", async event => {
  const repaired = repairCodeQualityWorkflow((await fixture()).replace("on: push", `on: ${event}`))!;
  expect(repaired).toBeString();
  expect(codeQualityWorkflowDrift(repaired)).toBeNull();
});

test("preserves branch filters and header comments without reserializing job scripts", async () => {
  const original = (await fixture()).replace("on: push", "on: # custom CI events\n  push:\n    branches: [master]");
  const repaired = repairCodeQualityWorkflow(original)!;
  expect(repaired).toBeString();
  expect(repaired).toContain("# custom CI events");
  expect((Bun.YAML.parse(repaired) as any).on.pull_request).toEqual({ branches: ["master"] });
  expect(repaired).toContain(original.slice(original.indexOf("  e2e:")));
});

test.each([
  'on: pull_request_target',
  'on: workflow_run',
  'on:\n  push:\n    paths: [src/**]',
  'on:\n  push:\n    tags: [v*]',
])("does not broaden unsafe/custom trigger policies: %s", async event => {
  const original = (await fixture()).replace("on: push", event);
  expect(repairCodeQualityWorkflow(original)).toBeNull();
  expect(codeQualityWorkflowDrift(original)).toContain("manual migration");
});

test("does not move MortalityWatch's already-valid guard from E2E into the newly preferred checks job", async () => {
  const content = await Bun.file(new URL("./fixtures/mortality-guarded-ci.yml", import.meta.url)).text();
  expect(repairCodeQualityWorkflow(content)).toBe(content);
  expect(codeQualityWorkflowDrift(content)).toBeNull();
});

test.each([
  "  deploy:\n    environment: production\n    steps: []\n",
  "  publish:\n    steps: [{run: echo publish}]\n",
  "  deploy:\n    if: always()\n    steps: []\n",
  "  sidecar:\n    permissions: {contents: write}\n    steps: []\n",
  "  sidecar:\n    env: {TOKEN: '${{ secrets.DEPLOY_TOKEN }}'}\n    steps: []\n",
  "  sidecar:\n    uses: org/project/.github/workflows/deploy.yml@main\n",
])("does not broaden workflows with privileged or deployment jobs: %s", async job => {
  expect(repairCodeQualityWorkflow((await fixture()) + job)).toBeNull();
});

test("does not broaden workflows with top-level write permissions", async () => {
  expect(repairCodeQualityWorkflow((await fixture()).replace("on: push", "permissions: write-all\non: push"))).toBeNull();
});

test.each([
  (source: string) => source.replace('os: [ubuntu-latest]', 'os: []'),
  (source: string) => source.replace('node: [22, 24]', 'node: ["${{ inputs.node }}"]'),
  (source: string) => source.replace('matrix:\n', 'matrix:\n        include: [{node: 22}]\n'),
  (source: string) => source.replace('matrix:\n', 'matrix:\n        exclude: [{node: 22}]\n'),
  (source: string) => source.replace('  checks:\n', '  checks:\n    if: false\n'),
])("keeps unsafe or indeterminate checks matrices manual", async mutate => {
  expect(repairCodeQualityWorkflow(mutate(await fixture()))).toBeNull();
});

test("supports quoted event keys and copies branches-ignore without changing its meaning", async () => {
  const original = (await fixture()).replace('on: push', '"on":\n  push:\n    branches-ignore: [release/**]');
  const repaired = repairCodeQualityWorkflow(original)!;
  expect((Bun.YAML.parse(repaired) as any).on.pull_request).toEqual({ 'branches-ignore': ['release/**'] });
});

test("a weakened existing managed block is repaired instead of certified", async () => {
  const original = (await Bun.file(new URL("./fixtures/mortality-guarded-ci.yml", import.meta.url)).text())
    .replace('await runFileLineCheck(process.cwd());', 'console.log("skip");');
  expect(codeQualityWorkflowDrift(original)).not.toBeNull();
  expect(repairCodeQualityWorkflow(original)).toContain('await runFileLineCheck(process.cwd());');
});
