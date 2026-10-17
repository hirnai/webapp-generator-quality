import { execFileSync } from "node:child_process";
import { applyRepo } from "./apply";
import { planRepo } from "./plan";

/** Deployment-only tooling deliberately leaves quality files and GitHub policy alone. */
export async function deploymentReport(repoPath: string, action: "inspect" | "plan" | "apply", dryRun = false, githubJson?: (args: string[]) => any) {
  if (action === "apply") {
    const report = await applyRepo(repoPath, "standard", dryRun, "dokku", { deploymentOnly: true });
    const blocked = report.appliedFileChanges.some(change => ["manual"].includes(change.action) || ["skipped", "failed", "unattempted"].includes(change.status));
    if (blocked) throw new Error("Deployment workflow could not be updated safely. Inspect the existing deploy workflow before retrying.");
    return report;
  }
  const report = await planRepo(repoPath, { profile: "standard", deployTarget: "dokku", deploymentOnly: true, includeContent: action === "plan" });
  if (action === "plan") return report;
  const checks = [...report.checks];
  try {
    const gh = githubJson ?? ((args: string[]) => JSON.parse(execFileSync("gh", args, { cwd: repoPath, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })));
    const repository = gh(["repo", "view", "--json", "nameWithOwner"]).nameWithOwner;
    if (typeof repository !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Invalid repository");
    const variables = gh(["api", `repos/${repository}/actions/variables`, "--paginate", "--slurp"]).flatMap((page: { variables: Array<{ name: string, value: string }> }) => page.variables);
    const secrets = gh(["api", `repos/${repository}/actions/secrets`, "--paginate", "--slurp"]).flatMap((page: { secrets: Array<{ name: string }> }) => page.secrets);
    for (const name of ["DOKKU_HOST", "DOKKU_APP", "DOKKU_USER"]) {
      const actual = variables.find((variable: { name: string }) => variable.name === name)?.value
        || (name === "DOKKU_USER" ? "dokku" : undefined);
      const expected = process.env[name];
      const present = Boolean(actual && (!expected || actual === expected)) || (!expected && secrets.some((secret: { name: string }) => secret.name === name));
      checks.push({ id: name.toLowerCase(), title: name, status: present ? "pass" : "missing", details: present ? `${name} is configured.` : `${name} is missing or differs from the selected deployment target.` });
    }
    const hasKey = secrets.some((secret: { name: string }) => secret.name === "DOKKU_SSH_PRIVATE_KEY");
    checks.push({ id: "dokku_ssh_key", title: "Dokku SSH key", status: hasKey ? "pass" : "missing", details: hasKey ? "Repository SSH secret is configured." : "Repository SSH secret is missing." });
  } catch {
    checks.push({ id: "github_access", title: "GitHub configuration", status: "warning", details: "Could not inspect GitHub deployment variables and secrets. Check the runner's GitHub access." });
  }
  return { ...report, checks, status: checks.every(check => check.status === "pass") ? "configured" : "needs-attention" };
}
