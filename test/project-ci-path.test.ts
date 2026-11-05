import { expect, test } from "bun:test";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveProjectCiPath } from "../src/project-ci-path";
import { inspectRepo, planRepo } from "../src/plan";
import { applyRepo } from "../src/apply";
import { withTempRepo, writeJson } from "./helpers";

const deployment = "name: Dokku Deploy\non: {push: {branches: [main]}}\njobs:\n  deploy:\n    uses: owner/deploy/.github/workflows/deploy.yml@main\n    secrets: inherit\n";
const fixture = () => Bun.file(new URL("./fixtures/accu-backend-pr-checks.yml", import.meta.url)).text();

async function setup(repo: string, ci: string | null, pr: string) {
  await mkdir(join(repo, ".github/workflows"), { recursive: true });
  await writeJson(join(repo, "package.json"), { scripts: { build: "echo build" } });
  if (ci !== null) await writeFile(join(repo, ".github/workflows/ci.yml"), ci);
  await writeFile(join(repo, ".github/workflows/pr-checks.yml"), pr);
}

test("repairs ACCU backend PR validation and leaves its deployment workflow byte-identical", async () => {
  await withTempRepo(async repo => {
    const original = await fixture();
    await setup(repo, deployment, original);
    expect(await resolveProjectCiPath(repo)).toBe(".github/workflows/pr-checks.yml");
    const plan = await planRepo(repo, { profile: "minimal", includeContent: true });
    expect(plan.plannedFileChanges.some(change => change.path === ".github/workflows/ci.yml")).toBe(false);
    const ci = plan.plannedFileChanges.find(change => change.path === ".github/workflows/pr-checks.yml");
    expect(ci?.action).toBe("update");
    const before = Bun.YAML.parse(original) as any;
    const after = Bun.YAML.parse(ci!.content!) as any;
    expect(after.on.push).toEqual(before.on.pull_request);
    expect(after.jobs["docker-build-smoke"]).toEqual(before.jobs["docker-build-smoke"]);
    expect(after.jobs["node-build"].steps.slice(3)).toEqual(before.jobs["node-build"].steps.slice(1));
    await applyRepo(repo, "minimal", false);
    expect(await readFile(join(repo, ".github/workflows/ci.yml"), "utf8")).toBe(deployment);
    expect((await inspectRepo(repo)).checks.find(check => check.id === "ci_workflow")?.status).toBe("pass");
    expect((await planRepo(repo, { profile: "minimal" })).plannedFileChanges.find(change => change.path.endsWith("pr-checks.yml"))?.action).toBe("preserve");
  });
});

test("uses existing PR validation when ci.yml is absent instead of creating duplicate CI", async () => {
  await withTempRepo(async repo => {
    await setup(repo, null, await fixture());
    expect(await resolveProjectCiPath(repo)).toBe(".github/workflows/pr-checks.yml");
  });
});

test("keeps established repairable ci.yml ahead of other validation workflows", async () => {
  await withTempRepo(async repo => {
    await setup(repo, await fixture(), await fixture());
    expect(await resolveProjectCiPath(repo)).toBe(".github/workflows/ci.yml");
  });
});

test.each(["ambiguous", "privileged", "audit", "malformed", "filtered", "conditional"])("refuses unsafe discovery: %s", async kind => {
  await withTempRepo(async repo => {
    let pr = await fixture();
    if (kind === "privileged") pr = pr.replace("  node-build:", "  node-build:\n    environment: production");
    if (kind === "audit") pr = pr.replace("npm run build", "npm audit").replace("node --test src/utils/__tests__/*.node-test.js", "echo audited");
    if (kind === "malformed") pr = "jobs: [";
    if (kind === "filtered") pr = pr.replace("  pull_request:", "  pull_request:\n    paths: [src/**]");
    if (kind === "conditional") pr = pr.replace("  node-build:", "  node-build:\n    if: false");
    await setup(repo, deployment, pr);
    if (kind === "ambiguous") await writeFile(join(repo, ".github/workflows/checks.yaml"), pr);
    expect(await resolveProjectCiPath(repo)).toBe(".github/workflows/ci.yml");
    const plan = await planRepo(repo, { profile: "minimal" });
    expect(plan.plannedFileChanges.find(change => change.path.endsWith("ci.yml"))?.action).toBe("manual");
  });
});


test.each(["pull_request", "[pull_request]"])("discovers scalar and array PR event syntax: %s", async event => {
  await withTempRepo(async repo => {
    const pr = (await fixture()).replace(/on:\n  pull_request:\n    branches:\n      - main\n      - release\/\*\*/, `on: ${event}`);
    await setup(repo, deployment, pr);
    await rename(join(repo, ".github/workflows/pr-checks.yml"), join(repo, ".github/workflows/ci.yaml"));
    expect(await resolveProjectCiPath(repo)).toBe(".github/workflows/ci.yaml");
  });
});

test("never selects the managed deployment output path as project CI", async () => {
  await withTempRepo(async repo => {
    await setup(repo, deployment, await fixture());
    await rename(join(repo, ".github/workflows/pr-checks.yml"), join(repo, ".github/workflows/deploy.yml"));
    expect(await resolveProjectCiPath(repo)).toBe(".github/workflows/ci.yml");
    const plan = await planRepo(repo, { profile: "minimal", deployTarget: "dokku" });
    const paths = plan.plannedFileChanges.map(change => change.path);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
