import { expect, test } from "bun:test";
import { managedAuditPolicyDrift } from "../src/dependency-audit-policy";
const workflow = (command: string, jobExtra = "", stepExtra = "") => `# Managed by webapp-generator quality. Safe to regenerate.
on:
  pull_request:
jobs:
  audit:
${jobExtra}    steps:
      - run: ${command}
${stepExtra}`;
for (const command of ["bun audit --audit-level=moderate", "npm audit --audit-level=moderate", "pnpm audit --audit-level=moderate", "yarn audit --level moderate", "yarn npm audit --severity moderate"]) {
  test(`accepts generated command ${command}`, () => expect(managedAuditPolicyDrift(workflow(command))).toBeNull());
}
for (const [label, content] of [
  ["echo", workflow("echo audit")],
  ["soft shell failure", workflow("bun audit || true")],
  ["disabled job", workflow("bun audit", "    if: false\n")],
  ["soft job failure", workflow("bun audit", "    continue-on-error: true\n")],
  ["disabled step", workflow("bun audit", "", "        if: false\n")],
  ["soft step failure", workflow("bun audit", "", "        continue-on-error: true\n")],
  ["no PR trigger", workflow("bun audit").replace("pull_request", "workflow_dispatch")],
  ["no audit", workflow("true")],
  ["weaker threshold", workflow("bun audit --audit-level=critical")],
] as const) test(`detects ${label}`, () => expect(managedAuditPolicyDrift(content)).not.toBeNull());
test("preserves custom policy", () => expect(managedAuditPolicyDrift("jobs: {}\n")).toBeNull());

import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { planRepo, inspectRepo } from "../src/plan";
import { applyRepo } from "../src/apply";
import { withTempRepo, writeJson } from "./helpers";
test("inspect finds a disabled managed audit and apply restores a hard gate", async () => {
  await withTempRepo(async repo => {
    await writeJson(join(repo, "package.json"), { packageManager: "bun@1.3.14" });
    const file = join(repo, ".github/workflows/dependency-review.yml");
    await mkdir(join(repo, ".github/workflows"), { recursive: true });
    await writeFile(file, workflow("bun audit --audit-level=moderate", "    if: false\n"));
    expect((await inspectRepo(repo)).checks.find(check => check.id === "dependency_review")?.status).toBe("warning");
    expect((await planRepo(repo, { profile: "standard", includeContent: true })).plannedFileChanges.find(change => change.path.endsWith("dependency-review.yml"))?.action).toBe("update");
    await applyRepo(repo, "standard", false);
    expect(managedAuditPolicyDrift(await readFile(file, "utf8"))).toBeNull();
    expect((await inspectRepo(repo)).checks.find(check => check.id === "dependency_review")?.status).toBe("pass");
  });
});
