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
import { PartialApplyError } from "./errors";

export type ApplyRepoDependencies = {
  writeNewFile?: typeof writeNewFile;
  replaceManagedFile?: typeof replaceManagedFile;
  unlink?: typeof unlink;
  deploymentOnly?: boolean;
};

export async function applyRepo(
  repoPath: string,
  profile: Profile,
  dryRun: boolean,
  deployTarget?: DeployTarget,
  dependencies: ApplyRepoDependencies = {},
): Promise<QualityReport> {
  const report = await planRepo(repoPath, { profile, includeContent: true, includePreviousContent: true, deployTarget, deploymentOnly: dependencies.deploymentOnly });
  const appliedFileChanges: FileChange[] = [];
  const unsafePaths = new Map<string, string>();

  if (!dryRun) {
    // Catch unsafe output paths before an earlier file has already been changed.
    for (const change of report.plannedFileChanges) {
      if (change.action === "create" || change.action === "update" || change.action === "delete") {
        try {
          await assertNoOutputSymlinks(report.repoPath, change.path);
        } catch (error) {
          if (!(error instanceof UnsafeOutputPathError)) throw error;
          unsafePaths.set(change.path, error.message);
        }
      }
    }
  }

  for (const [index, change] of report.plannedFileChanges.entries()) {
    try {
      const unsafeDetails = unsafePaths.get(change.path);
      if (unsafeDetails) {
        appliedFileChanges.push({ ...change, status: "skipped", details: unsafeDetails });
        continue;
      }
      if (change.action === "delete") {
        if (!dryRun) {
          try {
            await assertNoOutputSymlinks(report.repoPath, change.path);
            await (dependencies.unlink ?? unlink)(repoFile(report.repoPath, change.path));
          } catch (error) {
            if (error instanceof UnsafeOutputPathError) throw error;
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

      if (change.action === "create") {
        await (dependencies.writeNewFile ?? writeNewFile)(report.repoPath, change.path, change.content);
      } else {
        await (dependencies.replaceManagedFile ?? replaceManagedFile)(report.repoPath, change.path, change.previousContent ?? "", change.content);
      }

      appliedFileChanges.push({
        ...change,
        status: "applied",
        details: change.action === "update" ? "File updated." : "File created.",
      });
    } catch (error) {
      if (error instanceof ConcurrentModificationError) {
        appliedFileChanges.push({ ...change, status: "skipped", details: error.message });
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      const retry = `Inspect ${change.path} before retrying; the write outcome may be ambiguous.`;
      const remaining = report.plannedFileChanges.slice(index + 1).map((later) =>
        later.status === "planned"
          ? { ...later, status: "unattempted" as const, details: `Not attempted because ${change.path} failed.` }
          : later
      );
      const partialReport: QualityReport = {
        ...report,
        plannedFileChanges: stripFileContent(report.plannedFileChanges),
        appliedFileChanges: stripFileContent([
          ...appliedFileChanges,
          { ...change, status: "failed", details: `${message} ${retry}` },
          ...remaining,
        ]),
        applyError: { message, action: change.path, retry },
      };
      throw new PartialApplyError(`Failed to apply ${change.path}: ${message}`, partialReport);
    }
  }

  return {
    ...report,
    plannedFileChanges: stripFileContent(report.plannedFileChanges),
    appliedFileChanges: stripFileContent(appliedFileChanges),
  };
}

function stripFileContent(changes: FileChange[]): FileChange[] {
  return changes.map(({ content, previousContent, ...change }) => change);
}
