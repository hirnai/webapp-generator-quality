import { join } from "node:path";
import { resolveProjectCiPath } from "./project-ci-path";
import { readText } from "./fs";
import { selectQualityJob, type QualityJob } from "./code-quality-workflow";

/** Recognize project-owned commands without assuming a language or package manager.
 * The generator's runtime-only fallback is deliberately insufficient.
 */
export async function hasProjectCiSteps(repoPath: string): Promise<boolean> {
  const content = await readText(join(repoPath, await resolveProjectCiPath(repoPath)));
  if (!content) return false;
  try {
    const workflow = Bun.YAML.parse(content) as { jobs?: Record<string, QualityJob> };
    const job = selectQualityJob(workflow?.jobs)?.job;
    return Array.isArray(job?.steps) && job.steps.some(step => typeof step.run === "string" && step.run.trim()
      && !["Install dependencies", "Verify runtime", "Enforce 1,000 lines per source file"].includes(step.name ?? "")
      && !/^(?:bun|node|npm|pnpm|yarn)\s+(?:--version|-v)\s*$/.test(step.run.trim()));
  } catch {
    return false;
  }
}
