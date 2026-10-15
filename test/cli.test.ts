import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { withTempRepo } from "./helpers";

describe("apply CLI failures", () => {
  test("prints a partial JSON report and exits nonzero", async () => {
    await withTempRepo(async (tempPath) => {
      const binPath = join(tempPath, "bin");
      const ghPath = join(binPath, "gh");
      await mkdir(binPath);
      await writeFile(ghPath, fakeGh, "utf8");
      await chmod(ghPath, 0o755);

      const process = Bun.spawn([
        Bun.which("bun")!,
        join(import.meta.dir, "..", "src", "cli.ts"),
        "github", "apply", "owner/repo", "--profile", "standard", "--json",
      ], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...Bun.env, PATH: `${binPath}${delimiter}${Bun.env.PATH ?? ""}` },
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toBe("");
      const report = JSON.parse(stdout);
      expect(report.applyError).toEqual(expect.objectContaining({
        action: "repo_merge_settings",
        retry: expect.stringContaining("Inspect GitHub before retrying"),
      }));
      expect(report.appliedActions[0]).toEqual(expect.objectContaining({ status: "failed" }));
      const plannedById = new Map(report.plannedActions.map((action: { id: string; status: string }) => [action.id, action]));
      for (const action of report.appliedActions.slice(1)) {
        const planned = plannedById.get(action.id) as { status: string };
        expect(action.status).toBe(planned.status === "planned" ? "unattempted" : planned.status);
      }

      const humanProcess = Bun.spawn([
        Bun.which("bun")!,
        join(import.meta.dir, "..", "src", "cli.ts"),
        "github", "apply", "owner/repo", "--profile", "standard", "--claude-token-env", "--json",
      ], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...Bun.env, PATH: `${binPath}${delimiter}${Bun.env.PATH ?? ""}` },
      });
      const [humanExitCode, humanStdout, humanStderr] = await Promise.all([
        humanProcess.exited,
        new Response(humanProcess.stdout).text(),
        new Response(humanProcess.stderr).text(),
      ]);
      expect(humanExitCode).toBe(1);
      expect(humanStdout).toBe("");
      expect(humanStderr).toContain("Inspect GitHub before retrying");
    });
  });
});

const fakeGh = `#!/usr/bin/env bun
const args = process.argv.slice(2);
const key = args.join(" ");
if (key === "--version") console.log("gh version test");
else if (key === "auth status") process.exit(0);
else if (key === "api repos/owner/repo") console.log(JSON.stringify({
  private: false, default_branch: "main", delete_branch_on_merge: false,
  allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true, allow_auto_merge: true,
}));
else if (key === "secret list --repo owner/repo --json name") console.log('[{"name":"CLAUDE_CODE_OAUTH_TOKEN"}]');
else if (key === "variable list --repo owner/repo --json name,value") console.log("[]");
else if (key === "api repos/owner/repo/branches/main/protection") {
  console.error("HTTP 404");
  process.exit(1);
} else if (args.includes("PATCH")) {
  console.error("HTTP 500: injected mutation failure");
  process.exit(1);
} else {
  console.error("unexpected command: " + key);
  process.exit(1);
}
`;
