// @ts-check
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const MAX_FILE_LINES = 1_000;
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|astro)$/i;

/** @param {string} content */
export function countLines(content) {
  if (!content) return 0;
  const lines = content.split(/\r\n|\n|\r/);
  return lines.length - (lines.at(-1) === "" ? 1 : 0);
}

/** @param {string} repoPath */
export async function checkFileLines(repoPath) {
  const output = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: repoPath,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  const paths = [...new Set(output.split("\0").filter((path) => SOURCE_FILE.test(path)))].sort();
  /** @type {Array<{ path: string; lines: number }>} */
  const violations = [];
  let checkedFiles = 0;

  for (const path of paths) {
    let content;
    try {
      content = await readFile(join(repoPath, path), "utf8");
    } catch (error) {
      // Git's index can still include a file deleted in the working tree.
      if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") continue;
      throw error;
    }
    checkedFiles += 1;
    const lines = countLines(content);
    if (lines > MAX_FILE_LINES) violations.push({ path, lines });
  }

  return { checkedFiles, violations };
}

/** @param {string} repoPath */
export async function runFileLineCheck(repoPath) {
  try {
    const { checkedFiles, violations } = await checkFileLines(repoPath);
    for (const { path, lines } of violations) {
      console.error(`${path}: ${lines} lines exceeds the ${MAX_FILE_LINES}-line maximum. Split the file by responsibility.`);
    }
    if (violations.length) {
      process.exitCode = 1;
    } else {
      console.log(`File line limit passed: ${checkedFiles} source files checked (maximum ${MAX_FILE_LINES} lines each).`);
    }
  } catch (error) {
    console.error(`File line check failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
