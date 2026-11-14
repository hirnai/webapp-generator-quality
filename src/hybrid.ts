import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { GitHubClient, isRecord } from "./github-client";

type Runner = (args: string[], cwd: string) => Promise<string>;
type QualityCommand = "inspect" | "plan" | "apply";

export const shouldAttachHybridPrerequisite = (input: {
  command: QualityCommand
  dryRun: boolean
  report: unknown
}) => {
  if (input.command === "inspect") return true;
  if (input.command !== "apply" || input.dryRun || !isRecord(input.report)) return false;
  const planned = input.report.plannedFileChanges;
  const applied = input.report.appliedFileChanges;
  if (!Array.isArray(planned) || !Array.isArray(applied)) return false;
  // applyRepo includes preserve/unchanged rows even when it writes no files.
  // Only those rows count as a no-op; manual, skipped, failed, and unattempted
  // actions must not produce setup evidence.
  return planned.every((change) => isRecord(change)
      && change.action === "preserve" && change.status === "skipped")
    && applied.every((change) => isRecord(change)
      && change.action === "preserve" && change.status === "unchanged");
};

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
    const document = parseYaml(workflow);
    if (!isRecord(document)) return {};
    const events = document.on;
    const supportsIssueComments = Array.isArray(events)
      ? events.includes("issue_comment")
      : typeof events === "string"
        ? events.trim() === "issue_comment"
        : isRecord(events) && Object.hasOwn(events, "issue_comment");
    const jobs = isRecord(document.jobs) ? Object.values(document.jobs) : [];
    const hasClaudeAction = jobs.some((job) => isRecord(job)
      && job.if !== false
      && !(typeof job.if === "string" && job.if.trim().toLowerCase() === "false")
      && Array.isArray(job.steps)
      && job.steps.some((step) => isRecord(step)
        && typeof step.uses === "string"
        && /^anthropics\/claude-code-action@/.test(step.uses)
        && isRecord(step.with)
        && /^\$\{\{\s*secrets\.CLAUDE_CODE_OAUTH_TOKEN\s*\}\}$/.test(String(step.with.claude_code_oauth_token ?? ""))));
    // This verifies the issue-comment route and action/secret wiring. The
    // ownership marker remains relevant only to whether Apply may rewrite it;
    // expression-based job conditions are not evaluated here.
    if (!supportsIssueComments || !hasClaudeAction) return {};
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
