import type {
  DependencyReviewCapability,
  GitHubPolicyAction,
  GitHubPolicyCheck,
  GitHubPolicyReport,
  Profile,
} from "./types";
import { FILE_LINES_CHECK } from "./file-lines-workflow";
import { PartialApplyError } from "./errors";

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { stdin?: string; env?: Record<string, string> },
) => Promise<CommandResult>;

export type GitHubApplyOptions = {
  profile: Profile;
  deployTarget?: "dokku";
  dryRun?: boolean;
  claudeTokenEnv?: string;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
};

export type GitHubPolicyOptions = {
  profile: Profile;
  deployTarget?: "dokku";
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
};

type RepoSettings = {
  private?: boolean;
  default_branch?: string;
  delete_branch_on_merge?: boolean;
  allow_squash_merge?: boolean;
  allow_merge_commit?: boolean;
  allow_rebase_merge?: boolean;
  allow_auto_merge?: boolean;
  security_and_analysis?: unknown;
};

type Inspection<T> =
  | { status: "success"; value: T }
  | { status: "unknown"; error: string };

type BranchProtection = {
  required_pull_request_reviews?: Record<string, unknown> | null;
  required_status_checks?: {
    strict?: boolean;
    contexts?: string[];
    checks?: Array<{ context?: string; app_id?: number | null }>;
  } | null;
  enforce_admins?: boolean | { enabled?: boolean } | null;
  required_conversation_resolution?: { enabled?: boolean } | null;
  allow_force_pushes?: { enabled?: boolean } | null;
  allow_deletions?: { enabled?: boolean } | null;
  restrictions?: unknown;
};

type RequiredStatusCheck = { context?: string; app_id?: number | null };

type ProposedBranchProtection = {
  required_status_checks: { strict: boolean; contexts: string[]; checks?: RequiredStatusCheck[] };
  enforce_admins: boolean;
  required_pull_request_reviews: Record<string, unknown> | null;
  restrictions: unknown;
  required_conversation_resolution: boolean;
  allow_force_pushes: boolean;
  allow_deletions: boolean;
};

const STANDARD_REPO_SETTINGS = {
  delete_branch_on_merge: true,
  allow_squash_merge: true,
  allow_merge_commit: false,
  allow_rebase_merge: false,
  allow_auto_merge: false,
} as const;

const SECRET_NAME = "CLAUDE_CODE_OAUTH_TOKEN";
const DEPENDENCY_REVIEW_VARIABLE = "ENABLE_DEPENDENCY_REVIEW";
const DOKKU_SECRET = "DOKKU_SSH_PRIVATE_KEY";
const BRANCH_PROTECTION_UNSUPPORTED =
  "Upgrade to GitHub Pro or make this repository public to enable this feature.";

export async function inspectGitHubPolicy(
  repo: string,
  options: GitHubPolicyOptions = { profile: "standard" },
): Promise<GitHubPolicyReport> {
  const client = new GitHubPolicyClient(options.runner ?? runCommand);
  return client.inspect(repo, options.profile, options.deployTarget);
}

export async function planGitHubPolicy(
  repo: string,
  options: GitHubPolicyOptions = { profile: "standard" },
): Promise<GitHubPolicyReport> {
  const client = new GitHubPolicyClient(options.runner ?? runCommand, options.env ?? process.env);
  return client.plan(repo, options.profile, options.deployTarget);
}

export async function applyGitHubPolicy(repo: string, options: GitHubApplyOptions): Promise<GitHubPolicyReport> {
  const client = new GitHubPolicyClient(options.runner ?? runCommand, options.env ?? process.env);
  return client.apply(repo, options);
}

export function isBranchProtectionUnsupported(errorText: string): boolean {
  return errorText.includes(BRANCH_PROTECTION_UNSUPPORTED);
}

class GitHubPolicyClient {
  constructor(
    private readonly runner: CommandRunner,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async inspect(repo: string, profile: Profile, deployTarget?: "dokku"): Promise<GitHubPolicyReport> {
    await this.preflight();
    const state = await this.readState(repo);
    return buildReport(repo, profile, state, deployTarget);
  }

  async plan(repo: string, profile: Profile, deployTarget?: "dokku"): Promise<GitHubPolicyReport> {
    const report = await this.inspect(repo, profile, deployTarget);
    return { ...report, plannedActions: planActions(report, this.env) };
  }

  async apply(repo: string, options: GitHubApplyOptions): Promise<GitHubPolicyReport> {
    const planned = await this.plan(repo, options.profile, options.deployTarget);
    const actions = planned.plannedActions ?? [];

    if (options.dryRun) {
      return {
        ...planned,
        appliedActions: actions.map((action) => ({ ...action, status: action.status === "planned" ? "skipped" : action.status })),
      };
    }

    const appliedActions: GitHubPolicyAction[] = [];
    for (const [index, action] of actions.entries()) {
      if (action.status !== "planned") {
        appliedActions.push(action);
        continue;
      }

      try {
        if (action.id === "repo_merge_settings") {
        await this.ghApi(["--method", "PATCH", `repos/${repo}`, ...repoSettingsFields()]);
        appliedActions.push({ ...action, status: "applied", details: "Repository merge settings updated." });
        } else if (action.id === "dependency_review") {
        await this.runGh(["variable", "set", DEPENDENCY_REVIEW_VARIABLE, "--repo", repo, "--body", "true"]);
        appliedActions.push({ ...action, status: "applied", details: "Repository variable set to true." });
        } else if (action.id === "claude_secret") {
        const envName = options.claudeTokenEnv;
        const token = envName ? this.env[envName] : undefined;
        if (!envName || !token) {
          appliedActions.push({
            ...action,
            status: "blocked",
            details: envName ? `Environment variable ${envName} is not set.` : "Secret value was not provided; set it manually or use --claude-token-env.",
          });
          continue;
        }
        await this.runGh(["secret", "set", SECRET_NAME, "--repo", repo], { stdin: token });
        appliedActions.push({ ...action, status: "applied", details: "Repository secret set from environment variable." });
        } else if (action.id.startsWith("dokku_")) {
        const name = action.id === "dokku_ssh_private_key" ? DOKKU_SECRET : action.id.toUpperCase();
        const value = this.env[name];
        if (!value) {
          appliedActions.push({ ...action, status: "skipped", details: `${name} was not provided in the environment; configure it manually.` });
          continue;
        }
        if (name === DOKKU_SECRET) {
          await this.runGh(["secret", "set", name, "--repo", repo], { stdin: value });
          appliedActions.push({ ...action, status: "applied", details: "Repository secret set from environment variable." });
        } else {
          await this.runGh(["variable", "set", name, "--repo", repo, "--body", value]);
          appliedActions.push({ ...action, status: "applied", details: "Repository variable set from environment variable." });
        }
        } else if (action.id === "file_line_limit") {
        const branch = planned.detected.defaultBranch;
        if (!branch || !planned.detected.planSupportsBranchProtection) {
          appliedActions.push({ ...action, status: "blocked" });
          continue;
        }
        // Add the new requirement without replacing existing checks or protection settings.
        const result = await this.ghApi(
          ["--method", "POST", `repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks/contexts`, "--input", "-"],
          { stdin: JSON.stringify({ contexts: [FILE_LINES_CHECK] }) },
          false,
        );
        if (result.exitCode === 0) {
          const legacy = planned.checks.find((check) => check.id === "file_line_limit")?.actual as { legacy?: boolean; legacyAppBound?: boolean };
          if (legacy?.legacyAppBound) {
            appliedActions.push({ ...action, status: "blocked", details: "Code Quality required; remove the app-bound file-lines requirement manually in branch protection." });
            continue;
          }
          if (legacy?.legacy) {
            const removal = await this.ghApi(
              ["--method", "DELETE", `repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks/contexts`, "--input", "-"],
              { stdin: JSON.stringify({ contexts: ["file-lines"] }) },
              false,
            );
            if (removal.exitCode !== 0) {
              appliedActions.push({ ...action, status: "blocked", details: "Code Quality required; could not remove obsolete file-lines requirement. Retry or remove it manually in branch protection." });
              continue;
            }
          }
          appliedActions.push({ ...action, status: "applied", details: "Code Quality is now required through the check status; obsolete file-lines requirement removed." });
        } else if (isHttpStatus(result.stderr, 403) || isHttpStatus(result.stderr, 404)) {
          appliedActions.push({ ...action, status: "blocked", details: "Could not require check; configure this required check in GitHub branch protection or rulesets." });
        } else {
          throw commandError("gh api", result);
        }
        } else if (action.id === "branch_protection") {
        const branch = planned.detected.defaultBranch;
        if (!branch || !planned.detected.planSupportsBranchProtection) {
          appliedActions.push({ ...action, status: "blocked" });
          continue;
        }
        const check = planned.checks.find((policyCheck) => policyCheck.id === "branch_protection");
        const payload = (check?.proposed as ProposedBranchProtection | undefined) ?? desiredBranchProtectionPayload();
        const result = await this.ghApi(
          ["--method", "PUT", `repos/${repo}/branches/${encodeURIComponent(branch)}/protection`, "--input", "-"],
          { stdin: JSON.stringify(payload) },
          false,
        );
        if (result.exitCode === 0) {
          appliedActions.push({ ...action, status: "applied", details: "Branch protection updated with the effective proposed payload." });
        } else if (isBranchProtectionUnsupported(result.stderr) || isHttpStatus(result.stderr, 403)) {
          appliedActions.push({ ...action, status: "blocked", details: branchProtectionBlockedDetails(result.stderr) });
        } else {
          throw commandError("gh api", result);
        }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const retry = `Inspect GitHub before retrying ${action.action}; the mutation outcome may be ambiguous.`;
        const unattempted = actions.slice(index + 1).map((later) =>
          later.status === "planned"
            ? { ...later, status: "unattempted" as const, details: `Not attempted because ${action.action} failed.` }
            : later
        );
        const partialReport: GitHubPolicyReport = {
          ...planned,
          appliedActions: [
            ...appliedActions,
            { ...action, status: "failed", details: `${message} ${retry}` },
            ...unattempted,
          ],
          applyError: { message, action: action.id, retry },
        };
        throw new PartialApplyError(`Failed to apply ${action.action}: ${message}`, partialReport);
      }
    }

    return { ...planned, appliedActions };
  }

  private async readState(repo: string): Promise<{
    repoSettings: RepoSettings;
    secretExists: boolean;
    branchProtection: BranchProtection | null;
    branchProtectionBlocked: boolean;
    branchProtectionError?: string;
    variables: Inspection<Set<string>>;
    secretNames: Set<string>;
  }> {
    const repoSettings = parseJson<RepoSettings>((await this.ghApi([`repos/${repo}`])).stdout, "repository settings");
    const secretNames = await this.secretNames(repo);
    const secretExists = secretNames.has(SECRET_NAME);
    const branchProtection = await this.branchProtection(repo, repoSettings.default_branch);
    const variables = await this.variableNames(repo);

    return {
      repoSettings,
      secretExists,
      branchProtection: branchProtection.value,
      branchProtectionBlocked: branchProtection.blocked,
      branchProtectionError: branchProtection.error,
      variables,
      secretNames,
    };
  }

  private async secretNames(repo: string): Promise<Set<string>> {
    const result = await this.runGh(["secret", "list", "--repo", repo, "--json", "name"]);
    const secrets = parseJson<Array<{ name?: string }>>(result.stdout, "repository secrets");
    return new Set(secrets.flatMap((secret) => secret.name ? [secret.name] : []));
  }

  private async variableNames(repo: string): Promise<Inspection<Set<string>>> {
    const result = await this.runGh(["variable", "list", "--repo", repo, "--json", "name,value"], {}, false);
    if (result.exitCode !== 0) {
      return { status: "unknown", error: commandError("gh variable list", result).message };
    }
    try {
      const variables = parseJson<unknown>(result.stdout, "repository variables");
      if (!Array.isArray(variables) || variables.some((variable) => !isVariableRecord(variable))) {
        throw new Error("Repository variables response from GitHub CLI was malformed.");
      }
      return {
        status: "success",
        value: new Set(variables.flatMap((variable) =>
          variable.name && (variable.name !== DEPENDENCY_REVIEW_VARIABLE || variable.value === "true") ? [variable.name] : [],
        )),
      };
    } catch (error) {
      return { status: "unknown", error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async branchProtection(
    repo: string,
    defaultBranch: string | undefined,
  ): Promise<{ value: BranchProtection | null; blocked: boolean; error?: string }> {
    if (!defaultBranch) return { value: null, blocked: true, error: "Default branch was not detected." };
    const result = await this.ghApi(
      [`repos/${repo}/branches/${encodeURIComponent(defaultBranch)}/protection`],
      {},
      false,
    );
    if (result.exitCode === 0) {
      return { value: parseJson<BranchProtection>(result.stdout, "branch protection"), blocked: false };
    }
    if (isBranchProtectionUnsupported(result.stderr) || isHttpStatus(result.stderr, 403)) {
      return { value: null, blocked: true, error: result.stderr };
    }
    if (isHttpStatus(result.stderr, 404)) return { value: null, blocked: false };
    throw commandError("gh api", result);
  }

  private async preflight(): Promise<void> {
    const version = await this.runner("gh", ["--version"]);
    if (version.exitCode !== 0) {
      throw new Error("GitHub CLI `gh` is required for github policy commands.");
    }
    const auth = await this.runner("gh", ["auth", "status"]);
    if (auth.exitCode !== 0) {
      throw new Error("GitHub CLI is not authenticated. Run `gh auth login` and try again.");
    }
  }

  private async runGh(args: string[], options: { stdin?: string } = {}, throwOnError = true): Promise<CommandResult> {
    const result = await this.runner("gh", args, options);
    if (throwOnError && result.exitCode !== 0) throw commandError(`gh ${args[0] ?? ""}`, result);
    return result;
  }

  private async ghApi(args: string[], options: { stdin?: string } = {}, throwOnError = true): Promise<CommandResult> {
    return this.runGh(["api", ...args], options, throwOnError);
  }
}

function buildReport(
  repo: string,
  profile: Profile,
  state: {
    repoSettings: RepoSettings;
    secretExists: boolean;
    branchProtection: BranchProtection | null;
    branchProtectionBlocked: boolean;
    branchProtectionError?: string;
    variables: Inspection<Set<string>>;
    secretNames: Set<string>;
  },
  deployTarget?: "dokku",
): GitHubPolicyReport {
  const dependencyReviewCapability = inspectDependencyReviewCapability(state.repoSettings);

  return {
    repo,
    profile,
    detected: {
      private: state.repoSettings.private,
      defaultBranch: state.repoSettings.default_branch,
      planSupportsBranchProtection: !state.branchProtectionBlocked,
      dependencyReviewCapability,
      variableInspection: inspectionEvidence(state.variables),
    },
    checks: [
      mergeSettingsCheck(state.repoSettings),
      claudeSecretCheck(state.secretExists),
      dependencyReviewCheck(
        Boolean(state.repoSettings.private),
        dependencyReviewCapability,
        state.repoSettings.security_and_analysis,
        state.variables,
      ),
      branchProtectionCheck(state.branchProtection, state.branchProtectionBlocked, state.branchProtectionError),
      fileLineLimitCheck(state.branchProtection, state.branchProtectionBlocked),
      ...(deployTarget === "dokku" ? dokkuChecks(state.variables, state.secretNames) : []),
    ],
  };
}

function dokkuChecks(variableInspection: Inspection<Set<string>>, secretNames: Set<string>): GitHubPolicyCheck[] {
  const variableNames = variableInspection.status === "success" ? variableInspection.value : new Set<string>();
  const available = (name: string) => variableNames.has(name) || secretNames.has(name);
  const required = (name: "DOKKU_HOST" | "DOKKU_APP"): GitHubPolicyCheck => ({
    id: name.toLowerCase(),
    title: `${name} deployment setting`,
    status: available(name) ? "pass" : variableInspection.status === "unknown" ? "blocked" : "missing",
    severity: "high",
    details: available(name)
      ? `${name} exists as a repository variable or secret.`
      : variableInspection.status === "unknown"
        ? `${name} could not be verified because repository variable inspection failed: ${variableInspection.error}`
        : `${name} is missing; add it as a repository variable or secret.`,
    desired: { variableOrSecretExists: true },
    actual: { exists: available(name) ? true : variableInspection.status === "success" ? false : "unknown", variableInspection: inspectionEvidence(variableInspection) },
    fixAvailable: variableInspection.status === "success" && !available(name),
  });

  return [
    required("DOKKU_HOST"),
    required("DOKKU_APP"),
    {
      id: "dokku_ssh_private_key",
      title: "DOKKU_SSH_PRIVATE_KEY deployment secret",
      status: secretNames.has(DOKKU_SECRET) ? "pass" : "missing",
      severity: "high",
      details: secretNames.has(DOKKU_SECRET)
        ? `${DOKKU_SECRET} repository secret exists.`
        : `${DOKKU_SECRET} repository secret is missing.`,
      desired: { secretExists: true },
      actual: { exists: secretNames.has(DOKKU_SECRET) },
      fixAvailable: !secretNames.has(DOKKU_SECRET),
    },
    {
      id: "dokku_user",
      title: "DOKKU_USER deployment setting",
      status: variableInspection.status === "unknown" && !available("DOKKU_USER") ? "blocked" : "pass",
      severity: "info",
      details: available("DOKKU_USER")
        ? "DOKKU_USER exists as a repository variable or secret."
        : variableInspection.status === "unknown"
          ? `DOKKU_USER could not be verified because repository variable inspection failed: ${variableInspection.error}`
          : "DOKKU_USER is optional and defaults to dokku.",
      desired: { optional: true },
      actual: { exists: available("DOKKU_USER") ? true : variableInspection.status === "success" ? false : "unknown", variableInspection: inspectionEvidence(variableInspection) },
      fixAvailable: false,
    },
  ];
}

function mergeSettingsCheck(repoSettings: RepoSettings): GitHubPolicyCheck {
  const actual = Object.fromEntries(
    Object.keys(STANDARD_REPO_SETTINGS).map((key) => [key, repoSettings[key as keyof typeof STANDARD_REPO_SETTINGS]]),
  );
  const missing = Object.entries(STANDARD_REPO_SETTINGS).filter(
    ([key, value]) => repoSettings[key as keyof typeof STANDARD_REPO_SETTINGS] !== value,
  );

  return {
    id: "repo_merge_settings",
    title: "Repository merge settings",
    status: missing.length ? "partial" : "pass",
    severity: "medium",
    details: missing.length
      ? `${missing.length} repository merge setting${missing.length === 1 ? "" : "s"} differ from standard policy.`
      : "Repository merge settings match standard policy.",
    desired: STANDARD_REPO_SETTINGS,
    actual,
    fixAvailable: missing.length > 0,
  };
}

function claudeSecretCheck(secretExists: boolean): GitHubPolicyCheck {
  return {
    id: "claude_secret",
    title: "Claude OAuth repository secret",
    status: secretExists ? "pass" : "manual",
    severity: "high",
    details: secretExists
      ? `${SECRET_NAME} repository secret exists.`
      : `${SECRET_NAME} repository secret is missing or not visible; set it manually or use --claude-token-env.`,
    desired: { exists: true },
    actual: { exists: secretExists },
    fixAvailable: !secretExists,
  };
}

function dependencyReviewCheck(
  isPrivate: boolean,
  capability: DependencyReviewCapability,
  securityAndAnalysis: unknown,
  variableInspection: Inspection<Set<string>>,
): GitHubPolicyCheck {
  const variableSet = variableInspection.status === "success"
    ? variableInspection.value.has(DEPENDENCY_REVIEW_VARIABLE)
    : undefined;
  if (isPrivate && capability !== "supported") {
    return {
      id: "dependency_review",
      title: "Dependency review behavior",
      status: "blocked",
      severity: "medium",
      details: capability === "unsupported"
        ? "Dependency review is disabled for this private repository; enable GitHub Code Security or GitHub Advanced Security before enabling the workflow."
        : "Dependency review capability could not be proven from visible GitHub security settings; verify the repository plan and security configuration manually.",
      desired: { repositoryVariable: { ENABLE_DEPENDENCY_REVIEW: true } },
      actual: { capability, securityAndAnalysis, repositoryVariableSet: variableSet ?? "unknown", variableInspection: inspectionEvidence(variableInspection) },
      fixAvailable: false,
    };
  }

  if (isPrivate && variableInspection.status === "unknown") {
    return {
      id: "dependency_review", title: "Dependency review behavior", status: "blocked", severity: "medium",
      details: `Dependency review is supported, but the enablement variable could not be verified: ${variableInspection.error}`,
      desired: { repositoryVariable: { ENABLE_DEPENDENCY_REVIEW: true } },
      actual: { capability, securityAndAnalysis, repositoryVariableSet: "unknown", variableInspection: inspectionEvidence(variableInspection) }, fixAvailable: false,
    };
  }

  return {
    id: "dependency_review",
    title: "Dependency review behavior",
    status: isPrivate && !variableSet ? "missing" : "pass",
    severity: "medium",
    details: isPrivate
      ? variableSet
        ? "Private repository dependency review variable is enabled."
        : "Private repository supports dependency review; set ENABLE_DEPENDENCY_REVIEW=true."
      : "Public repository supports dependency review.",
    desired: isPrivate ? { repositoryVariable: { ENABLE_DEPENDENCY_REVIEW: true } } : { publicRepository: true },
    actual: { capability, securityAndAnalysis, repositoryVariableSet: variableSet ?? false, variableInspection: inspectionEvidence(variableInspection) },
    fixAvailable: isPrivate && !variableSet,
  };
}

function inspectDependencyReviewCapability(repoSettings: RepoSettings): DependencyReviewCapability {
  if (repoSettings.private === false) return "supported";
  if (repoSettings.private !== true) return "unknown";
  const settings = repoSettings.security_and_analysis;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return "unknown";
  let malformed = false;
  const entries = ["code_security", "advanced_security"].flatMap((key) => {
    const value = (settings as Record<string, unknown>)[key];
    if (value === undefined) return [];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      malformed = true;
      return [];
    }
    const status = (value as { status?: unknown }).status;
    if (status !== "enabled" && status !== "disabled") {
      malformed = true;
      return [];
    }
    return [status];
  });
  if (entries.includes("enabled")) return "supported";
  if (malformed) return "unknown";
  if (entries.length > 0 && entries.every((status) => status === "disabled")) return "unsupported";
  return "unknown";
}

function isVariableRecord(value: unknown): value is { name: string; value: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const variable = value as { name?: unknown; value?: unknown };
  return typeof variable.name === "string" && typeof variable.value === "string";
}

function inspectionEvidence<T>(inspection: Inspection<T>): { status: "success" } | { status: "unknown"; error: string } {
  return inspection.status === "success" ? { status: "success" } : inspection;
}

function branchProtectionCheck(
  protection: BranchProtection | null,
  blocked: boolean,
  errorText = "",
): GitHubPolicyCheck {
  if (blocked) {
    return {
      id: "branch_protection",
      title: "Branch protection or ruleset",
      status: "blocked",
      severity: "high",
      details: branchProtectionBlockedDetails(errorText),
      desired: desiredBranchProtectionSummary(),
      actual: null,
      fixAvailable: false,
    };
  }

  const actual = summarizeBranchProtection(protection);
  const desired = desiredBranchProtectionSummary();
  const missing = Object.entries(desired).filter(([key, value]) => actual[key as keyof typeof desired] !== value);
  const proposed = mergeBranchProtection(protection);
  const changes = missing.map(([key]) => `add ${protectionRequirementLabel(key)}`);
  const preserved = preservedStrongerSettings(protection);

  return {
    id: "branch_protection",
    title: "Branch protection or ruleset",
    status: missing.length ? (protection ? "partial" : "missing") : "pass",
    severity: "high",
    details: missing.length
      ? `Default branch protection does not match standard policy. ${proposedProtectionDetails(changes, preserved)}`
      : "Default branch protection matches standard policy.",
    desired,
    actual,
    proposed,
    changes,
    fixAvailable: missing.length > 0,
  };
}

function proposedProtectionDetails(changes: string[], preserved: string[]): string {
  const parts = [];
  if (changes.length) parts.push(`Adds ${changes.join(", ")}`);
  if (preserved.length) parts.push(`preserves ${preserved.join(", ")}`);
  return parts.length ? `${parts.join("; ")}.` : "No change needed.";
}

function protectionRequirementLabel(key: string): string {
  if (key === "requirePullRequests") return "required pull request reviews";
  if (key === "requireStatusCheck") return "required status checks";
  if (key === "requireConversationResolution") return "conversation resolution";
  if (key === "blockForcePushes") return "force push block";
  if (key === "blockBranchDeletion") return "branch deletion block";
  return key;
}

function preservedStrongerSettings(protection: BranchProtection | null): string[] {
  if (!protection) return [];
  const preserved: string[] = [];
  const reviews = protection.required_pull_request_reviews;
  const reviewCount = typeof reviews?.required_approving_review_count === "number" ? reviews.required_approving_review_count : 1;
  if (reviewCount > 1) preserved.push(`${reviewCount} required reviews`);
  if (isEnabled(protection.enforce_admins)) preserved.push("admin enforcement");
  if (protection.restrictions) preserved.push("push restrictions");
  const existingChecks = [
    ...(protection.required_status_checks?.contexts ?? []),
    ...(protection.required_status_checks?.checks?.map((check) => check.context) ?? []),
  ].filter((context) => context && context !== FILE_LINES_CHECK);
  if (existingChecks.length) preserved.push(`existing required checks (${existingChecks.join(", ")})`);
  return preserved;
}

/** Merge the minimum requirements into the existing protection without weakening stronger settings. */
function mergeBranchProtection(protection: BranchProtection | null): ProposedBranchProtection {
  if (!protection) return desiredBranchProtectionPayload();

  const contexts = protection.required_status_checks?.contexts ?? [];
  const checks = protection.required_status_checks?.checks ?? [];
  const missingContexts = [FILE_LINES_CHECK].filter(
    (context) => !contexts.includes(context) && !checks.some((check) => check.context === context),
  );
  const reviews = protection.required_pull_request_reviews;
  const reviewCount = typeof reviews?.required_approving_review_count === "number" ? reviews.required_approving_review_count : 1;

  return {
    required_status_checks: {
      strict: protection.required_status_checks?.strict ?? true,
      contexts: [...contexts, ...missingContexts],
      ...(checks.length ? { checks: [...checks, ...missingContexts.map((context) => ({ context, app_id: null }))] } : {}),
    },
    enforce_admins: isEnabled(protection.enforce_admins),
    required_pull_request_reviews: reviews
      ? { ...reviews, required_approving_review_count: Math.max(1, reviewCount) }
      : { required_approving_review_count: 1 },
    restrictions: protection.restrictions ?? null,
    required_conversation_resolution: true,
    allow_force_pushes: false,
    allow_deletions: false,
  };
}

function isEnabled(value: boolean | { enabled?: boolean } | null | undefined): boolean {
  return typeof value === "boolean" ? value : value?.enabled === true;
}

function fileLineLimitCheck(protection: BranchProtection | null, blocked: boolean): GitHubPolicyCheck {
  const required = protection?.required_status_checks?.contexts?.includes(FILE_LINES_CHECK)
    || protection?.required_status_checks?.checks?.some((check) => check.context === FILE_LINES_CHECK)
    || false;
  const legacy = protection?.required_status_checks?.contexts?.includes("file-lines")
    || protection?.required_status_checks?.checks?.some((check) => check.context === "file-lines")
    || false;
  return {
    id: "file_line_limit",
    title: "Required source file line limit",
    status: blocked ? "blocked" : required && !legacy ? "pass" : "missing",
    severity: "medium",
    details: blocked
      ? "Configure check as a required check manually; branch protection is unavailable."
      : legacy
        ? "Require check and remove the obsolete file-lines requirement after committing the CI migration."
        : required
        ? "Code Quality is required through the check status."
        : "Require check after committing the workflow generated by quality apply.",
    desired: { requiredContext: FILE_LINES_CHECK },
    actual: {
      required, legacy,
      legacyAppBound: protection?.required_status_checks?.checks?.some(
        (check) => check.context === "file-lines" && typeof check.app_id === "number" && check.app_id > 0,
      ) ?? false,
    },
    fixAvailable: !blocked && (!required || legacy),
  };
}

function summarizeBranchProtection(protection: BranchProtection | null): ReturnType<typeof desiredBranchProtectionSummary> {
  const contexts = protection?.required_status_checks?.contexts ?? [];
  const checks = protection?.required_status_checks?.checks?.map((check) => check.context).filter(Boolean) ?? [];
  return {
    requirePullRequests: Boolean(protection?.required_pull_request_reviews),
    requireStatusCheck: contexts.includes(FILE_LINES_CHECK) || checks.includes(FILE_LINES_CHECK),
    requireConversationResolution: protection?.required_conversation_resolution?.enabled === true,
    blockForcePushes: protection?.allow_force_pushes?.enabled === false,
    blockBranchDeletion: protection?.allow_deletions?.enabled === false,
  };
}

function desiredBranchProtectionSummary() {
  return {
    requirePullRequests: true,
    requireStatusCheck: true,
    requireConversationResolution: true,
    blockForcePushes: true,
    blockBranchDeletion: true,
  };
}

function desiredBranchProtectionPayload() {
  return {
    required_status_checks: { strict: true, contexts: [FILE_LINES_CHECK] },
    enforce_admins: false,
    required_pull_request_reviews: { required_approving_review_count: 1 },
    restrictions: null,
    required_conversation_resolution: true,
    allow_force_pushes: false,
    allow_deletions: false,
  };
}

function repoSettingsFields(): string[] {
  return Object.entries(STANDARD_REPO_SETTINGS).flatMap(([key, value]) => ["--field", `${key}=${value}`]);
}

function planActions(report: GitHubPolicyReport, env: NodeJS.ProcessEnv = process.env): GitHubPolicyAction[] {
  return report.checks.map((check) => {
    const action = actionLabel(check.id);
    if (check.status === "blocked") {
      return { id: check.id, action, status: "blocked", details: check.details };
    }
    if (check.id.startsWith("dokku_")) {
      const name = check.id === "dokku_ssh_private_key" ? DOKKU_SECRET : check.id.toUpperCase();
      const optionalValueProvided = check.id === "dokku_user" && check.actual
        && (check.actual as { exists?: boolean }).exists === false && Boolean(env[name]);
      if (!check.fixAvailable && !optionalValueProvided) {
        return { id: check.id, action, status: "skipped", details: "No change needed." };
      }
      return env[name]
        ? { id: check.id, action, status: "planned", details: `Set ${name} from the environment.` }
        : { id: check.id, action, status: "skipped", details: check.id === "dokku_user"
          ? `${name} was not provided; the workflow will use its default.`
          : `${name} was not provided in the environment; configure it manually.` };
    }
    if (!check.fixAvailable) {
      return { id: check.id, action, status: "skipped", details: "No change needed or no automated fix is available." };
    }
    if (check.id === "claude_secret" && check.status === "manual") {
      return { id: check.id, action, status: "planned", details: "Set repository secret only when --claude-token-env is provided." };
    }
    return { id: check.id, action, status: "planned", details: check.details };
  });
}

function actionLabel(id: string): string {
  if (id === "repo_merge_settings") return "Patch repository merge settings";
  if (id === "claude_secret") return "Set Claude OAuth repository secret";
  if (id === "dependency_review") return "Set dependency review repository variable";
  if (id === "branch_protection") return "Configure default branch protection";
  if (id === "file_line_limit") return "Require Code Quality through the check status";
  if (id.startsWith("dokku_")) return `Configure ${id.toUpperCase()}`;
  return "Review policy check";
}

function branchProtectionBlockedDetails(errorText: string): string {
  if (isBranchProtectionUnsupported(errorText)) {
    return "Branch protection is blocked by the current GitHub plan; upgrade to GitHub Pro or make the repository public.";
  }
  if (errorText.includes("Resource not accessible") || errorText.includes("Must have admin rights")) {
    return "Branch protection is blocked by GitHub permissions; repository admin access is required.";
  }
  return "Branch protection could not be inspected or applied automatically; configure it manually in GitHub.";
}

function parseJson<T>(text: string, label: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Could not parse ${label} response from GitHub CLI.`);
  }
}

function commandError(command: string, result: CommandResult): Error {
  const message = sanitize([result.stderr, result.stdout].filter(Boolean).join("\n"));
  if (isHttpStatus(message, 403) || message.includes("Resource not accessible")) {
    return new Error(`${command} was denied by GitHub permissions. ${message}`);
  }
  if (message.includes("Could not resolve host") || message.includes("Failed to connect")) {
    return new Error(`${command} failed due to a network error. ${message}`);
  }
  return new Error(`${command} failed. ${message}`);
}

function sanitize(value: string): string {
  return value.replace(/gh[spu]_[A-Za-z0-9_]+/g, "[redacted]").trim();
}

async function runCommand(
  command: string,
  args: string[],
  options: { stdin?: string; env?: Record<string, string> } = {},
): Promise<CommandResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([command, ...args], {
      stdin: options.stdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...options.env },
    });
  } catch (error) {
    return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 127 };
  }
  if (options.stdin && proc.stdin && typeof proc.stdin !== "number") {
    proc.stdin.write(options.stdin);
    proc.stdin.end();
  }
  const stdoutStream = proc.stdout && typeof proc.stdout !== "number" ? proc.stdout : null;
  const stderrStream = proc.stderr && typeof proc.stderr !== "number" ? proc.stderr : null;
  const [stdout, stderr, exitCode] = await Promise.all([
    stdoutStream ? new Response(stdoutStream).text() : "",
    stderrStream ? new Response(stderrStream).text() : "",
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function isHttpStatus(value: string, status: number): boolean {
  return value.includes(`HTTP ${status}`) || value.includes(`status code ${status}`) || value.includes(`"status":"${status}"`);
}
