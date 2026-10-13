import { unlink } from "node:fs/promises";
import { planRepo } from "./plan";
import { repoFile, writeText } from "./fs";
import type { DeployTarget, FileChange, Profile, QualityReport } from "./types";

export async function applyRepo(
  repoPath: string,
  profile: Profile,
  dryRun: boolean,
  deployTarget?: DeployTarget,
): Promise<QualityReport> {
  const report = await planRepo(repoPath, { profile, includeContent: true, deployTarget });
  const appliedFileChanges: FileChange[] = [];

  for (const change of report.plannedFileChanges) {
    if (change.action === "delete") {
      if (!dryRun) await unlink(repoFile(report.repoPath, change.path));
      appliedFileChanges.push({ ...change, status: dryRun ? "planned" : "applied" });
      continue;
    }
    if ((change.action !== "create" && change.action !== "update") || !change.content) {
      appliedFileChanges.push({
        ...change,
        status: change.action === "manual" ? change.status : change.status === "skipped" ? "unchanged" : change.status,
      });
      continue;
    }

    if (dryRun) {
      appliedFileChanges.push({
        ...change,
        status: "planned",
        details: "Dry run; file was not written.",
      });
      continue;
    }

    await writeText(repoFile(report.repoPath, change.path), change.content);
    appliedFileChanges.push({
      ...change,
      status: "applied",
      details: change.action === "update" ? "File updated." : "File created.",
    });
  }

  return {
    ...report,
    plannedFileChanges: report.plannedFileChanges.map(({ content, ...change }) => change),
    appliedFileChanges: appliedFileChanges.map(({ content, ...change }) => change),
  };
}
