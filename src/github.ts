import type {
  GitHubPolicyAction,
  GitHubPolicyCheck,
  GitHubPolicyReport,
  Profile,
} from "./types";
import { FILE_LINES_CHECK } from "./file-lines-workflow";
import { PartialApplyError } from "./errors";
import { GitHubClient, githubError, isRecord, parseGitHubJson, type CommandExecutor, type CommandResult } from "./github-client";

const RUNNER_SELECTION_CHECK = "select-ci-runner / select-runner";
const REQUIRED_QUALITY_CHECKS = [FILE_LINES_CHECK, RUNNER_SELECTION_CHECK];

export type { CommandResult } from "./github-client";

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { stdin?: string; env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; signal?: AbortSignal },
) => Promise<CommandResult>;

export type GitHubApplyOptions = {
  profile: Profile;
  deployTarget?: "dokku";
  dryRun?: boolean;
  claudeTokenEnv?: string;
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  client?: GitHubClient;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type GitHubPolicyOptions = {
  profile: Profile;
  deployTarget?: "dokku";
  runner?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  client?: GitHubClient;
  cwd?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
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
const DOKKU_SECRET = "DOKKU_SSH_PRIVATE_KEY";
const BRANCH_PROTECTION_UNSUPPORTED =
  "Upgrade to GitHub Pro or make this repository public to enable this feature.";

export async function inspectGitHubPolicy(
  repo: string,
  options: GitHubPolicyOptions = { profile: "standard" },
): Promise<GitHubPolicyReport> {
  const client = new GitHubPolicyClient(policyClient(options));
  return client.inspect(repo, options.profile, options.deployTarget);
}

export async function planGitHubPolicy(
  repo: string,
  options: GitHubPolicyOptions = { profile: "standard" },
): Promise<GitHubPolicyReport> {
  const shared = policyClient(options);
  const client = new GitHubPolicyClient(shared, options.env ?? shared.env);
  return client.plan(repo, options.profile, options.deployTarget);
}

export async function applyGitHubPolicy(repo: string, options: GitHubApplyOptions): Promise<GitHubPolicyReport> {
  const shared = policyClient(options);
  const client = new GitHubPolicyClient(shared, options.env ?? shared.env);
  return client.apply(repo, options);
}

export function isBranchProtectionUnsupported(errorText: string): boolean {
  return errorText.includes(BRANCH_PROTECTION_UNSUPPORTED);
}

class GitHubPolicyClient {
  constructor(
    private readonly client: GitHubClient,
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
    const repoSettings = parseGitHubJson((await this.ghApi([`repos/${repo}`])).stdout, "repository settings", isRepoSettings);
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
    const secrets = parseGitHubJson<Array<{ name?: string }>>(result.stdout, "repository secrets", (value): value is Array<{ name?: string }> =>
      Array.isArray(value) && value.every(secret => isRecord(secret) && (secret.name === undefined || typeof secret.name === "string")));
    return new Set(secrets.flatMap((secret) => secret.name ? [secret.name] : []));
  }

  private async variableNames(repo: string): Promise<Inspection<Set<string>>> {
    const result = await this.runGh(["variable", "list", "--repo", repo, "--json", "name,value"], {}, false);
    if (result.exitCode !== 0) {
      return { status: "unknown", error: commandError("gh variable list", result).message };
    }
    try {
      const variables = parseGitHubJson<Array<{ name: string; value: string }>>(result.stdout, "repository variables", (value): value is Array<{ name: string; value: string }> =>
        Array.isArray(value) && value.every(isVariableRecord));
      return {
        status: "success",
        value: new Set(variables.flatMap((variable) => variable.name ? [variable.name] : [])),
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
      return { value: parseGitHubJson(result.stdout, "branch protection", isBranchProtection), blocked: false };
    }
    if (isBranchProtectionUnsupported(result.stderr) || isHttpStatus(result.stderr, 403)) {
      return { value: null, blocked: true, error: result.stderr };
    }
    if (isHttpStatus(result.stderr, 404)) return { value: null, blocked: false };
    throw commandError("gh api", result);
  }

  private async preflight(): Promise<void> {
    await this.client.preflight();
  }

  private async runGh(args: string[], options: { stdin?: string } = {}, throwOnError = true): Promise<CommandResult> {
    return this.client.gh(args, { ...options, throwOnError });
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
  return {
    repo,
    profile,
    detected: {
      private: state.repoSettings.private,
      defaultBranch: state.repoSettings.default_branch,
      planSupportsBranchProtection: !state.branchProtectionBlocked,
      variableInspection: inspectionEvidence(state.variables),
    },
    checks: [
      mergeSettingsCheck(state.repoSettings),
      claudeSecretCheck(state.secretExists),
      branchProtectionCheck(state.branchProtection, state.branchProtectionBlocked, state.branchProtectionError),
      fileLineLimitCheck(state.branchProtection, state.branchProtectionBlocked),
      ...(deployTarget === "dokku" ? dokkuChecks(state.variables, state.secretNames) : []),
    ],
  };
}

function dokkuChecks(variableInspection: Inspection<Set<string>>, secretNames: Set<string>): GitHubPolicyCheck[] {
  const variableNames = variableInspection.status === "success" ? variableInspection.value : new Set<string>();
  const available = (name: string) => variableNames.has(name) || secretNames.has(name);
  const required = (name: "DOKKU_HOST" | "DOKKU_APP" | "DOKKU_HOST_KEY"): GitHubPolicyCheck => ({
    id: name.toLowerCase(),
    title: `${name} deployment setting`,
    status: available(name) ? "pass" : variableInspection.status === "unknown" ? "blocked" : "missing",
    severity: "high",
    details: available(name)
      ? `${name} exists as a repository variable or secret.`
      : variableInspection.status === "unknown"
        ? `${name} could not be verified because repository variable inspection failed: ${variableInspection.error}`
        : name === "DOKKU_HOST_KEY"
          ? `${name} is missing; add the pinned Dokku SSH host key as a repository variable or secret so deployments fail closed on a mismatch.`
          : `${name} is missing; add it as a repository variable or secret.`,
    desired: { variableOrSecretExists: true },
    actual: { exists: available(name) ? true : variableInspection.status === "success" ? false : "unknown", variableInspection: inspectionEvidence(variableInspection) },
    fixAvailable: variableInspection.status === "success" && !available(name),
  });

  return [
    required("DOKKU_HOST"),
    required("DOKKU_APP"),
    required("DOKKU_HOST_KEY"),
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
  ].filter((context) => context && !REQUIRED_QUALITY_CHECKS.includes(context));
  if (existingChecks.length) preserved.push(`existing required checks (${existingChecks.join(", ")})`);
  return preserved;
}

/** Merge the minimum requirements into the existing protection without weakening stronger settings. */
function mergeBranchProtection(protection: BranchProtection | null): ProposedBranchProtection {
  if (!protection) return desiredBranchProtectionPayload();

  const contexts = protection.required_status_checks?.contexts ?? [];
  const checks = protection.required_status_checks?.checks ?? [];
  const missingContexts = REQUIRED_QUALITY_CHECKS.filter(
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
  const required = REQUIRED_QUALITY_CHECKS.every((context) =>
    protection?.required_status_checks?.contexts?.includes(context)
    || protection?.required_status_checks?.checks?.some((check) => check.context === context)
    || false,
  );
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
      required,
      runnerSelectionRequired: protection?.required_status_checks?.contexts?.includes(RUNNER_SELECTION_CHECK)
        || protection?.required_status_checks?.checks?.some((check) => check.context === RUNNER_SELECTION_CHECK)
        || false,
      legacy,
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
    requireStatusCheck: REQUIRED_QUALITY_CHECKS.every((context) => contexts.includes(context) || checks.includes(context)),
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
    required_status_checks: { strict: true, contexts: REQUIRED_QUALITY_CHECKS },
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

function commandError(command: string, result: CommandResult): Error {
  return githubError(command, result);
}

function policyClient(options: GitHubPolicyOptions): GitHubClient {
  if (options.client) return options.client;
  const executor: CommandExecutor | undefined = options.runner ? request =>
    options.runner!(request.command, request.args, {
      stdin: request.stdin, env: request.env, cwd: request.cwd, timeoutMs: request.timeoutMs, signal: request.signal,
    }) : undefined;
  return new GitHubClient({ cwd: options.cwd ?? process.cwd(), env: options.env, signal: options.signal, timeoutMs: options.timeoutMs, executor });
}

function isRepoSettings(value: unknown): value is RepoSettings {
  return isRecord(value)
    && typeof value.default_branch === "string"
    && (value.private === undefined || typeof value.private === "boolean")
    && Object.keys(STANDARD_REPO_SETTINGS).every(key => value[key] === undefined || typeof value[key] === "boolean");
}

function isBranchProtection(value: unknown): value is BranchProtection {
  if (!isRecord(value)) return false;
  const status = value.required_status_checks;
  if (status !== undefined && status !== null && (!isRecord(status)
    || (status.strict !== undefined && typeof status.strict !== "boolean")
    || (status.contexts !== undefined && (!Array.isArray(status.contexts) || status.contexts.some(item => typeof item !== "string")))
    || (status.checks !== undefined && (!Array.isArray(status.checks) || status.checks.some(item => !isRecord(item) || (item.context !== undefined && typeof item.context !== "string")))))) return false;
  return true;
}

function isHttpStatus(value: string, status: number): boolean {
  return value.includes(`HTTP ${status}`) || value.includes(`status code ${status}`) || value.includes(`"status":"${status}"`);
}
