import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { applyRepo } from "../src/apply";
import { exists } from "../src/fs";
import { withTempRepo, writeJson } from "./helpers";

describe("applyRepo", () => {
  test("dry-run reports changes without writing files", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { lint: "eslint ." },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const report = await applyRepo(repoPath, "minimal", true);

      expect(report.appliedFileChanges.filter((change) => change.status === "planned")).toHaveLength(4);
      expect(await exists(join(repoPath, ".github", "workflows", "ci.yml"))).toBe(false);
    });
  });

  test("apply creates missing files and is idempotent", async () => {
    await withTempRepo(async (repoPath) => {
      await writeJson(join(repoPath, "package.json"), {
        packageManager: "bun@1.3.6",
        scripts: { lint: "eslint .", build: "nuxt build" },
        dependencies: { nuxt: "^4.0.0" },
      });
      await writeFile(join(repoPath, "bun.lock"), "", "utf8");

      const first = await applyRepo(repoPath, "standard", false);
      const second = await applyRepo(repoPath, "standard", false);
      const ci = await readFile(join(repoPath, ".github", "workflows", "ci.yml"), "utf8");

      expect(first.appliedFileChanges.some((change) => change.status === "applied")).toBe(true);
      expect(second.appliedFileChanges.every((change) => change.status === "unchanged")).toBe(true);
      expect(ci).toContain("run: bun install --frozen-lockfile");
      expect(ci).toContain("run: bun run lint");
      expect(ci).toContain("run: bun run build");
      expect(ci).not.toContain("run: bun run test");
    });
  });

  test("preserves existing files", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      await writeFile(join(repoPath, ".github", "workflows", "ci.yml"), "name: Custom\n", "utf8");
      await writeJson(join(repoPath, "package.json"), { scripts: { test: "bun test" } });

      await applyRepo(repoPath, "minimal", false);

      expect(await readFile(join(repoPath, ".github", "workflows", "ci.yml"), "utf8")).toBe("name: Custom\n");
    });
  });
});
