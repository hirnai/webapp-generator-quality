import { resolve } from "node:path";

type Runner = (args: string[], cwd: string) => Promise<string>;
const run: Runner = async (args, cwd) => {
  const child = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const timer = setTimeout(() => child.kill(), 15_000);
  try {
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0) throw new Error("Inspection unavailable");
    return stdout.trim();
  } finally { clearTimeout(timer); }
};

/** Optional remote evidence; local quality checks remain usable without GitHub access. */
export async function inspectHybridPrerequisite(repoPath: string, runner: Runner = run) {
  try {
    const cwd = resolve(repoPath);
    const metadata = JSON.parse(await runner(["gh", "repo", "view", "--json", "nameWithOwner,defaultBranchRef"], cwd));
    const fullName = metadata.nameWithOwner;
    const defaultBranch = metadata.defaultBranchRef?.name;
    if (typeof fullName !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(fullName) || typeof defaultBranch !== "string" || !defaultBranch) return {};
    const commit = JSON.parse(await runner(["gh", "api", `repos/${fullName}/commits/${encodeURIComponent(defaultBranch)}`], cwd));
    const sha = commit.sha;
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) return {};
    // Pin the workflow read to the exact default-branch commit being attested.
    const file = JSON.parse(await runner(["gh", "api", `repos/${fullName}/contents/.github/workflows/claude.yml?ref=${sha}`], cwd));
    if (file.encoding !== "base64" || typeof file.content !== "string") return {};
    const workflow = Buffer.from(file.content, "base64").toString("utf8");
    if (!workflow.includes("Managed by webapp-generator quality")
      || !/^\s*-?\s*uses:\s*anthropics\/claude-code-action@/m.test(workflow)
      || !/^\s*claude_code_oauth_token:\s*\$\{\{\s*secrets\.CLAUDE_CODE_OAUTH_TOKEN\s*\}\}/m.test(workflow)) return {};
    // Only retrieve metadata, never a credential value. Missing permission fails closed.
    const secret = JSON.parse(await runner(["gh", "api", `repos/${fullName}/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN`], cwd));
    if (secret.name !== "CLAUDE_CODE_OAUTH_TOKEN") return {};
    const revision = await runner(["git", "rev-parse", "HEAD"], resolve(import.meta.dir, ".."));
    if (!/^[a-f0-9]{40}$/.test(revision)) return {};
    return {
      repository: { fullName, defaultBranch, defaultBranchSha: sha },
      qualityPrerequisite: {
        version: 1, repositoryFullName: fullName, checkedAt: new Date().toISOString(),
        qualityToolRevision: revision, defaultBranchSha: sha,
        managedWorkflow: { path: ".github/workflows/claude.yml", status: "pass" },
        authentication: { secretName: "CLAUDE_CODE_OAUTH_TOKEN", status: "pass" },
      },
    };
  } catch { return {}; }
}
