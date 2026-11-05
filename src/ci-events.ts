import { Document, Scalar, isMap, isNode, isScalar, parseDocument } from "yaml";

function unsafeEventExpansion(workflow: unknown): boolean {
  if (!workflow || typeof workflow !== "object") return true;
  const config = workflow as { permissions?: unknown; jobs?: Record<string, Record<string, unknown>> };
  if (/\bsecrets\s*(?:\.|\[)/i.test(JSON.stringify(config))) return true;
  const permissions = [config.permissions, ...Object.values(config.jobs ?? {}).map(job => job.permissions)];
  if (permissions.some(value => value !== undefined && (typeof value === "string" ? value !== "read-all"
    : !value || typeof value !== "object" || Object.values(value).some(access => !["read", "none"].includes(access))))) return true;
  return Object.entries(config.jobs ?? {}).some(([id, job]) => "environment" in job || "secrets" in job || "uses" in job
    || job.if === undefined && /deploy|release|publish/i.test(`${id} ${job.name ?? ""}`));
}

/** Add the missing standard CI event while preserving existing event filters,
 * comments and the complete original jobs text. Privileged or path-filtered
 * workflows require manual migration rather than silently broadening access. */
export function repairCiEvents(content: string): string | null {
  try {
    const document = parseDocument(content);
    if (document.errors.length || !isMap(document.contents)) return null;
    const pair = document.contents.items.find(item => isScalar(item.key) && item.key.value === "on");
    if (!pair || !isNode(pair.value) || !pair.value.range || !isScalar(pair.key) || !pair.key.range) return null;
    const raw = pair.value.toJSON();
    const events: Record<string, unknown> = typeof raw === "string" ? { [raw]: null }
      : Array.isArray(raw) && raw.every(event => typeof event === "string") ? Object.fromEntries(raw.map(event => [event, null]))
      : raw && typeof raw === "object" ? raw : {};
    if (!("push" in events || "pull_request" in events) || "pull_request_target" in events || "workflow_run" in events) return null;
    for (const event of ["push", "pull_request"]) {
      const filters = events[event];
      if (filters && typeof filters === "object" && ["paths", "paths-ignore"].some(key => key in filters)) return null;
    }
    if ("push" in events && "pull_request" in events) return content;
    if (unsafeEventExpansion(document.toJS())) return null;
    const source = events.push ?? events.pull_request;
    if (source && typeof source === "object" && ["tags", "tags-ignore"].some(key => key in source)) return null;
    const branchFilters = source && typeof source === "object"
      ? Object.fromEntries(Object.entries(source).filter(([key]) => ["branches", "branches-ignore"].includes(key))) : {};
    const missing = "push" in events ? "pull_request" : "push";
    const replacement = new Document();
    const node = isMap(pair.value) ? pair.value.clone() : replacement.createNode(events);
    if (!isMap(node)) return null;
    node.set(new Scalar(missing), replacement.createNode(Object.keys(branchFilters).length ? branchFilters : null));
    if (!isMap(pair.value)) node.comment = pair.value.comment;
    replacement.set("on", node);
    // Replace only the event pair. In particular, never reserialize shell scripts,
    // matrices, job IDs or workflow_run consumers as a side effect of this repair.
    const start = content.lastIndexOf("\n", pair.key.range[0] - 1) + 1;
    return content.slice(0, start) + replacement.toString({ lineWidth: 0 }) + content.slice(pair.value.range[2]);
  } catch { return null; }
}
