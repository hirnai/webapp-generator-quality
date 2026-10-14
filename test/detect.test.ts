import { mkdir, writeFile } from "node:fs/promises";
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

  test("does not treat plain CI workflows as deployment workflows", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "ci.yml"), "name: CI\n", "utf8");

      const detected = await detectRepo(repoPath);

      expect(detected.hasGitHubActionsWorkflows).toBe(true);
      expect(detected.deploymentWorkflows).toEqual([]);
    });
  });

  test("detects the checked-out git branch as the default branch for workflow generation", async () => {
    await withTempRepo(async (repoPath) => {
      spawnSync("git", ["init", "-b", "trunk"], { cwd: repoPath });

      const detected = await detectRepo(repoPath);

      expect(detected.defaultBranch).toBe("trunk");
    });
  });
});
