import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { renderDokkuDeployWorkflow } from "../src/templates";
import type { DetectedStack } from "../src/types";

const host = "dokku.example.com";
const pinnedKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestPinnedDeploymentHostKey";
const otherKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherDeploymentHostKey";
const detected: DetectedStack = {
  packageManager: "bun",
  packageManagerSource: "bun.lock",
  defaultBranch: "main",
  scripts: ["test"],
  hasPackageJson: true,
  hasDockerfile: false,
  hasGitHubActionsWorkflows: true,
  deploymentWorkflows: ["deploy.yml"],
  frameworks: [],
};
const temporaryDirectories: string[] = [];

type WorkflowStep = { name?: string; run?: string; env?: Record<string, string> };
type Workflow = { jobs?: { deploy?: { env?: Record<string, string>; steps?: WorkflowStep[] } } };

function workflow(): Workflow {
  return parse(renderDokkuDeployWorkflow(detected)) as Workflow;
}

function deployStep(name: string): WorkflowStep {
  const step = workflow().jobs?.deploy?.steps?.find(candidate => candidate.name === name);
  if (!step) throw new Error(`Missing workflow step: ${name}`);
  return step;
}

function hostKeyScript(): string {
  const run = deployStep("Verify Dokku host key").run;
  if (!run) throw new Error("Missing host key verification script");
  return run;
}

function fixture(scanOutput: string): string {
  const directory = mkdtempSync(join(tmpdir(), "deployment-host-key-"));
  temporaryDirectories.push(directory);
  const binary = join(directory, "ssh-keyscan");
  writeFileSync(binary, `#!/bin/sh\ncat <<'EOF'\n${scanOutput}EOF\n`);
  chmodSync(binary, 0o755);
  return directory;
}

function run(directory: string, options: { hostKey?: string; omitHostKey?: boolean } = {}): { status: number; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${directory}:${process.env.PATH}`,
    HOME: directory,
    DOKKU_HOST: host,
  };
  delete env.DOKKU_HOST_KEY;
  if (!options.omitHostKey) env.DOKKU_HOST_KEY = options.hostKey ?? `${host} ${pinnedKey}`;
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", hostKeyScript()], { env, encoding: "utf8" });
  return { status: result.status ?? 1, stderr: result.stderr ?? "" };
}

afterEach(() => {
  while (temporaryDirectories.length) rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
});

describe("generated Dokku host key verification", () => {
  test("requires pinned trust configuration and passes values through environment variables", () => {
    const deploy = workflow().jobs?.deploy;
    const rendered = renderDokkuDeployWorkflow(detected);

    expect(deploy?.env?.DOKKU_HOST_KEY).toBe("${{ vars.DOKKU_HOST_KEY || secrets.DOKKU_HOST_KEY }}");
    expect(deployStep("Validate deploy configuration").run).toContain('test -n "$DOKKU_HOST_KEY"');
    expect(deployStep("Configure SSH").env?.DOKKU_SSH_PRIVATE_KEY).toBe("${{ secrets.DOKKU_SSH_PRIVATE_KEY }}");
    expect(deployStep("Configure SSH").run).toContain('printf \'%s\\n\' "$DOKKU_SSH_PRIVATE_KEY"');
    expect(deployStep("Configure SSH").run).not.toContain("${{ secrets.DOKKU_SSH_PRIVATE_KEY }}");
    expect(deployStep("Verify Dokku host key").run).toContain("does not match the pinned DOKKU_HOST_KEY");
    expect(rendered).not.toContain('ssh-keyscan -H "$DOKKU_HOST" >> ~/.ssh/known_hosts');
  });

  test("generated deploy steps are valid shell", () => {
    for (const step of workflow().jobs?.deploy?.steps ?? []) {
      if (step.run) execFileSync("bash", ["-n", "-c", step.run]);
    }
  });

  test("accepts a matching trusted host key and writes only the pinned key", () => {
    const directory = fixture(`${host} ${pinnedKey}\n${host} ${otherKey}\n`);
    const result = run(directory);

    expect(result.status).toBe(0);
    const knownHosts = join(directory, ".ssh", "known_hosts");
    expect(existsSync(knownHosts)).toBe(true);
    const content = readFileSync(knownHosts, "utf8");
    expect(content).toContain(`${host} ${pinnedKey}`);
    expect(content).not.toContain(otherKey);
  });

  test("rejects a mismatched trusted host key before deployment", () => {
    const directory = fixture(`${host} ${otherKey}\n`);
    const result = run(directory);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not match the pinned DOKKU_HOST_KEY");
    expect(existsSync(join(directory, ".ssh", "known_hosts"))).toBe(false);
  });

  test("rejects missing trust configuration", () => {
    const directory = fixture(`${host} ${pinnedKey}\n`);
    const result = run(directory, { omitHostKey: true });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("DOKKU_HOST_KEY is required");
  });

  test("rejects an invalid or empty pinned key", () => {
    const directory = fixture(`${host} ${pinnedKey}\n`);
    const result = run(directory, { hostKey: "not-a-host-key" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("does not contain a valid SSH host key");
  });

  test("rejects an unavailable scanned host key instead of trusting it", () => {
    const directory = fixture("");
    const result = run(directory);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Could not retrieve an SSH host key");
  });
});

test("only the build job can publish the checked-out image to GHCR", () => {
  const yaml = renderDokkuDeployWorkflow(detected);
  const { jobs, permissions } = parse(yaml);
  expect(permissions).toEqual({ contents: "read" });
  expect(jobs.build.permissions).toEqual({ contents: "read", packages: "write" });
  expect(jobs.deploy.permissions).toEqual({ contents: "read" });
  expect(jobs.deploy.needs).toBe("build");
  expect(jobs.build.outputs.digest).toBe("${{ steps.publish.outputs.digest }}");
  expect(jobs.build["runs-on"]).toBe(jobs.deploy["runs-on"]);
  for (const fragment of ["ghcr.io/${GITHUB_REPOSITORY,,}", "vars.DOKKU_IMAGE", "vars.DOKKU_DOCKERFILE || 'Dockerfile'",
    "secrets.GITHUB_TOKEN", "sha-$(git rev-parse HEAD)", "docker/build-push-action", "push: true",
    'git:from-image "$DOKKU_APP" "$IMAGE@$DIGEST"', "git:report", "--git-source-image"]) {
    expect(yaml).toContain(fragment);
  }
});

test("verification rejects another image or digest and failed reports", () => {
  const run = deployStep("Verify deployed image digest").run!;
  const image = "ghcr.io/example/app";
  const digest = "sha256:" + "a".repeat(64);
  const verify = (report: string, status = 0) => spawnSync("bash", ["-ec",
    'ssh() { echo "$REPORT"; return "$STATUS"; }\n' + run,
  ], { env: { IMAGE: image, DIGEST: digest, REPORT: report, STATUS: String(status) } }).status;
  expect(verify(image + "@" + digest)).toBe(0);
  expect(verify(image + "@sha256:" + "b".repeat(64))).toBe(1);
  expect(verify(image + "-other@" + digest)).toBe(1);
  expect(verify(image + "@" + digest, 2)).toBe(2);
});
