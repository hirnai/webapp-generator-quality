import { renderFileLinesSteps } from "./file-lines-workflow";

const START = "      # BEGIN managed source file limit\n";
const END = "      # END managed source file limit\n";
export const managedFileLinesSteps = () => START + renderFileLinesSteps() + END;

type Step = { name?: string; run?: unknown; uses?: string; if?: unknown; with?: { "sparse-checkout"?: unknown; path?: unknown; repository?: unknown; ref?: unknown } };
export type QualityJob = { "continue-on-error"?: unknown; if?: unknown; strategy?: unknown; steps?: Step[] };

const safeJob = (job: QualityJob | undefined) => {
  if (!job || job.if !== undefined || job["continue-on-error"] !== undefined || job.strategy || !Array.isArray(job.steps)) return false;
  const checkout = job.steps.find(step => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@"));
  return Boolean(checkout && checkout.if === undefined && !checkout.with?.path && !checkout.with?.repository
    && !checkout.with?.ref && checkout.with?.["sparse-checkout"] === undefined);
};

/** Keep known job IDs; otherwise choose only one unambiguous safe project job. */
export function selectQualityJob(jobs: Record<string, QualityJob> | undefined): { id: string; job: QualityJob } | null {
  if (!jobs) return null;
  const preferred = jobs.check ? "check" : jobs.ci ? "ci" : null;
  const candidates = preferred ? [[preferred, jobs[preferred]] as const] : Object.entries(jobs);
  const eligible = candidates.filter(([id, job]) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) && safeJob(job));
  return eligible.length === 1 ? { id: eligible[0]![0], job: eligible[0]![1]! } : null;
}

/** Patch one safely selected unconditional CI job; preserve custom steps and job IDs. */
export function repairCodeQualityWorkflow(content: string): string | null {
  let workflow: { on?: Record<string, unknown>; jobs?: Record<string, QualityJob> };
  try {
    workflow = Bun.YAML.parse(content) as typeof workflow;
  } catch {
    return null;
  }
  if (!workflow?.jobs || !workflow.on || typeof workflow.on !== "object" || !("pull_request" in workflow.on) || !("push" in workflow.on)) return null;
  for (const event of ["pull_request", "push"]) {
    const filters = workflow.on[event];
    if (filters && typeof filters === "object" &&
        ["paths", "paths-ignore"].some((key) => key in filters)) return null;
  }
  const selected = selectQualityJob(workflow.jobs);
  if (!selected) return null;
  const jobId = selected.id;
  if (!/^name: (?:CI|Code Quality)[ \t]*$/m.test(content)) return null;
  const renamed = content.replace(/^name: (?:CI|Code Quality)[ \t]*$/m, "name: Code Quality");
  const jobPattern = new RegExp(`(^  ${jobId}:\\n)([\\s\\S]*?)(?=^  [A-Za-z0-9_-]+:|$(?![\\s\\S]))`, "m");
  const match = renamed.match(jobPattern);
  if (!match) return null;
  let body = match[2]!;
  if (body.includes(START) || body.includes(END)) {
    if (body.split(START).length !== 2 || body.split(END).length !== 2) return null;
    const start = body.indexOf(START);
    const end = body.indexOf(END);
    if (end < start) return null;
    body = body.slice(0, start) + managedFileLinesSteps() + body.slice(end + END.length);
  } else {
    // Include the checkout's optional `with` block before inserting the guard.
    const checkoutBlock = /(^      - (?:name: [^\n]+\n        uses: actions\/checkout@[^\n]+|uses: actions\/checkout@[^\n]+)\n(?:[ \t]*\n|        [^\n]*\n|          [^\n]*\n)*)/m;
    if (!checkoutBlock.test(body)) return null;
    body = body.replace(checkoutBlock, (block) => block + managedFileLinesSteps());
  }
  return renamed.replace(jobPattern, () => match[1]! + body);
}

export function codeQualityWorkflowDrift(content: string): string | null {
  return repairCodeQualityWorkflow(content) === content
    ? null
    : "CI must include the managed source-file limit in the Code Quality workflow.";
}
