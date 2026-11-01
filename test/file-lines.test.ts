import { execFileSync } from "node:child_process";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { checkFileLines, countLines, MAX_FILE_LINES } from "../scripts/check-file-lines";
import { withTempRepo } from "./helpers";

describe("source file line limit", () => {
  test("counts empty files and exact boundaries with or without final newlines", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("\n")).toBe(1);
    for (const newline of ["\n", "\r\n"]) {
      for (const lineCount of [MAX_FILE_LINES, MAX_FILE_LINES + 1]) {
        const content = Array.from({ length: lineCount }, () => "// line").join(newline);
        expect(countLines(content)).toBe(lineCount);
        expect(countLines(content + newline)).toBe(lineCount);
      }
    }
  });

  test("checks tracked and new source files, skips ignored/non-source/deleted files", async () => {
    await withTempRepo(async (repoPath) => {
      execFileSync("git", ["init", "-q"], { cwd: repoPath });
      await mkdir(join(repoPath, "future"));
      await writeFile(join(repoPath, ".gitignore"), "ignored.ts\n");
      await writeFile(join(repoPath, "tracked.ts"), "// line\n".repeat(1_001));
      await writeFile(join(repoPath, "deleted.ts"), "// removed\n");
      execFileSync("git", ["add", "tracked.ts", "deleted.ts"], { cwd: repoPath });
      await rm(join(repoPath, "deleted.ts"));
      await writeFile(join(repoPath, "future", "new file.tsx"), "// line\r\n".repeat(1_001));
      await writeFile(join(repoPath, "boundary.mjs"), "// line\n".repeat(1_000));
      await writeFile(join(repoPath, "ignored.ts"), "// line\n".repeat(1_001));
      await writeFile(join(repoPath, "README.md"), "text\n".repeat(1_001));

      expect(await checkFileLines(repoPath)).toEqual({
        checkedFiles: 3,
        exceptions: [],
        excludedFiles: [],
        violations: [
          { path: "future/new file.tsx", lines: 1_001 },
          { path: "tracked.ts", lines: 1_001 },
        ],
      });
    });
  });

  test("CLI fails with the offending path/count and passes after reducing to 1,000 lines", async () => {
    await withTempRepo(async (repoPath) => {
      execFileSync("git", ["init", "-q"], { cwd: repoPath });
      await mkdir(join(repoPath, "scripts"));
      const scriptPath = join(repoPath, "scripts", "check-file-lines.ts");
      await copyFile(new URL("../scripts/check-file-lines.ts", import.meta.url), scriptPath);
      await copyFile(new URL("../scripts/file-lines.mjs", import.meta.url), join(repoPath, "scripts", "file-lines.mjs"));
      const sourcePath = join(repoPath, "large.ts");
      await writeFile(sourcePath, "// line\n".repeat(1_001));
      const run = () => Bun.spawnSync([process.execPath, scriptPath], { cwd: repoPath });

      const failed = run();
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr.toString()).toContain("large.ts: 1001 lines exceeds the 1000-line maximum");

      await writeFile(sourcePath, "// line\n".repeat(1_000));
      const passed = run();
      expect(passed.exitCode).toBe(0);
      expect(passed.stdout.toString()).toContain("File line limit passed: 3 source files checked");
    });
  });

  test("checks Rust files case-insensitively at the 1,000-line boundary", async () => {
    await withTempRepo(async (repoPath) => {
      execFileSync("git", ["init", "-q"], { cwd: repoPath });
      const oversized = join(repoPath, "oversized.rs");
      const boundary = join(repoPath, "boundary.RS");
      await writeFile(oversized, "// line\n".repeat(1_001));
      await writeFile(boundary, "// line\n".repeat(1_000));

      expect(await checkFileLines(repoPath)).toEqual({
        checkedFiles: 2,
        exceptions: [],
        excludedFiles: [],
        violations: [{ path: "oversized.rs", lines: 1_001 }],
      });

      await writeFile(oversized, "// line\n".repeat(1_000));
      expect(await checkFileLines(repoPath)).toEqual({
        checkedFiles: 2,
        exceptions: [],
        excludedFiles: [],
        violations: [],
      });
    });
  });
});
