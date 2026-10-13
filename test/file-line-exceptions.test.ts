import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { checkFileLines } from "../scripts/check-file-lines";
import { renderFileLinesWorkflow } from "../src/file-lines-workflow";
import { withTempRepo } from "./helpers";

const issue = "https://github.com/owner/repo/issues/123";
const marker = `file-lines-exception: max=1002 issue=${issue}`;

test("generated Node guard accepts tracked TS/Vue exceptions and rejects growth, stale and invalid comments", async () => {
  await withTempRepo(async (repo) => {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const workflow = Bun.YAML.parse(renderFileLinesWorkflow()) as any;
    const command = workflow.jobs["file-lines"].steps.find((s: any) => s.run).run;
    const run = () => Bun.spawnSync(["bash", "-e", "-c", command], { cwd: repo });
    for (const [name, header] of [["large.ts", `// ${marker}`], ["Large.vue", `<!-- ${marker} -->`]]) {
      await writeFile(join(repo, name!), header + "\r\n" + "// line\r\n".repeat(1001));
    }
    expect(run().exitCode).toBe(0);
    expect((await checkFileLines(repo)).exceptions).toHaveLength(2);
    expect(run().stdout.toString()).toContain(issue);
    const path = join(repo, "large.ts");
    await writeFile(path, `// ${marker}\n` + "// line\n".repeat(1002));
    expect(run().exitCode).toBe(1);
    expect(run().stderr.toString()).toContain("exception maximum of 1002");
    await writeFile(path, `// ${marker}\n` + "// line\n".repeat(999));
    expect(run().exitCode).toBe(1);
    expect(run().stderr.toString()).toContain("stale");
    for (const invalid of [marker.replace(issue, "https://example.com/issues/1"), marker.replace("1002", "1000"), marker.replace("1002", "9007199254740992"), "file-lines-exception: max=1002", marker + " extra"]) {
      await writeFile(path, `// ${invalid}\n` + "// line\n".repeat(1001));
      expect(run().exitCode).toBe(1);
      expect(run().stderr.toString()).toContain("Invalid file-lines-exception");
    }
    await writeFile(path, `// normal header\n// ${marker}\n` + "// line\n".repeat(1000));
    expect(run().exitCode).toBe(1);
    await writeFile(path, `#!/usr/bin/env bun\n// ${marker}\n` + "// line\n".repeat(1000));
    expect(run().exitCode).toBe(0);
    await writeFile(path, "// See README for file-lines-exception: syntax\nexport const x = 1;\n");
    expect(run().exitCode).toBe(0);
    await writeFile(path, "// line\n".repeat(1000));
    expect(run().exitCode).toBe(0);
  });
});
