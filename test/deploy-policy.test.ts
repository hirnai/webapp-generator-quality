import { describe, expect, test } from "bun:test";
import { isEligibleDeployCandidate, isTrustedAutomaticDeploy } from "../src/deploy-policy";
import type { WorkflowRunPushEvent } from "../src/deploy-policy";

const REPO = "acme/app";
const DEFAULT_BRANCH = "main";

function pushEvent(overrides: Partial<WorkflowRunPushEvent> = {}): WorkflowRunPushEvent {
  return {
    conclusion: "success",
    event: "push",
    headRepositoryFullName: REPO,
    headBranch: DEFAULT_BRANCH,
    headSha: "a".repeat(40),
    ...overrides,
  };
}

describe("isTrustedAutomaticDeploy", () => {
  test("trusts a successful same-repository push to the default branch", () => {
    expect(isTrustedAutomaticDeploy(pushEvent(), REPO, DEFAULT_BRANCH)).toBe(true);
  });

  test("rejects a feature-branch push", () => {
    const run = pushEvent({ headBranch: "feature/review" });
    expect(isTrustedAutomaticDeploy(run, REPO, DEFAULT_BRANCH)).toBe(false);
  });

  test("rejects a pull_request run even when the head branch matches the default branch name", () => {
    const run = pushEvent({ event: "pull_request" });
    expect(isTrustedAutomaticDeploy(run, REPO, DEFAULT_BRANCH)).toBe(false);
  });

  test("rejects a fork pull_request run with a head branch named after the default branch", () => {
    const run = pushEvent({ event: "pull_request", headRepositoryFullName: "attacker/app" });
    expect(isTrustedAutomaticDeploy(run, REPO, DEFAULT_BRANCH)).toBe(false);
  });

  test("rejects a push from a same-named branch in a fork", () => {
    const run = pushEvent({ headRepositoryFullName: "attacker/app" });
    expect(isTrustedAutomaticDeploy(run, REPO, DEFAULT_BRANCH)).toBe(false);
  });

  test("rejects an unsuccessful run", () => {
    const run = pushEvent({ conclusion: "failure" });
    expect(isTrustedAutomaticDeploy(run, REPO, DEFAULT_BRANCH)).toBe(false);
  });
});

describe("isEligibleDeployCandidate", () => {
  const HEAD_A = "a".repeat(40);
  const HEAD_B = "b".repeat(40);

  test("accepts the candidate when it is the current default-branch head", () => {
    expect(isEligibleDeployCandidate(HEAD_A, HEAD_A)).toBe(true);
  });

  test("rejects an out-of-order completion: an older commit's CI finishing after a newer commit already deployed", () => {
    // Commit A is older and slower; commit B is newer and finished first, moving the branch head to B.
    expect(isEligibleDeployCandidate(HEAD_A, HEAD_B)).toBe(false);
  });

  test("rejects a rerun of an old successful run after a newer commit has deployed", () => {
    // Rerunning A's old successful workflow still reports headSha A, but the branch has since moved to B.
    expect(isEligibleDeployCandidate(HEAD_A, HEAD_B)).toBe(false);
  });

  test("accepts the newer commit's own deploy", () => {
    expect(isEligibleDeployCandidate(HEAD_B, HEAD_B)).toBe(true);
  });
});
