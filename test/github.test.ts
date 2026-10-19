import { describe, expect, test } from "bun:test";
import {
  applyGitHubPolicy,
  inspectGitHubPolicy,
  isBranchProtectionUnsupported,
  planGitHubPolicy,
  type CommandResult,
} from "../src/github";
import { renderCiWorkflow } from "../src/templates";
import { detectRepo } from "../src/detect";
import { PartialApplyError } from "../src/errors";

type Call = { command: string; args: string[]; stdin?: string };

const baseRepo = {
  private: false,
  default_branch: "main",
  delete_branch_on_merge: false,
  allow_squash_merge: true,
  allow_merge_commit: true,
  allow_rebase_merge: true,
  allow_auto_merge: true,
  security_and_analysis: {},
};

describe("github policy", () => {
  test.each([1, 2, 3])("reports completed and unattempted actions when GitHub mutation %s fails", async (failureAt) => {
    const { runner } = fakeRunner({ mutationFailureAt: failureAt });

    try {
      await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
      throw new Error("expected apply to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(PartialApplyError);
      const report = (error as PartialApplyError).report;
      if (!("appliedActions" in report)) throw error;
      const attempted = report.appliedActions!.filter((action) =>
        action.status === "applied" || action.status === "failed" || action.status === "unattempted"
      );
      expect(attempted.filter((action) => action.status === "applied")).toHaveLength(failureAt - 1);
      expect(attempted.filter((action) => action.status === "failed")).toHaveLength(1);
      const failedIndex = report.appliedActions!.findIndex((action) => action.status === "failed");
      const plannedById = new Map(report.plannedActions!.map((action) => [action.id, action]));
      for (const action of report.appliedActions!.slice(failedIndex + 1)) {
        const plannedAction = plannedById.get(action.id)!;
        expect(action.status).toBe(plannedAction.status === "planned" ? "unattempted" : plannedAction.status);
      }
      expect(report.applyError?.retry).toContain("Inspect GitHub before retrying");
    }
  });

  test("required checks match the generated CI and file-line jobs", async () => {
    const { runner, calls } = fakeRunner();
    await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const put = calls.find((call) => call.args.includes("PUT"));
    const contexts = JSON.parse(put!.stdin!).required_status_checks.contexts;
    const ci = Bun.YAML.parse(renderCiWorkflow(await detectRepo(import.meta.dir))) as { jobs: Record<string, unknown> };
    expect(contexts).toEqual(Object.keys(ci.jobs));
  });

  test("migrates file-lines on otherwise compliant protection without replacing stronger settings", async () => {
    const { runner, calls } = fakeRunner({ branchProtection: json({
      required_pull_request_reviews: { required_approving_review_count: 2 },
      required_status_checks: { contexts: ["check", "security-scan", "file-lines"] },
      enforce_admins: { enabled: true },
      required_conversation_resolution: { enabled: true },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    }) });
    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    expect(calls.some((call) => call.args.includes("PUT"))).toBe(false);
    const removal = calls.find((call) => call.args.includes("DELETE"));
    expect(JSON.parse(removal!.stdin!)).toEqual({ contexts: ["file-lines"] });
    const post = calls.find((call) => call.args.includes("POST"));
    expect(post?.args).toEqual(["api", "--method", "POST", "repos/owner/repo/branches/main/protection/required_status_checks/contexts", "--input", "-"]);
    expect(JSON.parse(post!.stdin!)).toEqual({ contexts: ["check"] });
    expect(report.appliedActions).toContainEqual(expect.objectContaining({ id: "file_line_limit", status: "applied" }));
  });

  test("does not add check again when it is already an app-bound required check", async () => {
    const { runner, calls } = fakeRunner({ branchProtection: json({
      required_pull_request_reviews: { required_approving_review_count: 1 },
      required_status_checks: { contexts: [], checks: [{ context: "check", app_id: 123 }] },
      required_conversation_resolution: { enabled: true },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    }) });
    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    expect(report.checks).toContainEqual(expect.objectContaining({ id: "file_line_limit", status: "pass" }));
    expect(calls.some((call) => call.args.includes("POST") || call.args.includes("PUT"))).toBe(false);
  });

  test.each([403, 404, 500])("reports legacy cleanup HTTP %s as blocked instead of aborting apply", async (status) => {
    const { runner, calls } = fakeRunner({
      branchProtection: json({ required_status_checks: { contexts: ["check", "file-lines"] } }),
      deleteContextResult: { stdout: "", stderr: `HTTP ${status}`, exitCode: 1 },
    });
    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    expect(calls.some((call) => call.args.includes("POST"))).toBe(true);
    expect(report.appliedActions).toContainEqual(expect.objectContaining({
      id: "file_line_limit", status: "blocked", details: expect.stringContaining("could not remove"),
    }));
  });

  test("reports app-bound legacy requirements for manual cleanup without claiming removal", async () => {
    const { runner, calls } = fakeRunner({ branchProtection: json({
      required_pull_request_reviews: { required_approving_review_count: 2 },
      required_status_checks: { contexts: ["check"], checks: [{ context: "file-lines", app_id: 123 }] },
      required_conversation_resolution: { enabled: true },
      allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false },
    }) });
    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    expect(calls.some((call) => call.args.includes("DELETE"))).toBe(false);
    expect(report.appliedActions).toContainEqual(expect.objectContaining({
      id: "file_line_limit", status: "blocked", details: expect.stringContaining("app-bound"),
    }));
  });

  test("shows effective proposed protection changes before mutating a stronger policy", async () => {
    const stronger = {
      required_pull_request_reviews: { required_approving_review_count: 2, dismiss_stale_reviews: true },
      required_status_checks: { strict: false, contexts: ["check", "security-scan"] },
      enforce_admins: { enabled: true },
      restrictions: { users: [], apps: [] },
      required_conversation_resolution: { enabled: false },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    };
    const { runner, calls } = fakeRunner({ branchProtection: json(stronger) });

    const planned = await planGitHubPolicy("owner/repo", { profile: "standard", runner });
    const check = planned.checks.find((policyCheck) => policyCheck.id === "branch_protection");

    expect(check?.status).toBe("partial");
    expect(check?.changes).toEqual(["add conversation resolution"]);
    expect(check?.proposed).toEqual({
      required_status_checks: { strict: false, contexts: ["check", "security-scan"] },
      enforce_admins: true,
      required_pull_request_reviews: { required_approving_review_count: 2, dismiss_stale_reviews: true },
      restrictions: { users: [], apps: [] },
      required_conversation_resolution: true,
      allow_force_pushes: false,
      allow_deletions: false,
    });
    expect(planned.plannedActions).toContainEqual(expect.objectContaining({
      id: "branch_protection",
      status: "planned",
      details: expect.stringContaining("preserves 2 required reviews, admin enforcement, push restrictions, existing required checks (security-scan)"),
    }));
    expect(calls.some((call) => call.args.includes("PUT"))).toBe(false);

    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const put = calls.find((call) => call.args.includes("PUT"));
    expect(JSON.parse(put!.stdin!)).toEqual(check!.proposed);
    expect(report.appliedActions).toContainEqual(
      expect.objectContaining({ id: "branch_protection", status: "applied" }),
    );
  });

  test("preserves every stronger setting when only the required check is missing", async () => {
    const stronger = {
      required_pull_request_reviews: { required_approving_review_count: 3 },
      required_status_checks: { strict: false, contexts: ["security-scan"] },
      enforce_admins: { enabled: true },
      restrictions: { users: ["benmarten"] },
      required_conversation_resolution: { enabled: true },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    };
    const { runner, calls } = fakeRunner({ branchProtection: json(stronger) });

    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const payload = JSON.parse(calls.find((call) => call.args.includes("PUT"))!.stdin!);

    expect(payload.required_status_checks.contexts).toEqual(["security-scan", "check"]);
    expect(payload.required_status_checks.strict).toBe(false);
    expect(payload.enforce_admins).toBe(true);
    expect(payload.restrictions).toEqual({ users: ["benmarten"] });
    expect(payload.required_pull_request_reviews.required_approving_review_count).toBe(3);
    expect(payload.required_conversation_resolution).toBe(true);
    expect(report.appliedActions).toContainEqual(
      expect.objectContaining({ id: "branch_protection", status: "applied" }),
    );
  });

  test("preserves app-bound required checks in the merged protection payload", async () => {
    const stronger = {
      required_pull_request_reviews: { required_approving_review_count: 3 },
      required_status_checks: { strict: false, contexts: [], checks: [{ context: "security-scan", app_id: 123 }] },
      enforce_admins: { enabled: true },
      restrictions: { users: ["benmarten"] },
      required_conversation_resolution: { enabled: false },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    };
    const { runner, calls } = fakeRunner({ branchProtection: json(stronger) });

    const planned = await planGitHubPolicy("owner/repo", { profile: "standard", runner });
    const check = planned.checks.find((policyCheck) => policyCheck.id === "branch_protection");

    expect(check?.changes).toEqual(["add required status checks", "add conversation resolution"]);
    expect(check?.proposed).toEqual({
      required_status_checks: {
        strict: false,
        contexts: ["check"],
        checks: [{ context: "security-scan", app_id: 123 }, { context: "check", app_id: null }],
      },
      enforce_admins: true,
      required_pull_request_reviews: { required_approving_review_count: 3 },
      restrictions: { users: ["benmarten"] },
      required_conversation_resolution: true,
      allow_force_pushes: false,
      allow_deletions: false,
    });
    expect(check?.details).toContain(
      "preserves 3 required reviews, admin enforcement, push restrictions, existing required checks (security-scan)",
    );
    expect(calls.some((call) => call.args.includes("PUT"))).toBe(false);

    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const payload = JSON.parse(calls.find((call) => call.args.includes("PUT"))!.stdin!);

    expect(payload).toEqual(check!.proposed);
    expect(payload.required_status_checks.checks).toEqual([
      { context: "security-scan", app_id: 123 },
      { context: "check", app_id: null },
    ]);
    expect(payload.enforce_admins).toBe(true);
    expect(payload.restrictions).toEqual({ users: ["benmarten"] });
    expect(payload.required_pull_request_reviews.required_approving_review_count).toBe(3);
    expect(payload.required_conversation_resolution).toBe(true);
    expect(report.appliedActions).toContainEqual(
      expect.objectContaining({ id: "branch_protection", status: "applied" }),
    );
  });

  test("preserves an app-bound check for the required context without re-adding it", async () => {
    const stronger = {
      required_pull_request_reviews: { required_approving_review_count: 2 },
      required_status_checks: { strict: true, contexts: [], checks: [{ context: "check", app_id: 456 }] },
      enforce_admins: { enabled: true },
      required_conversation_resolution: { enabled: false },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    };
    const { runner, calls } = fakeRunner({ branchProtection: json(stronger) });

    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const payload = JSON.parse(calls.find((call) => call.args.includes("PUT"))!.stdin!);

    expect(payload.required_status_checks.checks).toEqual([{ context: "check", app_id: 456 }]);
    expect(payload.required_status_checks.contexts).toEqual([]);
    expect(payload.required_conversation_resolution).toBe(true);
    expect(calls.some((call) => call.args.includes("POST"))).toBe(false);
  });

  test("skips branch protection mutation when a stronger policy already meets the minimum", async () => {
    const stronger = {
      required_pull_request_reviews: { required_approving_review_count: 2 },
      required_status_checks: { strict: true, contexts: ["check", "security-scan"] },
      enforce_admins: { enabled: true },
      restrictions: { users: [], apps: [] },
      required_conversation_resolution: { enabled: true },
      allow_force_pushes: { enabled: false },
      allow_deletions: { enabled: false },
    };
    const { runner, calls } = fakeRunner({ branchProtection: json(stronger) });

    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });

    expect(calls.some((call) => call.args.includes("PUT"))).toBe(false);
    expect(report.appliedActions).toContainEqual(
      expect.objectContaining({ id: "branch_protection", status: "skipped" }),
    );
  });

  test("parses repo settings API responses", async () => {
    const { runner } = fakeRunner();

    const report = await inspectGitHubPolicy("owner/repo", { profile: "standard", runner });
    const merge = report.checks.find((check) => check.id === "repo_merge_settings");

    expect(report.detected.defaultBranch).toBe("main");
    expect(report.detected.private).toBe(false);
    expect(merge?.actual).toEqual({
      delete_branch_on_merge: false,
      allow_squash_merge: true,
      allow_merge_commit: true,
      allow_rebase_merge: true,
      allow_auto_merge: true,
    });
  });

  test("plans merge setting changes", async () => {
    const { runner } = fakeRunner();

    const report = await planGitHubPolicy("owner/repo", { profile: "standard", runner });

    expect(report.plannedActions).toContainEqual(
      expect.objectContaining({
        id: "repo_merge_settings",
        status: "planned",
      }),
    );
  });

  test("detects missing Claude secret from gh secret list output", async () => {
    const { runner } = fakeRunner({ secrets: [{ name: "OTHER_SECRET" }] });

    const report = await inspectGitHubPolicy("owner/repo", { profile: "standard", runner });
    const secret = report.checks.find((check) => check.id === "claude_secret");

    expect(secret?.status).toBe("manual");
    expect(secret?.actual).toEqual({ exists: false });
  });

  test("maps branch protection unsupported 403 to blocked", async () => {
    const { runner } = fakeRunner({
      branchProtection: {
        stdout: "",
        stderr: "Upgrade to GitHub Pro or make this repository public to enable this feature.",
        exitCode: 403,
      },
    });

    const report = await inspectGitHubPolicy("owner/repo", { profile: "standard", runner });
    const branch = report.checks.find((check) => check.id === "branch_protection");

    expect(isBranchProtectionUnsupported(branch?.details ?? "")).toBe(false);
    expect(branch?.status).toBe("blocked");
    expect(report.detected.planSupportsBranchProtection).toBe(false);
    expect(report.checks).toContainEqual(expect.objectContaining({ id: "file_line_limit", status: "blocked", fixAvailable: false }));
  });

  test("dry-run does not call mutating commands", async () => {
    const { runner, calls } = fakeRunner();

    await applyGitHubPolicy("owner/repo", { profile: "standard", dryRun: true, runner });

    expect(calls.some((call) => call.args.includes("PATCH"))).toBe(false);
    expect(calls.some((call) => call.args[0] === "secret" && call.args[1] === "set")).toBe(false);
    expect(calls.some((call) => call.args[0] === "variable" && call.args[1] === "set")).toBe(false);
  });

  test("apply calls expected repo PATCH payload", async () => {
    const { runner, calls } = fakeRunner();

    await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const patch = calls.find((call) => call.args.slice(0, 4).join(" ") === "api --method PATCH repos/owner/repo");

    expect(patch).toBeDefined();
    expect(patch?.args).toEqual([
      "api",
      "--method",
      "PATCH",
      "repos/owner/repo",
      "--field",
      "delete_branch_on_merge=true",
      "--field",
      "allow_squash_merge=true",
      "--field",
      "allow_merge_commit=false",
      "--field",
      "allow_rebase_merge=false",
      "--field",
      "allow_auto_merge=false",
    ]);
  });

  test("token env option does not expose token in JSON", async () => {
    const { runner, calls } = fakeRunner({ secrets: [] });
    const token = "ghs_super_secret_token_value";

    const report = await applyGitHubPolicy("owner/repo", {
      profile: "standard",
      claudeTokenEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      runner,
      env: { CLAUDE_CODE_OAUTH_TOKEN: token },
    });

    expect(JSON.stringify(report)).not.toContain(token);
    expect(report.appliedActions).toContainEqual(
      expect.objectContaining({
        id: "claude_secret",
        status: "applied",
      }),
    );
    const secretSet = calls.find((call) => call.args.join(" ") === "secret set CLAUDE_CODE_OAUTH_TOKEN --repo owner/repo");
    expect(secretSet?.stdin).toBe(token);
    expect(secretSet?.args).not.toContain(token);
  });

  test("private dependency audit does not depend on GitHub security features", async () => {
    const { runner } = fakeRunner({
      repo: {
        ...baseRepo,
        private: true,
        security_and_analysis: undefined,
      },
    });

    const report = await inspectGitHubPolicy("owner/repo", { profile: "standard", runner });
    const dependencyReview = report.checks.find((check) => check.id === "dependency_review");

    expect(dependencyReview?.status).toBe("pass");
    expect(dependencyReview?.fixAvailable).toBe(false);
    expect(dependencyReview?.details).toContain("does not require GitHub Advanced Security");
    expect(report.detected.dependencyReviewCapability).toBe("unknown");
  });

  test("apply does not set a dependency-review variable when code security is enabled", async () => {
    const { runner, calls } = fakeRunner({
      repo: {
        ...baseRepo,
        private: true,
        security_and_analysis: { code_security: { status: "enabled" } },
      },
      variables: [],
    });

    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const variable = calls.find((call) => call.args.join(" ") === "variable set ENABLE_DEPENDENCY_REVIEW --repo owner/repo --body true");

    expect(variable).toBeUndefined();
    expect(report.appliedActions).toContainEqual(
      expect.objectContaining({
        id: "dependency_review",
        status: "skipped",
      }),
    );
  });

  test.each([
    ["disabled", { advanced_security: { status: "disabled" }, secret_scanning: { status: "disabled" } }, "unsupported"],
    ["absent", undefined, "unknown"],
    ["partially visible", { secret_scanning: { status: "enabled" } }, "unknown"],
    ["empty", {}, "unknown"],
    ["malformed", { advanced_security: { status: 42 } }, "unknown"],
  ] as const)("uses workflow auditing when security settings are %s", async (_label, security_and_analysis, capability) => {
    const { runner, calls } = fakeRunner({
      repo: { ...baseRepo, private: true, security_and_analysis }, variables: [],
    });

    const report = await applyGitHubPolicy("owner/repo", { profile: "standard", runner });
    const check = report.checks.find((candidate) => candidate.id === "dependency_review");

    expect(report.detected.dependencyReviewCapability).toBe(capability);
    expect(check).toEqual(expect.objectContaining({ status: "pass", fixAvailable: false }));
    expect(check?.actual).toEqual({ workflowManaged: true });
    expect(calls.some((call) => call.args[0] === "variable" && call.args[1] === "set")).toBe(false);
  });

  test.each([
    ["permission", { stdout: "", stderr: "HTTP 403: Resource not accessible", exitCode: 1 }],
    ["service", { stdout: "", stderr: "HTTP 503", exitCode: 1 }],
    ["network", { stdout: "", stderr: "Could not resolve host: api.github.com", exitCode: 1 }],
    ["malformed", { stdout: "not json", stderr: "", exitCode: 0 }],
  ] as const)("blocks variable writes after %s inspection failure", async (_label, variableResult) => {
    const { runner, calls } = fakeRunner({
      repo: { ...baseRepo, private: true, security_and_analysis: { advanced_security: { status: "enabled" } } },
      variableResult,
    });
    const report = await applyGitHubPolicy("owner/repo", {
      profile: "standard", deployTarget: "dokku", runner,
      env: { DOKKU_HOST: "replacement.example", DOKKU_APP: "replacement-app" },
    });

    expect(calls.some((call) => call.args[0] === "variable" && call.args[1] === "set")).toBe(false);
    expect(report.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "dependency_review", status: "pass", fixAvailable: false }),
      expect.objectContaining({ id: "dokku_host", status: "blocked", fixAvailable: false }),
      expect.objectContaining({ id: "dokku_app", status: "blocked", fixAvailable: false }),
    ]));
    expect(report.plannedActions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "dependency_review", status: "skipped" }),
      expect.objectContaining({ id: "dokku_host", status: "blocked" }),
    ]));
    expect(JSON.stringify(report)).toMatch(/variable inspection|variable list|repository variables/i);
  });

  test("inspects Dokku variables and secrets without reading secret values", async () => {
    const { runner } = fakeRunner({
      variables: [{ name: "DOKKU_HOST", value: "example.test" }],
      secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN" }, { name: "DOKKU_APP" }, { name: "DOKKU_SSH_PRIVATE_KEY" }],
    });

    const report = await inspectGitHubPolicy("owner/repo", { profile: "standard", deployTarget: "dokku", runner });

    expect(report.checks.find((check) => check.id === "dokku_host")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "dokku_app")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "dokku_ssh_private_key")?.status).toBe("pass");
    expect(report.checks.find((check) => check.id === "dokku_user")).toEqual(
      expect.objectContaining({ status: "pass", actual: expect.objectContaining({ exists: false }) }),
    );
  });

  test("plans missing Dokku settings as manual when environment values are absent", async () => {
    const { runner } = fakeRunner({ secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN" }], variables: [] });
    const report = await planGitHubPolicy("owner/repo", { profile: "standard", deployTarget: "dokku", runner, env: {} });

    expect(report.plannedActions).toContainEqual(expect.objectContaining({ id: "dokku_host", status: "skipped" }));
    expect(report.plannedActions).toContainEqual(expect.objectContaining({ id: "dokku_app", status: "skipped" }));
    expect(report.plannedActions).toContainEqual(expect.objectContaining({ id: "dokku_ssh_private_key", status: "skipped" }));
  });

  test("applies provided Dokku values without exposing the private key", async () => {
    const { runner, calls } = fakeRunner({ secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN" }], variables: [] });
    const privateKey = "private-key-material";
    const report = await applyGitHubPolicy("owner/repo", {
      profile: "standard", deployTarget: "dokku", runner,
      env: { DOKKU_HOST: "dokku.example", DOKKU_APP: "demo", DOKKU_SSH_PRIVATE_KEY: privateKey },
    });

    expect(JSON.stringify(report)).not.toContain(privateKey);
    expect(calls).toContainEqual(expect.objectContaining({
      args: ["secret", "set", "DOKKU_SSH_PRIVATE_KEY", "--repo", "owner/repo"], stdin: privateKey,
    }));
    expect(report.appliedActions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "dokku_host", status: "applied" }),
      expect.objectContaining({ id: "dokku_app", status: "applied" }),
      expect.objectContaining({ id: "dokku_ssh_private_key", status: "applied" }),
    ]));
  });
});

function fakeRunner(options: {
  repo?: Record<string, unknown>;
  secrets?: Array<{ name: string }>;
  variables?: Array<{ name: string; value: string }>;
  variableResult?: CommandResult;
  branchProtection?: CommandResult;
  deleteContextResult?: CommandResult;
  mutationFailureAt?: number;
} = {}): { runner: (command: string, args: string[], commandOptions?: { stdin?: string }) => Promise<CommandResult>; calls: Call[] } {
  const calls: Call[] = [];
  const repo = options.repo ?? baseRepo;
  const secrets = options.secrets ?? [{ name: "CLAUDE_CODE_OAUTH_TOKEN" }];
  const variables = options.variables ?? [];
  const branchProtection =
    options.branchProtection ??
    json({
      required_pull_request_reviews: null,
      required_status_checks: { contexts: [] },
      required_conversation_resolution: { enabled: false },
      allow_force_pushes: { enabled: true },
      allow_deletions: { enabled: true },
    });
  let mutationCount = 0;

  return {
    calls,
    runner: async (command, args, commandOptions = {}) => {
      calls.push({ command, args, stdin: commandOptions.stdin });

      if (command !== "gh") return { stdout: "", stderr: "missing", exitCode: 1 };
      if (args[0] === "--version") return { stdout: "gh version 2.0.0\n", stderr: "", exitCode: 0 };
      if (args[0] === "auth" && args[1] === "status") return { stdout: "", stderr: "", exitCode: 0 };
      const mutating = (args[0] === "api" && args.includes("--method") && args.some((arg) => ["PATCH", "POST", "PUT", "DELETE"].includes(arg)))
        || ((args[0] === "secret" || args[0] === "variable") && args[1] === "set");
      if (mutating && ++mutationCount === options.mutationFailureAt) {
        return { stdout: "", stderr: "HTTP 500: injected mutation failure", exitCode: 1 };
      }
      if (args.join(" ") === "api repos/owner/repo") return json(repo);
      if (args.join(" ") === "secret list --repo owner/repo --json name") return json(secrets);
      if (args.join(" ") === "variable list --repo owner/repo --json name,value") return options.variableResult ?? json(variables);
      if (args.join(" ") === "api repos/owner/repo/branches/main/protection") return branchProtection;
      if (args.join(" ") === "api --method PATCH repos/owner/repo --field delete_branch_on_merge=true --field allow_squash_merge=true --field allow_merge_commit=false --field allow_rebase_merge=false --field allow_auto_merge=false") return json({});
      if (args.join(" ") === "api --method PUT repos/owner/repo/branches/main/protection --input -") return json({});
      if (args.includes("DELETE")) return options.deleteContextResult ?? json([]);
      if (args.join(" ") === "api --method POST repos/owner/repo/branches/main/protection/required_status_checks/contexts --input -") return json(["check", "file-lines"]);
      if (args.join(" ") === "secret set CLAUDE_CODE_OAUTH_TOKEN --repo owner/repo") return json({});
      if (args.join(" ") === "variable set ENABLE_DEPENDENCY_REVIEW --repo owner/repo --body true") return json({});
      if (args[0] === "variable" && args[1] === "set") return json({});
      if (args[0] === "secret" && args[1] === "set") return json({});

      return { stdout: "", stderr: `unexpected command: ${args.join(" ")}`, exitCode: 1 };
    },
  };
}

function json(value: unknown): CommandResult {
  return { stdout: JSON.stringify(value), stderr: "", exitCode: 0 };
}
