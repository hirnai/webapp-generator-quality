import { mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import {
  ConcurrentModificationError,
  UnsafeOutputPathError,
  assertNoOutputSymlinks,
  replaceManagedFile,
  writeNewFile,
} from "../src/fs";
import { withTempRepo } from "./helpers";

async function withExternalDir<T>(callback: (externalPath: string) => Promise<T>): Promise<T> {
  const externalPath = await mkdtemp(join(tmpdir(), "quality-external-"));
  try {
    return await callback(externalPath);
  } finally {
    await rm(externalPath, { recursive: true, force: true });
  }
}

describe("assertNoOutputSymlinks", () => {
  test("allows a plain nested path with no symlinks", async () => {
    await withTempRepo(async (repoPath) => {
      await expect(assertNoOutputSymlinks(repoPath, ".github/workflows/ci.yml")).resolves.toBeUndefined();
    });
  });

  test("rejects when an ancestor directory is a symlink", async () => {
    await withTempRepo(async (repoPath) => {
      await withExternalDir(async (externalPath) => {
        await symlink(externalPath, join(repoPath, ".github"), "dir");

        await expect(assertNoOutputSymlinks(repoPath, ".github/workflows/ci.yml")).rejects.toBeInstanceOf(
          UnsafeOutputPathError,
        );
        expect(await readdir(externalPath)).toEqual([]);
      });
    });
  });

  test("rejects a dangling symlink at the final output path", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      const target = join(repoPath, "..", "quality-dangling-target-does-not-exist");
      await symlink(target, join(repoPath, ".github", "workflows", "ci.yml"));

      await expect(assertNoOutputSymlinks(repoPath, ".github/workflows/ci.yml")).rejects.toBeInstanceOf(
        UnsafeOutputPathError,
      );
      expect(await readlink(join(repoPath, ".github", "workflows", "ci.yml"))).toBe(target);
    });
  });
});

describe("writeNewFile", () => {
  test("creates a file that does not yet exist", async () => {
    await withTempRepo(async (repoPath) => {
      await writeNewFile(repoPath, ".github/workflows/ci.yml", "name: CI\n");

      expect(await readFile(join(repoPath, ".github", "workflows", "ci.yml"), "utf8")).toBe("name: CI\n");
    });
  });

  test("leaves a symlinked .github directory and its external target untouched", async () => {
    await withTempRepo(async (repoPath) => {
      await withExternalDir(async (externalPath) => {
        await symlink(externalPath, join(repoPath, ".github"), "dir");

        await expect(writeNewFile(repoPath, ".github/workflows/ci.yml", "name: CI\n")).rejects.toBeInstanceOf(
          UnsafeOutputPathError,
        );
        expect(await readdir(externalPath)).toEqual([]);
      });
    });
  });

  test("leaves a dangling output symlink unchanged", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      const target = join(repoPath, "..", "quality-dangling-target-does-not-exist");
      const linkPath = join(repoPath, ".github", "workflows", "ci.yml");
      await symlink(target, linkPath);

      await expect(writeNewFile(repoPath, ".github/workflows/ci.yml", "name: CI\n")).rejects.toBeInstanceOf(
        UnsafeOutputPathError,
      );
      expect(await readlink(linkPath)).toBe(target);
    });
  });

  test("treats a file created between planning and writing as a conflict and leaves it unchanged", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      const path = join(repoPath, ".github", "workflows", "ci.yml");
      await writeFile(path, "name: Concurrently Created\n", "utf8");

      await expect(writeNewFile(repoPath, ".github/workflows/ci.yml", "name: CI\n")).rejects.toBeInstanceOf(
        ConcurrentModificationError,
      );
      expect(await readFile(path, "utf8")).toBe("name: Concurrently Created\n");
    });
  });
});

describe("replaceManagedFile", () => {
  test("atomically replaces a file whose content matches the expected snapshot", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      const path = join(repoPath, ".github", "workflows", "ci.yml");
      await writeFile(path, "name: Old\n", "utf8");

      await replaceManagedFile(repoPath, ".github/workflows/ci.yml", "name: Old\n", "name: New\n");

      expect(await readFile(path, "utf8")).toBe("name: New\n");
      expect((await readdir(join(repoPath, ".github", "workflows"))).sort()).toEqual(["ci.yml"]);
    });
  });

  test("treats a file edited between planning and writing as a conflict and leaves it unchanged", async () => {
    await withTempRepo(async (repoPath) => {
      await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
      const path = join(repoPath, ".github", "workflows", "ci.yml");
      await writeFile(path, "name: Edited Concurrently\n", "utf8");

      await expect(
        replaceManagedFile(repoPath, ".github/workflows/ci.yml", "name: Old\n", "name: New\n"),
      ).rejects.toBeInstanceOf(ConcurrentModificationError);
      expect(await readFile(path, "utf8")).toBe("name: Edited Concurrently\n");
    });
  });

  test("leaves a symlinked output file and its external target untouched", async () => {
    await withTempRepo(async (repoPath) => {
      await withExternalDir(async (externalPath) => {
        const externalFile = join(externalPath, "ci.yml");
        await writeFile(externalFile, "name: Old\n", "utf8");
        await mkdir(join(repoPath, ".github", "workflows"), { recursive: true });
        await symlink(externalFile, join(repoPath, ".github", "workflows", "ci.yml"));

        await expect(
          replaceManagedFile(repoPath, ".github/workflows/ci.yml", "name: Old\n", "name: New\n"),
        ).rejects.toBeInstanceOf(UnsafeOutputPathError);
        expect(await readFile(externalFile, "utf8")).toBe("name: Old\n");
      });
    });
  });
});
