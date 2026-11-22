import { repairCiEvents } from "./ci-events";
import { renderFileLinesSteps } from "./file-lines-workflow";

const START = "      # BEGIN managed source file limit\n";
const END = "      # END managed source file limit\n";
export const managedFileLinesSteps = () => START + renderFileLinesSteps() + END;

type Step = { name?: string; run?: unknown; uses?: string; if?: unknown; with?: { "sparse-checkout"?: unknown; path?: unknown; repository?: unknown; ref?: unknown } };
export type QualityJob = {
  "continue-on-error"?: unknown;
  if?: unknown;
  needs?: unknown;
  "runs-on"?: unknown;
  uses?: unknown;
  strategy?: unknown;
  steps?: Step[];
};

function safeStrategy(strategy: unknown): boolean {
  if (strategy === undefined) return true;
  if (!strategy || typeof strategy !== "object") return false;
  const matrix = (strategy as { matrix?: unknown }).matrix;
  if (!matrix || typeof matrix !== "object" || Array.isArray(matrix)) return false;
  const axes = Object.entries(matrix);
  return axes.length > 0 && axes.every(([key, values]) => !["include", "exclude"].includes(key)
    && Array.isArray(values) && values.length > 0
    && values.every(value => typeof value === "number" || typeof value === "boolean"
      || typeof value === "string" && !value.includes("${{")));
}

const trustedRunnerSelectionGate = (
  id: string,
  job: QualityJob,
  jobs: Record<string, QualityJob>,
) => {
  const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
  return id === "check"
    && job.if === "always() && needs.select_runner.result == 'success'"
    && needs.length === 1
    && needs[0] === "select_runner"
    && job["runs-on"] === "${{ fromJSON(needs.select_runner.outputs.runs_on) }}"
    && jobs.select_runner?.uses === "./.github/workflows/runner-selection.yml";
};

const safeJob = (id: string, job: QualityJob | undefined, jobs: Record<string, QualityJob>) => {
  if (!job || (job.if !== undefined && !trustedRunnerSelectionGate(id, job, jobs))
    || job["continue-on-error"] !== undefined || !safeStrategy(job.strategy) || !Array.isArray(job.steps)) return false;
  const checkout = job.steps.find(step => typeof step?.uses === "string" && step.uses.startsWith("actions/checkout@"));
  return Boolean(checkout && checkout.if === undefined && !checkout.with?.path && !checkout.with?.repository
    && !checkout.with?.ref && checkout.with?.["sparse-checkout"] === undefined);
};

/** Keep known job IDs; otherwise choose only one unambiguous safe project job. */
export function selectQualityJob(jobs: Record<string, QualityJob> | undefined): { id: string; job: QualityJob } | null {
  if (!jobs) return null;
  // Keep a valid guard in its existing safe job; changing preferred job IDs must
  // not create perpetual drift or duplicate guards in otherwise compliant CI.
  const guarded = Object.entries(jobs).find(([id, job]) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) && safeJob(id, job, jobs)
    && job.steps?.some(step => typeof step.run === "string" && step.run.includes("QUALITY_FILE_LINES")));
  if (guarded) return { id: guarded[0], job: guarded[1] };
  const preferred = jobs.check ? "check" : jobs.ci ? "ci" : jobs.checks ? "checks" : jobs["node-build"] ? "node-build" : null;
  if (preferred && !safeJob(preferred, jobs[preferred], jobs)) return null;
  const candidates = preferred ? [[preferred, jobs[preferred]] as const] : Object.entries(jobs);
  const eligible = candidates.filter(([id, job]) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(id) && safeJob(id, job, jobs));
  return eligible.length === 1 ? { id: eligible[0]![0], job: eligible[0]![1]! } : null;
}

/** Patch one safely selected unconditional CI job; preserve custom steps and job IDs. */
export function repairCodeQualityWorkflow(content: string): string | null {
  const normalized = repairCiEvents(content);
  if (!normalized) return null;
  const workflow = Bun.YAML.parse(normalized) as { jobs?: Record<string, QualityJob> };
  const selected = selectQualityJob(workflow.jobs);
  if (!selected) return null;
  const jobId = selected.id;
  const renamed = normalized.replace(/^name: CI[ \t]*$/m, "name: Code Quality");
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
  const repaired = repairCodeQualityWorkflow(content);
  return repaired === content
    ? null
    : repaired === null
      ? "CI requires manual migration: no safe, unambiguous job/event layout was found for the managed source-file limit. Existing jobs and triggers were preserved."
      : "CI must run the managed source-file limit on pull requests and pushes; apply can repair this workflow without replacing project checks.";
}
