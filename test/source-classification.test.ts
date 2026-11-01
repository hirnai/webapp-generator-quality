import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { checkFileLines } from "../scripts/file-lines.mjs";
import { renderFileLinesSteps } from "../src/file-lines-workflow";
import { withTempRepo } from "./helpers";

const xml = '\uFEFF<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE TS>\n<TS version="2.1" language="de_DE">\n'
  + '<message><source>Text</source></message>\n'.repeat(1001) + '</TS>\n';

describe("source classification", () => {
  test("excludes actual Qt XML catalogs but checks authored TypeScript in the same directory", async () => {
    await withTempRepo(async repo => {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      await mkdir(join(repo, "translations"));
      await writeFile(join(repo, "translations/main_de.ts"), xml);
      await writeFile(join(repo, "translations/helpers.ts"), "// authored TypeScript\n".repeat(1001));
      const result = await checkFileLines(repo);
      expect(result.checkedFiles).toBe(1);
      expect(result.excludedFiles).toEqual([{ path: "translations/main_de.ts", reason: "qt-translation" }]);
      expect(result.violations).toEqual([{ path: "translations/helpers.ts", lines: 1001 }]);
    });
  });

  test("honors staged vendor/generated attributes without inferring exclusions from folder or file names", async () => {
    await withTempRepo(async repo => {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      await mkdir(join(repo, "tinygrad_repo"));
      await mkdir(join(repo, "generated"));
      await writeFile(join(repo, "tinygrad_repo/thread.rs"), "// upstream\n".repeat(1001));
      await writeFile(join(repo, "generated/client.ts"), "// generated\n".repeat(1001));
      await writeFile(join(repo, "authored.min.js"), "// authored\n".repeat(1001));
      await writeFile(join(repo, ".gitattributes"), "tinygrad_repo/** linguist-vendored\ngenerated/** linguist-generated=true\n");
      // Unstaged policy does not silently change the enforced file set.
      expect((await checkFileLines(repo)).violations).toHaveLength(3);
      execFileSync("git", ["add", ".gitattributes"], { cwd: repo });
      const result = await checkFileLines(repo);
      expect(result.excludedFiles).toEqual([
        { path: "generated/client.ts", reason: "linguist-generated" },
        { path: "tinygrad_repo/thread.rs", reason: "linguist-vendored" }
      ]);
      expect(result.violations).toEqual([{ path: "authored.min.js", lines: 1001 }]);
      await writeFile(join(repo, ".gitattributes"), "tinygrad_repo/** -linguist-vendored\ngenerated/** linguist-generated=false\n");
      execFileSync("git", ["add", ".gitattributes"], { cwd: repo });
      expect((await checkFileLines(repo)).violations).toHaveLength(3);
    });
  });

  test("the embedded Node guard uses the same classification and retains the source boundary", async () => {
    await withTempRepo(async repo => {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      await writeFile(join(repo, "main_de.ts"), xml);
      await writeFile(join(repo, "main.rs"), "// source\n".repeat(1001));
      const step = renderFileLinesSteps().split("        run: |\n")[1]!.split("\n").map(line => line.slice(10)).join("\n");
      const failure = Bun.spawnSync(["bash", "-e", "-c", step], { cwd: repo });
      expect(failure.exitCode).toBe(1);
      expect(failure.stderr.toString()).toContain("main.rs: 1001 lines");
      expect(failure.stderr.toString()).not.toContain("main_de.ts");
      await writeFile(join(repo, "main.rs"), "// source\n".repeat(1000));
      expect(Bun.spawnSync(["bash", "-e", "-c", step], { cwd: repo }).exitCode).toBe(0);
    });
  });

  test("does not exempt source merely containing an XML sample", async () => {
    await withTempRepo(async repo => {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      await writeFile(join(repo, "sample.ts"), 'const sample = `'+xml+'`;\n');
      expect((await checkFileLines(repo)).violations).toHaveLength(1);
    });
  });
});
