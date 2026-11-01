import { isMap, isSeq, parseDocument } from "yaml";

function reviewJobs(content: string) {
  const document = parseDocument(content, { uniqueKeys: true });
  if (document.errors.length) return null;
  const jobs = document.get("jobs", true);
  if (!isMap(jobs)) return null;
  const steps = jobs.items.flatMap(job => {
    if (!isMap(job.value)) return [];
    const value = job.value.get("steps", true);
    if (!isSeq(value)) return [];
    const index = value.items.findIndex(step => isMap(step) && String(step.get("uses")).startsWith("anthropics/claude-code-action@"));
    return index < 0 ? [] : [{ value, index }];
  });
  return { document, steps };
}

export function hasFullClaudeHistory(content: string): boolean {
  const parsed = reviewJobs(content);
  return Boolean(parsed?.steps.length && parsed.steps.every(({ value, index }) => {
    const checkouts = value.items.slice(0, index).filter(step => isMap(step) && String(step.get("uses")).startsWith("actions/checkout@"));
    return checkouts.length > 0 && checkouts.every(step => isMap(step) && step.getIn(["with", "fetch-depth"]) === 0);
  }));
}

export function repairClaudeHistory(content: string): string | null {
  if (hasFullClaudeHistory(content)) return content;
  const parsed = reviewJobs(content);
  if (!parsed?.steps.length) return null;
  for (const { value, index } of parsed.steps) {
    const checkouts = value.items.slice(0, index).filter(step => isMap(step) && String(step.get("uses")).startsWith("actions/checkout@"));
    if (!checkouts.length) value.items.unshift(parsed.document.createNode({ uses: "actions/checkout@v7", with: { "fetch-depth": 0 } }));
    for (const step of checkouts) {
      if (!isMap(step)) continue;
      const options = step.get("with", true);
      if (options !== undefined && !isMap(options)) return null;
      step.setIn(["with", "fetch-depth"], 0);
    }
  }
  return parsed.document.toString({ lineWidth: 0 });
}
