import { unlink } from "node:fs/promises";
import { planRepo } from "./plan";
import {
  ConcurrentModificationError,
  UnsafeOutputPathError,
  assertNoOutputSymlinks,
  repoFile,
  replaceManagedFile,
  writeNewFile,
} from "./fs";
import type { DeployTarget, FileChange, Profile, QualityReport } from "./types";

export async function applyRepo(
  repoPath: string,
  profile: Profile,
  dryRun: boolean,
  deployTarget?: DeployTarget,
): Promise<QualityReport> {
  const report = await planRepo(repoPath, { profile, includeContent: true, includePreviousContent: true, deployTarget });
  const appliedFileChanges: FileChange[] = [];

  for (const change of report.plannedFileChanges) {
    if (change.action === "delete") {
      if (!dryRun) {
        try {
          await assertNoOutputSymlinks(report.repoPath, change.path);
          await unlink(repoFile(report.repoPath, change.path));
        } catch (error) {
          if (error instanceof UnsafeOutputPathError) {
            appliedFileChanges.push({ ...change, status: "skipped", details: error.message });
            continue;
          }
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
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

    try {
      if (change.action === "create") {
        await writeNewFile(report.repoPath, change.path, change.content);
      } else {
        await replaceManagedFile(report.repoPath, change.path, change.previousContent ?? "", change.content);
      }
    } catch (error) {
      if (error instanceof UnsafeOutputPathError || error instanceof ConcurrentModificationError) {
        appliedFileChanges.push({ ...change, status: "skipped", details: error.message });
        continue;
      }
      throw error;
    }

    appliedFileChanges.push({
      ...change,
      status: "applied",
      details: change.action === "update" ? "File updated." : "File created.",
    });
  }

  return {
    ...report,
    plannedFileChanges: report.plannedFileChanges.map(({ content, previousContent, ...change }) => change),
    appliedFileChanges: appliedFileChanges.map(({ content, previousContent, ...change }) => change),
  };
}
