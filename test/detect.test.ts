import { mkdir, symlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { detectRepo } from "../src/detect";
import { withTempRepo, writeJson } from "./helpers";

describe("detectRepo", () => {
  test("prefers package.json packageManager and detects supported scripts", async () => {
    await withTempRepo(async (repoPath) => {
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "pnpm@10.0.0",
        scripts: {
          check: "pnpm typecheck && pnpm test",
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          build: "vite build",
          deploy: "ignored",
        },
        dependencies: {
          nuxt: "^4.0.0",
        },
      });

      const detected = await detectRepo(repoPath);

      expect(detected.packageManager).toBe("pnpm");
      expect(detected.packageManagerSource).toBe("package.json#packageManager");
      expect(detected.packageManagerVersion).toBe("10.0.0");
      expect(detected.defaultBranch).toBe("main");
      expect(detected.scripts).toEqual(["check", "lint", "typecheck", "build"]);
      expect(detected.frameworks).toEqual(["nuxt"]);
    });
  });

  test("assigns the documented pnpm version to lockfile-only detection", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {});
      await writeFile(join(repoPath, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");

      const detected = await detectRepo(repoPath);

      expect(detected.packageManager).toBe("pnpm");
      expect(detected.packageManagerSource).toBe("pnpm-lock.yaml");
      expect(detected.packageManagerVersion).toBe("10");
      expect(detected.packageManagerVersionError).toBeUndefined();
    });
  });

  test("detects Yarn Classic from its lockfile header", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {});
      await writeFile(join(repoPath, "yarn.lock"), "# yarn lockfile v1\n", "utf8");

      const detected = await detectRepo(repoPath);

      expect(detected.packageManager).toBe("yarn");
      expect(detected.packageManagerVersion).toBe("1");
    });
  });

  test.each([
    "pnpm",
    "pnpm@latest",
    "pnpm@10.x",
    "pnpm@10.0.0@invalid",
    "pnpm@10.01.0",
    "pnpm@10.0.0-a..b",
    "pnpm@10.0.0-01",
  ])("reports unsupported pnpm metadata: %s", async (packageManager) => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), { packageManager });

      const detected = await detectRepo(repoPath);

      expect(detected.packageManager).toBe("pnpm");
      expect(detected.packageManagerVersion).toBeUndefined();
      expect(detected.packageManagerVersionError).toContain("must pin pnpm to an exact version");
    });
  });

  test("detects Dockerfile and GitHub Actions workflows", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {});
      await writeFile(join(repoPath, "Dockerfile"), "FROM node:22\n", "utf8");
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "release.yml"), "name: Release\n", "utf8");
      await writeFile(join(repoPath, ".github", "workflows", "redeploy.yml"), "name: Redeploy\n", "utf8");
      await writeFile(join(repoPath, ".github", "workflows", "cd-prod.yml"), "name: CD Prod\n", "utf8");
      await writeFile(join(repoPath, ".github", "workflows", "staging-release.yml"), "name: Staging Release\n", "utf8");
      await writeFile(join(repoPath, ".github", "workflows", "release-notes.yml"), "name: Release Notes\n", "utf8");
      await writeFile(join(repoPath, ".github", "workflows", "release-drafter.yml"), "name: Release Drafter\n", "utf8");

      const detected = await detectRepo(repoPath);

      expect(detected.hasDockerfile).toBe(true);
      expect(detected.hasGitHubActionsWorkflows).toBe(true);
      expect(detected.deploymentWorkflows).toEqual(["cd-prod.yml", "redeploy.yml", "release.yml", "staging-release.yml"]);
    });
  });

  test("detects an explicit DOKKU_DOCKERFILE override without a root Dockerfile", async () => {
    const previous = process.env.DOKKU_DOCKERFILE;
    process.env.DOKKU_DOCKERFILE = "docker/Dockerfile";
    try {
      await withTempRepo(async (repoPath) => {
        await writeJson(join(repoPath, "package.json"), {});

        const detected = await detectRepo(repoPath);

        expect(detected.hasDockerfile).toBe(false);
        expect(detected.dokkuDockerfile).toBe("docker/Dockerfile");
      });
    } finally {
      if (previous === undefined) delete process.env.DOKKU_DOCKERFILE;
      else process.env.DOKKU_DOCKERFILE = previous;
    }
  });

  test("does not treat plain CI workflows as deployment workflows", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

      const detected = await detectRepo(repoPath);

      expect(detected.hasGitHubActionsWorkflows).toBe(true);
      expect(detected.deploymentWorkflows).toEqual([]);
    });
  });

  test("falls back to the checked-out branch when the repository has no remote", async () => {
    await withTempRepo(async (repoPath) => {
      spawnSync("git", ["init", "-b", "trunk"], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("trunk");
    });
  });

  test("recognizes the repository root when accessed through a symlink", async () => {
    await withTempRepo(async (repoPath) => {
      spawnSync("git", ["init", "-b", "trunk"], { cwd: repoPath });
      const linkedRepoPath = join(repoPath, "linked-root");
      await symlink(".", linkedRepoPath, "dir");

      const detected = await detectRepo(linkedRepoPath);

      expect(detected.defaultBranch).toBe("trunk");
    });
  });

  test("does not inherit the checked-out branch from a parent repository", async () => {
    await withTempRepo(async (parentPath) => {
      spawnSync("git", ["init", "-b", "trunk"], { cwd: parentPath });
      const repoPath = join(parentPath, "plain-subdirectory");
      await mkdir(repoPath);

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("main");
    });
  });

  test("prefers the remote's default branch over the checked-out feature branch", async () => {
    await withTempRepo(async (repoPath) => {
      await initRepoWithRemoteDefault(repoPath, "main");
      spawnSync("git", ["checkout", "-b", "feature/review"], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("main");
    });
  });

  test("resolves a non-main remote default branch", async () => {
    await withTempRepo(async (repoPath) => {
      await initRepoWithRemoteDefault(repoPath, "trunk");
      spawnSync("git", ["checkout", "-b", "feature/review"], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("trunk");
    });
  });

  test("resolves the live remote default when the cached origin HEAD is absent", async () => {
    await withTempRepo(async (repoPath) => {
      await initRepoWithRemoteDefault(repoPath, "main");
      spawnSync("git", ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"], { cwd: repoPath });
      spawnSync("git", ["checkout", "-b", "feature/review"], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("main");
    });
  });

  test("resolves the live remote default when the cached origin HEAD is stale", async () => {
    await withTempRepo(async (repoPath) => {
      const remotePath = await initRepoWithRemoteDefault(repoPath, "main");
      spawnSync("git", ["checkout", "-b", "trunk"], { cwd: repoPath });
      spawnSync("git", ["push", "origin", "trunk"], { cwd: repoPath });
      const changedRemoteHead = spawnSync("git", ["--git-dir", remotePath, "symbolic-ref", "HEAD", "refs/heads/trunk"], {
        encoding: "utf8",
      });
      expect(changedRemoteHead.status).toBe(0);
      const advertisedHead = spawnSync("git", ["ls-remote", "--symref", "origin", "HEAD"], {
        cwd: repoPath,
        encoding: "utf8",
      });
      expect(advertisedHead.status).toBe(0);
      expect(advertisedHead.stdout).toContain("ref: refs/heads/trunk\tHEAD");
      spawnSync("git", ["checkout", "-b", "feature/review"], { cwd: repoPath });
      const cachedHead = spawnSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
        cwd: repoPath,
        encoding: "utf8",
      }).stdout.trim();

      const detected = await detectRepo(repoPath);

      expect(cachedHead).toBe("origin/main");
      expect(detected.defaultBranch).toBe("trunk");
    });
  });

  test("uses the cached remote default when origin is temporarily unavailable", async () => {
    await withTempRepo(async (repoPath) => {
      await initRepoWithRemoteDefault(repoPath, "main");
      spawnSync("git", ["remote", "set-url", "origin", join(repoPath, ".unavailable")], { cwd: repoPath });
      spawnSync("git", ["checkout", "-b", "feature/review"], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("main");
    });
  });

  test("continues local detection when origin does not advertise HEAD", async () => {
    await withTempRepo(async (repoPath) => {
      const remotePath = join(repoPath, ".empty-remote");
      spawnSync("git", ["init", "--bare", remotePath]);
      spawnSync("git", ["init", "-b", "trunk"], { cwd: repoPath });
      spawnSync("git", ["remote", "add", "origin", remotePath], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("trunk");
    });
  });

  test("resolves the remote default branch even when HEAD is detached", async () => {
    await withTempRepo(async (repoPath) => {
      await initRepoWithRemoteDefault(repoPath, "main");
      const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoPath, encoding: "utf8" }).stdout.trim();
      spawnSync("git", ["checkout", sha], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("main");
    });
  });

  test("falls back to main when there is no remote and HEAD is detached", async () => {
    await withTempRepo(async (repoPath) => {
      spawnSync("git", ["init", "-b", "trunk"], { cwd: repoPath });
      await writeFile(join(repoPath, "README.md"), "x", "utf8");
      spawnSync("git", ["add", "."], { cwd: repoPath });
      spawnSync("git", ["-c", "user.email=a@a.com", "-c", "user.name=a", "commit", "-m", "init"], { cwd: repoPath });
      const sha = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoPath, encoding: "utf8" }).stdout.trim();
      spawnSync("git", ["checkout", sha], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("main");
    });
  });
});

async function initRepoWithRemoteDefault(repoPath: string, defaultBranch: string): Promise<string> {
  // Nested under repoPath so withTempRepo's cleanup removes it too.
  const remotePath = join(repoPath, ".remote");
  await mkdir(remotePath, { recursive: true });
  spawnSync("git", ["init", "--bare", "-b", defaultBranch, remotePath]);
  spawnSync("git", ["init", "-b", defaultBranch], { cwd: repoPath });
  await writeFile(join(repoPath, "README.md"), "x", "utf8");
  spawnSync("git", ["add", "README.md"], { cwd: repoPath });
  spawnSync("git", ["-c", "user.email=a@a.com", "-c", "user.name=a", "commit", "-m", "init"], { cwd: repoPath });
  spawnSync("git", ["remote", "add", "origin", remotePath], { cwd: repoPath });
  spawnSync("git", ["push", "origin", defaultBranch], { cwd: repoPath });
  spawnSync("git", ["remote", "set-head", "origin", defaultBranch], { cwd: repoPath });
  return remotePath;
}
