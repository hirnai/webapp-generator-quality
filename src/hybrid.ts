import { resolve } from "node:path";
import { GitHubClient, isRecord } from "./github-client";

type Runner = (args: string[], cwd: string) => Promise<string>;

/** Optional remote evidence; local quality checks remain usable without GitHub access. */
export async function inspectHybridPrerequisite(repoPath: string, githubClient?: GitHubClient | Runner) {
  try {
    const cwd = resolve(repoPath);
    const client = typeof githubClient === "function"
      ? new GitHubClient({ cwd, executor: async request => {
          try { return { stdout: await githubClient([request.command, ...request.args], request.cwd), stderr: "", exitCode: 0 }; }
          catch (error) { return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 1 }; }
        } })
      : githubClient ?? new GitHubClient({ cwd });
    const metadata = await client.json(["repo", "view", "--json", "nameWithOwner,defaultBranchRef"], "repository metadata", isRecord);
    const fullName = metadata.nameWithOwner;
    const defaultBranch = isRecord(metadata.defaultBranchRef) ? metadata.defaultBranchRef.name : undefined;
    if (typeof fullName !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(fullName) || typeof defaultBranch !== "string" || !defaultBranch) return {};
    const commit = await client.apiJson([`repos/${fullName}/commits/${encodeURIComponent(defaultBranch)}`], "default branch commit", isRecord);
    const sha = commit.sha;
    if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) return {};
    // Pin the workflow read to the exact default-branch commit being attested.
    const file = await client.apiJson([`repos/${fullName}/contents/.github/workflows/claude.yml?ref=${sha}`], "Claude workflow", isRecord);
    if (file.encoding !== "base64" || typeof file.content !== "string") return {};
    const workflow = Buffer.from(file.content, "base64").toString("utf8");
    // Existing, user-maintained Claude workflows are valid prerequisites too.
    // The ownership marker controls whether Apply may rewrite a workflow; it
    // must not prevent Check from recognizing a working integration.
    if (!/^\s*-?\s*uses:\s*anthropics\/claude-code-action@/m.test(workflow)
      || !/^\s*claude_code_oauth_token:\s*\$\{\{\s*secrets\.CLAUDE_CODE_OAUTH_TOKEN\s*\}\}/m.test(workflow)) return {};
    // Only retrieve metadata, never a credential value. Missing permission fails closed.
    const secret = await client.apiJson([`repos/${fullName}/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN`], "secret metadata", isRecord);
    if (secret.name !== "CLAUDE_CODE_OAUTH_TOKEN") return {};
    const revision = (await client.command("git", ["rev-parse", "HEAD"], { cwd: resolve(import.meta.dir, ".."), operation: "git revision inspection" })).stdout.trim();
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
