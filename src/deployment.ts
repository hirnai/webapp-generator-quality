import { resolve } from "node:path";
import { applyRepo } from "./apply";
import { planRepo } from "./plan";
import { dokkuDeployStrategy } from "./templates";
import type { QualityReport } from "./types";
import { GitHubClient, GitHubClientError, isRecord } from "./github-client";

type GithubJson = (args: string[]) => unknown;
type NamedSetting = { name: string; value?: string };
export type DeploymentReport = QualityReport & { status?: "configured" | "needs-attention" | "unknown" };

/** Deployment-only tooling deliberately leaves quality files and GitHub policy alone. */
export async function deploymentReport(repoPath: string, action: "inspect" | "plan" | "apply", dryRun = false, githubClient?: GitHubClient | GithubJson): Promise<DeploymentReport> {
  if (action === "apply") {
    const report = await applyRepo(repoPath, "standard", dryRun, "dokku", { deploymentOnly: true });
    const blocked = report.appliedFileChanges.some(change => change.action === "manual" || ["skipped", "failed", "unattempted"].includes(change.status));
    if (blocked) throw new Error("Deployment workflow could not be updated safely. Inspect the existing deploy workflow before retrying.");
    return report;
  }
  const report = await planRepo(repoPath, { profile: "standard", deployTarget: "dokku", deploymentOnly: true, includeContent: action === "plan" });
  if (action === "plan") return report;
  const checks = [...report.checks];
  try {
    const gh = typeof githubClient === "function"
      ? new GitHubClient({ cwd: resolve(repoPath), executor: async request => {
          try { return { stdout: JSON.stringify(githubClient(request.args)), stderr: "", exitCode: 0 }; }
          catch (error) { return { stdout: "", stderr: errorDetail(error), exitCode: 1 }; }
        } })
      : githubClient ?? new GitHubClient({ cwd: resolve(repoPath) });
    const metadata = await gh.json(["repo", "view", "--json", "nameWithOwner"], "repository metadata", isRecord);
    const repository = metadata.nameWithOwner;
    if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Invalid repository");
    const fetchSettings = async (key: "variables" | "secrets", organization = false) => {
      try {
        return await gh.apiPages(`repos/${repository}/actions/${organization ? "organization-" : ""}${key}`, key, isNamedSetting);
      } catch (error) {
        // Personal repositories have no inherited organization settings.
        if (organization && error instanceof GitHubClientError && /HTTP 404/.test(error.result?.stderr ?? "")) return [];
        throw error;
      }
    };
    const variables = await fetchSettings("variables");
    const secrets = await fetchSettings("secrets");
    const strategy = dokkuDeployStrategy(report.detected).strategy;
    const names = ["DOKKU_HOST", "DOKKU_APP", "DOKKU_HOST_KEY", "DOKKU_USER"];
    const inheritedNames = names.filter(name => name !== "DOKKU_USER" || (process.env.DOKKU_USER && process.env.DOKKU_USER !== "dokku"));
    if (inheritedNames.some(name => !variables.some(setting => setting.name === name))) variables.push(...await fetchSettings("variables", true));
    if ([...inheritedNames, "DOKKU_SSH_PRIVATE_KEY"].some(name => !variables.some(setting => setting.name === name) && !secrets.some(setting => setting.name === name))) secrets.push(...await fetchSettings("secrets", true));
    for (const name of names) {
      const variable = variables.find(setting => setting.name === name)?.value;
      const secret = secrets.some(setting => setting.name === name);
      const actual = variable || (!secret && name === "DOKKU_USER" ? "dokku" : undefined);
      const expected = process.env[name];
      const opaque = !variable && secret && Boolean(expected);
      const present = Boolean(actual && (!expected || actual === expected)) || (!expected && secret);
      const trust = name === "DOKKU_HOST_KEY";
      checks.push({ id: name.toLowerCase(), title: name, status: present ? "pass" : "warning", details: opaque
        ? `${name} exists as a GitHub secret, but its value cannot be compared with the selected target. Store it as a variable to verify the pinned host key.`
        : present ? (trust ? `${name} pinned SSH host key is configured.` : `${name} is configured.`)
          : (trust ? `${name} is missing or differs from the selected pinned SSH host key; deployment fails before ${strategy === "image" ? "git:from-image" : "git push"}.` : `${name} is missing or differs from the selected deployment target.`) });
    }
    const hasKey = secrets.some(secret => secret.name === "DOKKU_SSH_PRIVATE_KEY");
    checks.push({ id: "dokku_ssh_key", title: "Dokku SSH key", status: hasKey ? "pass" : "missing", details: hasKey ? "SSH secret is configured." : "SSH secret is missing." });
  } catch {
    checks.push({ id: "github_access", title: "GitHub configuration", status: "warning", details: "GitHub CLI/API inspection failed. Verify runner GitHub access and a gh version supporting --paginate --slurp." });
    return { ...report, checks, status: "unknown" };
  }
  return { ...report, checks, status: checks.every(check => check.status === "pass") ? "configured" : "needs-attention" };
}

function isNamedSetting(value: unknown): value is NamedSetting {
  return isRecord(value) && typeof value.name === "string" && (value.value === undefined || typeof value.value === "string");
}

function errorDetail(error: unknown): string {
  if (isRecord(error) && typeof error.stderr === "string") return error.stderr;
  return error instanceof Error ? error.message : String(error);
}
