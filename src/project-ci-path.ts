import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { readText } from "./fs";
import { repairCodeQualityWorkflow, selectQualityJob, type QualityJob } from "./code-quality-workflow";

const DEFAULT_PATH = ".github/workflows/ci.yml";

/** Prefer the established CI path. If it belongs to deployment, locate a
 * single safe PR validation workflow instead of changing deployment behavior. */
export async function resolveProjectCiPath(repoPath: string): Promise<string> {
  const existing = await readText(join(repoPath, DEFAULT_PATH));
  if (existing && repairCodeQualityWorkflow(existing) !== null) return DEFAULT_PATH;
  let entries;
  try { entries = await readdir(join(repoPath, ".github/workflows"), { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_PATH;
    throw error;
  }
  const candidates: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.ya?ml$/.test(entry.name) || ["ci.yml", "deploy.yml"].includes(entry.name)) continue;
    const path = `.github/workflows/${entry.name}`;
    const content = await readText(join(repoPath, path));
    if (!content) continue;
    try {
      const workflow = Bun.YAML.parse(content) as { on?: unknown; jobs?: Record<string, QualityJob> };
      const events = workflow.on;
      const hasPr = events === "pull_request" || Array.isArray(events) && events.includes("pull_request")
        || events !== null && typeof events === "object" && "pull_request" in events;
      const selected = selectQualityJob(workflow.jobs);
      // Do not mistake audit, review, or dependency-maintenance workflows for
      // project CI merely because they contain a checkout step.
      const validatesProject = selected?.job.steps?.some(step => typeof step.run === "string"
        && /(?:^|\n)\s*(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:build|check|lint|test|typecheck)\b|node\s+--test\b|cargo\s+(?:test|check|clippy)\b|go\s+test\b)/.test(step.run));
      if (hasPr && validatesProject && repairCodeQualityWorkflow(content) !== null) candidates.push(path);
    } catch { /* Malformed/unsupported workflows remain untouched. */ }
  }
  return candidates.length === 1 ? candidates[0]! : DEFAULT_PATH;
}
