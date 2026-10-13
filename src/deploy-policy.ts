/** The subset of a `workflow_run` event payload the automatic deploy policy depends on. */
export interface WorkflowRunPushEvent {
  conclusion: string | null;
  event: string;
  headRepositoryFullName: string;
  headBranch: string;
  headSha: string;
}

/**
 * Automatic Dokku deployment only trusts a `workflow_run` that reports a
 * successful CI run triggered by a `push` (never `pull_request` or another
 * event) from the same repository (never a fork) on the resolved default
 * branch. The branch name alone is not sufficient: a fork can name a branch
 * identically to the upstream default branch, so `headRepositoryFullName`
 * must also match. Manual `workflow_dispatch` deploys are authorized
 * separately (by the repository-write permission GitHub already requires to
 * trigger `workflow_dispatch`) and do not go through this check.
 */
export function isTrustedAutomaticDeploy(
  run: WorkflowRunPushEvent,
  repositoryFullName: string,
  defaultBranch: string,
): boolean {
  return (
    run.conclusion === "success"
    && run.event === "push"
    && run.headRepositoryFullName === repositoryFullName
    && run.headBranch === defaultBranch
  );
}

/**
 * Prevents stale or rerun CI from rolling production back. An automatic
 * deploy may proceed only if its candidate commit is still the current head
 * of the default branch at deploy time. Without this, an older commit's
 * slower CI run finishing after a newer commit's run (out-of-order
 * completion), or a rerun of an old successful run, could force-push over a
 * newer commit that already deployed.
 */
export function isEligibleDeployCandidate(candidateSha: string, currentDefaultBranchHeadSha: string): boolean {
  return candidateSha === currentDefaultBranchHeadSha;
}
