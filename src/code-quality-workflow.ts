import { renderFileLinesSteps } from "./file-lines-workflow";

const START = "      # BEGIN managed source file limit\n";
const END = "      # END managed source file limit\n";
export const managedFileLinesSteps = () => START + renderFileLinesSteps() + END;

type Step = { uses?: string; if?: unknown; with?: { "sparse-checkout"?: unknown; path?: unknown; repository?: unknown; ref?: unknown } };
type Job = { "continue-on-error"?: unknown; if?: unknown; strategy?: unknown; steps?: Step[] };

/** Patch only a conventional, unconditional CI job; preserve custom steps and jobs. */
export function repairCodeQualityWorkflow(content: string): string | null {
  let workflow: { on?: Record<string, unknown>; jobs?: Record<string, Job> };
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
  const jobId = workflow.jobs.check ? "check" : workflow.jobs.ci ? "ci" : null;
  const job = jobId && workflow.jobs[jobId];
  if (!job || job.if !== undefined || job["continue-on-error"] !== undefined || job.strategy || !Array.isArray(job.steps)) return null;
  const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  if (!checkout || checkout.if !== undefined || checkout.with?.path || checkout.with?.repository || checkout.with?.ref || checkout.with?.["sparse-checkout"] !== undefined) return null;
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
