import { parseDocument } from "yaml";

export function managedAuditPolicyDrift(content: string): string | null {
  if (!content.includes("Managed by webapp-generator quality")) return null;
  if (content.includes("actions/dependency-review-action")) {
    return "The dependency workflow still uses dependency-review-action, which is unavailable for some private repositories.";
  }
  const invalid = "The managed dependency audit must run on pull requests and fail when vulnerabilities are found; restore the audit instead of disabling it.";
  const document = parseDocument(content);
  if (document.errors.length) return invalid;
  const workflow = document.toJS();
  if (!workflow || typeof workflow !== "object" || !workflow.on || !("pull_request" in Object(workflow.on))) return invalid;
  const commands = new Set([
    "bun audit --audit-level=moderate", "npm audit --audit-level=moderate",
    "pnpm audit --audit-level=moderate", "yarn audit --level moderate", "yarn npm audit --severity moderate",
  ]);
  const jobs = Object.values(workflow.jobs ?? {}) as Record<string, unknown>[];
  const active = jobs.some(job => {
    if (!job || job.if !== undefined || job["continue-on-error"] !== undefined || !Array.isArray(job.steps)) return false;
    return job.steps.some(step => step && step.if === undefined && step["continue-on-error"] === undefined
      && typeof step.run === "string"
      && commands.has(step.run.trim()));
  });
  return active ? null : invalid;
}
