import { mkdir, writeFile } from "node:fs/promises";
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
      expect(detected.scripts).toEqual(["lint", "typecheck", "build"]);
      expect(detected.frameworks).toEqual(["nuxt"]);
    });
  });

  test("detects Dockerfile and GitHub Actions workflows", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {});
      await writeFile(join(repoPath, "Dockerfile"), "FROM node:22\n", "utf8");
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "release.yml"), "name: Release\n", "utf8");

      const detected = await detectRepo(repoPath);

      expect(detected.hasDockerfile).toBe(true);
      expect(detected.hasGitHubActionsWorkflows).toBe(true);
    });
  });
});
