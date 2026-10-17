import { execFileSync } from "node:child_process";
import { applyRepo } from "./apply";
import { planRepo } from "./plan";
import type { QualityReport } from "./types";

type GithubJson = (args: string[]) => unknown;
type NamedSetting = { name: string; value?: string };
export type DeploymentReport = QualityReport & { status?: "configured" | "needs-attention" | "unknown" };
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const settingsFrom = (value: unknown, key: "variables" | "secrets"): NamedSetting[] => {
  if (!Array.isArray(value)) throw new Error("Invalid GitHub response");
  return value.flatMap(page => {
    const settings = record(page)[key];
    if (!Array.isArray(settings) || settings.some(item => typeof record(item).name !== "string")) throw new Error("Invalid GitHub settings response");
    return settings as NamedSetting[];
  });
};

/** Deployment-only tooling deliberately leaves quality files and GitHub policy alone. */
export async function deploymentReport(repoPath: string, action: "inspect" | "plan" | "apply", dryRun = false, githubJson?: GithubJson): Promise<DeploymentReport> {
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
    const gh: GithubJson = githubJson ?? ((args: string[]) => JSON.parse(execFileSync("gh", args, { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })));
    const repository = record(gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner;
    if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Invalid repository");
    const fetchSettings = (key: "variables" | "secrets", organization = false) => {
      try {
        return settingsFrom(gh(["api", `repos/${repository}/actions/${organization ? "organization-" : ""}${key}`, "--paginate", "--slurp"]), key);
      } catch (error) {
        // Personal repositories have no inherited organization settings.
        if (organization && /HTTP 404/.test(String(record(error).stderr ?? ""))) return [];
        throw error;
      }
    };
    const variables = fetchSettings("variables");
    const secrets = fetchSettings("secrets");
    const names = ["DOKKU_HOST", "DOKKU_APP", "DOKKU_USER"];
    const inheritedNames = names.filter(name => name !== "DOKKU_USER" || (process.env.DOKKU_USER && process.env.DOKKU_USER !== "dokku"));
    if (inheritedNames.some(name => !variables.some(setting => setting.name === name))) variables.push(...fetchSettings("variables", true));
    if ([...inheritedNames, "DOKKU_SSH_PRIVATE_KEY"].some(name => !variables.some(setting => setting.name === name) && !secrets.some(setting => setting.name === name))) secrets.push(...fetchSettings("secrets", true));
    for (const name of names) {
      const variable = variables.find(setting => setting.name === name)?.value;
      const secret = secrets.some(setting => setting.name === name);
      const actual = variable || (!secret && name === "DOKKU_USER" ? "dokku" : undefined);
      const expected = process.env[name];
      const opaque = !variable && secret && Boolean(expected);
      const present = Boolean(actual && (!expected || actual === expected)) || (!expected && secret);
      checks.push({ id: name.toLowerCase(), title: name, status: present ? "pass" : "warning", details: opaque
        ? `${name} exists as a GitHub secret, but its value cannot be compared with the selected target. Store it as a variable to verify the target.`
        : present ? `${name} is configured.` : `${name} is missing or differs from the selected deployment target.` });
    }
    const hasKey = secrets.some(secret => secret.name === "DOKKU_SSH_PRIVATE_KEY");
    checks.push({ id: "dokku_ssh_key", title: "Dokku SSH key", status: hasKey ? "pass" : "missing", details: hasKey ? "SSH secret is configured." : "SSH secret is missing." });
  } catch {
    checks.push({ id: "github_access", title: "GitHub configuration", status: "warning", details: "GitHub CLI/API inspection failed. Verify runner GitHub access and a gh version supporting --paginate --slurp." });
    return { ...report, checks, status: "unknown" };
  }
  return { ...report, checks, status: checks.every(check => check.status === "pass") ? "configured" : "needs-attention" };
}
