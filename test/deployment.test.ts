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
    await writeFile(join(repo, "Dockerfile"), "FROM scratch");
    const github = (args: string[]) => args[0] === "repo" ? { nameWithOwner: "acme/app" }
      : args[1]!.endsWith("/variables") ? [{ variables: ["DOKKU_HOST", "DOKKU_APP", "DOKKU_HOST_KEY", "DOKKU_USER"].map(name => ({ name, value: process.env[name] || "configured" })) }]
      : [{ secrets: [{ name: "DOKKU_SSH_PRIVATE_KEY" }] }];
    const missing = await deploymentReport(repo, "inspect", false, github);
    expect(missing.checks.find(check => check.id === "deploy_workflow_dokku")?.status).toBe("missing");
    await deploymentReport(repo, "apply");
    expect(await deploymentReport(repo, "inspect", false, github)).toMatchObject({ status: "configured" });
    expect(await deploymentReport(repo, "inspect", false, () => { throw new Error("Unauthorized"); })).toMatchObject({ status: "unknown" });
  });
});

test("inspection reports a missing pinned Dokku host key as a trust prerequisite", async () => {
  await withTempRepo(async repo => {
    await deploymentReport(repo, "apply");
    const github = (args: string[]) => {
      if (args[0] === "repo") return { nameWithOwner: "acme/app" };
      const path = args[1]!;
      if (path.endsWith("organization-variables")) return [{ variables: [] }];
      if (path.endsWith("organization-secrets")) return [{ secrets: [] }];
      return path.endsWith("variables")
        ? [{ variables: ["DOKKU_HOST", "DOKKU_APP"].map(name => ({ name, value: process.env[name] || "configured" })) }]
        : [{ secrets: [{ name: "DOKKU_SSH_PRIVATE_KEY" }] }];
    };
    const report = await deploymentReport(repo, "inspect", false, github);

    expect(report.status).toBe("needs-attention");
    expect(report.checks.find(check => check.id === "dokku_host_key")?.details).toContain("pinned SSH host key");
  });
});

test("deployment dry run leaves the workflow absent", async () => {
  await withTempRepo(async repo => {
    const report = await deploymentReport(repo, "apply", true);
    expect(report.appliedFileChanges[0]?.status).toBe("planned");
    expect(await Bun.file(join(repo, ".github/workflows/deploy.yml")).exists()).toBe(false);
  });
});

test("inspection discovers inherited organization targets and the default Dokku user", async () => {
  await withTempRepo(async repo => {
    await writeFile(join(repo, "Dockerfile"), "FROM scratch");
    await deploymentReport(repo, "apply");
    const github = (args: string[]) => {
      if (args[0] === "repo") return { nameWithOwner: "acme/app" };
      const path = args[1]!;
      if (path.endsWith("organization-variables")) return [{ variables: ["DOKKU_HOST", "DOKKU_APP", "DOKKU_HOST_KEY"].map(name => ({ name, value: process.env[name] || "inherited" })) }];
      if (path.endsWith("organization-secrets")) return [{ secrets: [{ name: "DOKKU_SSH_PRIVATE_KEY" }] }];
      return path.endsWith("variables") ? [{ variables: [] }] : [{ secrets: [] }];
    };
    expect(await deploymentReport(repo, "inspect", false, github)).toMatchObject({ status: "configured" });
  });
});

test("secret-backed targets are discovered and explicit comparisons explain the limitation", async () => {
  const previousHost = process.env.DOKKU_HOST;
  const previousApp = process.env.DOKKU_APP;
  delete process.env.DOKKU_HOST;
  delete process.env.DOKKU_APP;
  try {
    await withTempRepo(async repo => {
      await writeFile(join(repo, "Dockerfile"), "FROM scratch");
      await deploymentReport(repo, "apply");
      const github = (args: string[]) => args[0] === "repo" ? { nameWithOwner: "acme/app" }
        : args[1]!.endsWith("variables") ? [{ variables: [] }]
        : [{ secrets: ["DOKKU_HOST", "DOKKU_APP", "DOKKU_HOST_KEY", "DOKKU_SSH_PRIVATE_KEY"].map(name => ({ name })) }];
      expect(await deploymentReport(repo, "inspect", false, github)).toMatchObject({ status: "configured" });
      process.env.DOKKU_HOST = "expected.example.com";
      const report = await deploymentReport(repo, "inspect", false, github);
      expect(report.status).toBe("needs-attention");
      expect(report.checks.find(check => check.id === "dokku_host")?.details).toContain("cannot be compared");
    });
  } finally {
    if (previousHost === undefined) delete process.env.DOKKU_HOST; else process.env.DOKKU_HOST = previousHost;
    if (previousApp === undefined) delete process.env.DOKKU_APP; else process.env.DOKKU_APP = previousApp;
  }
});

test("a complete repository setup does not require organization access for the default user", async () => {
  await withTempRepo(async repo => {
    await writeFile(join(repo, "Dockerfile"), "FROM scratch");
    await deploymentReport(repo, "apply");
    const github = (args: string[]) => {
      if (args[0] === "repo") return { nameWithOwner: "acme/app" };
      if (args[1]!.includes("organization-")) throw new Error("Forbidden");
      return args[1]!.endsWith("variables") ? [{ variables: ["DOKKU_HOST", "DOKKU_APP", "DOKKU_HOST_KEY"].map(name => ({ name, value: process.env[name] || "configured" })) }]
        : [{ secrets: [{ name: "DOKKU_SSH_PRIVATE_KEY" }] }];
    };
    expect(await deploymentReport(repo, "inspect", false, github)).toMatchObject({ status: "configured" });
  });
});

test("legacy inspection treats organization HTTP 404 stderr as no inherited settings", async () => {
  await withTempRepo(async repo => {
    await deploymentReport(repo, "apply");
    const github = (args: string[]) => {
      if (args[0] === "repo") return { nameWithOwner: "acme/app" };
      if (args[1]!.includes("organization-")) throw { stderr: "HTTP 404: Not Found" };
      return args[1]!.endsWith("variables") ? [{ variables: [] }] : [{ secrets: [] }];
    };
    const report = await deploymentReport(repo, "inspect", false, github);
    expect(report.status).toBe("needs-attention");
    expect(report.checks.some(check => check.id === "github_access")).toBe(false);
  });
});

test("image workflow is selected and plans explain image prerequisites when a Dockerfile is present", async () => {
  await withTempRepo(async repo => {
    await writeFile(join(repo, "Dockerfile"), "FROM scratch");
    await deploymentReport(repo, "apply");
    const deploy = await readFile(join(repo, ".github/workflows/deploy.yml"), "utf8");
    expect(deploy).toContain("git:from-image");
    expect(deploy).not.toContain("git push --force dokku");

    const plan = await deploymentReport(repo, "plan");
    expect(plan.checks.find(check => check.id === "deploy_workflow_dokku")?.status).toBe("pass");
    const strategy = plan.checks.find(check => check.id === "dokku_deploy_strategy");
    expect(strategy?.status).toBe("pass");
    expect(strategy?.details).toContain("Image deploy selected");
    expect(strategy?.details).toContain("Dockerfile is present at the repository root");
    const check = plan.checks.find(check => check.id === "dokku_image");
    expect(check?.status).toBe("pass");
    for (const detail of ["DOKKU_IMAGE", "DOKKU_DOCKERFILE", "registry:login", "read:packages", "packages: write", "0.24+", "0.25+"]) {
      expect(check?.details).toContain(detail);
    }
  });
});

test("git-push workflow is selected and no image prerequisites are reported without a Dockerfile", async () => {
  await withTempRepo(async repo => {
    await deploymentReport(repo, "apply");
    const deploy = await readFile(join(repo, ".github/workflows/deploy.yml"), "utf8");
    expect(deploy).toContain("git push --force dokku HEAD:master");
    expect(deploy).not.toContain("git:from-image");

    const plan = await deploymentReport(repo, "plan");
    expect(plan.checks.find(check => check.id === "deploy_workflow_dokku")?.status).toBe("pass");
    const strategy = plan.checks.find(check => check.id === "dokku_deploy_strategy");
    expect(strategy?.status).toBe("pass");
    expect(strategy?.details).toContain("Git-push deploy selected");
    expect(strategy?.details).toContain("source push");
    expect(strategy?.details).toContain("Add a Dockerfile or set DOKKU_DOCKERFILE");
    expect(plan.checks.some(check => check.id === "dokku_image")).toBe(false);

    const github = (args: string[]) => args[0] === "repo" ? { nameWithOwner: "acme/app" }
      : args[1]!.endsWith("variables") ? [{ variables: [] }] : [{ secrets: [] }];
    const inspection = await deploymentReport(repo, "inspect", false, github);
    expect(inspection.checks.find(candidate => candidate.id === "dokku_deploy_strategy")?.details).toContain("Git-push deploy selected");
    expect(inspection.checks.some(candidate => candidate.id === "dokku_image")).toBe(false);
  });
});

test("DOKKU_DOCKERFILE override selects the image workflow without a root Dockerfile", async () => {
  const previous = process.env.DOKKU_DOCKERFILE;
  process.env.DOKKU_DOCKERFILE = "docker/Dockerfile";
  try {
    await withTempRepo(async repo => {
      await deploymentReport(repo, "apply");
      const deploy = await readFile(join(repo, ".github/workflows/deploy.yml"), "utf8");
      expect(deploy).toContain("git:from-image");
      expect(deploy).not.toContain("git push --force dokku");

      const plan = await deploymentReport(repo, "plan");
      const strategy = plan.checks.find(check => check.id === "dokku_deploy_strategy");
      expect(strategy?.details).toContain("Image deploy selected");
      expect(strategy?.details).toContain("DOKKU_DOCKERFILE is configured as docker/Dockerfile");
      expect(plan.checks.find(check => check.id === "dokku_image")?.status).toBe("pass");
    });
  } finally {
    if (previous === undefined) delete process.env.DOKKU_DOCKERFILE;
    else process.env.DOKKU_DOCKERFILE = previous;
  }
});
