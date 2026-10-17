import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deploymentReport } from "../src/deployment";
import { withTempRepo } from "./helpers";

test("deployment setup only changes deploy.yml and preserves quality workflows", async () => {
  await withTempRepo(async repo => {
    await mkdir(join(repo, ".github/workflows"), { recursive: true });
    await writeFile(join(repo, ".github/workflows/ci.yml"), "name: Custom CI\n");
    await writeFile(join(repo, ".github/workflows/file-lines.yml"), "name: Existing guard\n");
    const report = await deploymentReport(repo, "apply");
    expect(report.appliedFileChanges.map(change => change.path)).toEqual([".github/workflows/deploy.yml"]);
    expect(await readFile(join(repo, ".github/workflows/ci.yml"), "utf8")).toBe("name: Custom CI\n");
    expect(await readFile(join(repo, ".github/workflows/file-lines.yml"), "utf8")).toBe("name: Existing guard\n");
    expect(await readFile(join(repo, ".github/workflows/deploy.yml"), "utf8")).toContain("Dokku");
  });
});

test("deployment setup refuses to replace a custom workflow", async () => {
  await withTempRepo(async repo => {
    await mkdir(join(repo, ".github/workflows"), { recursive: true });
    await writeFile(join(repo, ".github/workflows/deploy.yml"), "name: Custom deployment\n");
    await expect(deploymentReport(repo, "apply")).rejects.toThrow("could not be updated safely");
    expect(await readFile(join(repo, ".github/workflows/deploy.yml"), "utf8")).toBe("name: Custom deployment\n");
  });
});

test("inspection requires both a valid workflow and GitHub deployment settings", async () => {
  await withTempRepo(async repo => {
    const github = (args: string[]) => args[0] === "repo" ? { nameWithOwner: "acme/app" }
      : args[1]!.endsWith("/variables") ? [{ variables: ["DOKKU_HOST", "DOKKU_APP", "DOKKU_USER"].map(name => ({ name, value: process.env[name] || "configured" })) }]
      : [{ secrets: [{ name: "DOKKU_SSH_PRIVATE_KEY" }] }];
    const missing = await deploymentReport(repo, "inspect", false, github);
    expect(missing.checks.find(check => check.id === "deploy_workflow_dokku")?.status).toBe("missing");
    await deploymentReport(repo, "apply");
    expect(await deploymentReport(repo, "inspect", false, github)).toMatchObject({ status: "configured" });
    expect(await deploymentReport(repo, "inspect", false, () => { throw new Error("Unauthorized"); })).toMatchObject({ status: "needs-attention" });
  });
});
