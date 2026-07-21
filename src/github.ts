import type {
  GitHubPolicyAction,
  GitHubPolicyCheck,
  GitHubPolicyReport,
  Profile,
} from "./types";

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
  dryRun?: boolean;
  claudeTokenEnv?: string;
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

type BranchProtection = {
  required_pull_request_reviews?: unknown;
  required_status_checks?: { contexts?: string[]; checks?: Array<{ context?: string }> };
  required_conversation_resolution?: { enabled?: boolean };
  allow_force_pushes?: { enabled?: boolean };
  allow_deletions?: { enabled?: boolean };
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
const BRANCH_PROTECTION_UNSUPPORTED =
  "Upgrade to GitHub Pro or make this repository public to enable this feature.";

export async function inspectGitHubPolicy(
  repo: string,
  options: { profile: Profile; runner?: CommandRunner } = { profile: "standard" },
): Promise<GitHubPolicyReport> {
  const client = new GitHubPolicyClient(options.runner ?? runCommand);
  return client.inspect(repo, options.profile);
}

export async function planGitHubPolicy(
  repo: string,
  options: { profile: Profile; runner?: CommandRunner } = { profile: "standard" },
): Promise<GitHubPolicyReport> {
  const client = new GitHubPolicyClient(options.runner ?? runCommand);
  return client.plan(repo, options.profile);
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

  async inspect(repo: string, profile: Profile): Promise<GitHubPolicyReport> {
    await this.preflight();
    const state = await this.readState(repo);
    return buildReport(repo, profile, state);
  }

  async plan(repo: string, profile: Profile): Promise<GitHubPolicyReport> {
    const report = await this.inspect(repo, profile);
    return { ...report, plannedActions: planActions(report) };
  }

  async apply(repo: string, options: GitHubApplyOptions): Promise<GitHubPolicyReport> {
    const planned = await this.plan(repo, options.profile);
    const actions = planned.plannedActions ?? [];

    if (options.dryRun) {
      return {
        ...planned,
        appliedActions: actions.map((action) => ({ ...action, status: action.status === "planned" ? "skipped" : action.status })),
      };
    }

    const appliedActions: GitHubPolicyAction[] = [];
    for (const action of actions) {
      if (action.status !== "planned") {
        appliedActions.push(action);
        continue;
      }

      if (action.id === "repo_merge_settings") {
        await this.ghApi(["--method", "PATCH", `repos/${repo}`, ...repoSettingsFields()]);
        appliedActions.push({ ...action, status: "applied", details: "Repository merge settings updated." });
      } else if (action.id === "dependency_review_variable") {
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
        await this.runGh(["secret", "set", SECRET_NAME, "--repo", repo, "--body-file", "-"], { stdin: token });
        appliedActions.push({ ...action, status: "applied", details: "Repository secret set from environment variable." });
      } else if (action.id === "branch_protection") {
        const branch = planned.detected.defaultBranch;
        if (!branch || !planned.detected.planSupportsBranchProtection) {
          appliedActions.push({ ...action, status: "blocked" });
          continue;
        }
        const result = await this.ghApi(
          ["--method", "PUT", `repos/${repo}/branches/${encodeURIComponent(branch)}/protection`, "--input", "-"],
          { stdin: JSON.stringify(desiredBranchProtectionPayload()) },
          false,
        );
        if (result.exitCode === 0) {
          appliedActions.push({ ...action, status: "applied", details: "Branch protection updated." });
        } else if (isBranchProtectionUnsupported(result.stderr) || isHttpStatus(result.stderr, 403)) {
          appliedActions.push({ ...action, status: "blocked", details: branchProtectionBlockedDetails(result.stderr) });
        } else {
          throw commandError("gh api", result);
        }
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
    dependencyReviewVariable: boolean;
  }> {
    const repoSettings = parseJson<RepoSettings>((await this.ghApi([`repos/${repo}`])).stdout, "repository settings");
    const secretExists = await this.secretExists(repo);
    const branchProtection = await this.branchProtection(repo, repoSettings.default_branch);
    const dependencyReviewVariable = await this.dependencyReviewVariable(repo);

    return {
      repoSettings,
      secretExists,
      branchProtection: branchProtection.value,
      branchProtectionBlocked: branchProtection.blocked,
      branchProtectionError: branchProtection.error,
      dependencyReviewVariable,
    };
  }

  private async secretExists(repo: string): Promise<boolean> {
    const result = await this.runGh(["secret", "list", "--repo", repo, "--json", "name"]);
    const secrets = parseJson<Array<{ name?: string }>>(result.stdout, "repository secrets");
    return secrets.some((secret) => secret.name === SECRET_NAME);
  }

  private async dependencyReviewVariable(repo: string): Promise<boolean> {
    const result = await this.runGh(["variable", "list", "--repo", repo, "--json", "name,value"], {}, false);
    if (result.exitCode !== 0) return false;
    const variables = parseJson<Array<{ name?: string; value?: string }>>(result.stdout, "repository variables");
    return variables.some((variable) => variable.name === DEPENDENCY_REVIEW_VARIABLE && variable.value === "true");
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
    dependencyReviewVariable: boolean;
  },
): GitHubPolicyReport {
  const securityAndAnalysisAvailable = state.repoSettings.private
    ? state.repoSettings.security_and_analysis !== undefined && state.repoSettings.security_and_analysis !== null
    : true;

  return {
    repo,
    profile,
    detected: {
      private: state.repoSettings.private,
      defaultBranch: state.repoSettings.default_branch,
      planSupportsBranchProtection: !state.branchProtectionBlocked,
      securityAndAnalysisAvailable,
    },
    checks: [
      mergeSettingsCheck(state.repoSettings),
      claudeSecretCheck(state.secretExists),
      dependencyReviewCheck(Boolean(state.repoSettings.private), securityAndAnalysisAvailable, state.dependencyReviewVariable),
      branchProtectionCheck(state.branchProtection, state.branchProtectionBlocked, state.branchProtectionError),
    ],
  };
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
  securityAndAnalysisAvailable: boolean,
  variableSet: boolean,
): GitHubPolicyCheck {
  if (isPrivate && !securityAndAnalysisAvailable) {
    return {
      id: "dependency_review",
      title: "Dependency review behavior",
      status: "blocked",
      severity: "medium",
      details: "Private repository security features are unavailable; dependency review enforcement requires manual GitHub plan or security configuration.",
      desired: { repositoryVariable: { ENABLE_DEPENDENCY_REVIEW: true } },
      actual: { securityAndAnalysisAvailable, repositoryVariableSet: variableSet },
      fixAvailable: false,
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
    actual: { securityAndAnalysisAvailable, repositoryVariableSet: variableSet },
    fixAvailable: isPrivate && !variableSet,
  };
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

  return {
    id: "branch_protection",
    title: "Branch protection or ruleset",
    status: missing.length ? (protection ? "partial" : "missing") : "pass",
    severity: "high",
    details: missing.length
      ? "Default branch protection does not match standard policy."
      : "Default branch protection matches standard policy.",
    desired,
    actual,
    fixAvailable: missing.length > 0,
  };
}

function summarizeBranchProtection(protection: BranchProtection | null): ReturnType<typeof desiredBranchProtectionSummary> {
  const contexts = protection?.required_status_checks?.contexts ?? [];
  const checks = protection?.required_status_checks?.checks?.map((check) => check.context).filter(Boolean) ?? [];
  return {
    requirePullRequests: Boolean(protection?.required_pull_request_reviews),
    requireStatusCheck: contexts.includes("check") || checks.includes("check"),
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
    required_status_checks: { strict: true, contexts: ["check"] },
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

function planActions(report: GitHubPolicyReport): GitHubPolicyAction[] {
  return report.checks.map((check) => {
    const action = actionLabel(check.id);
    if (check.status === "blocked") {
      return { id: check.id, action, status: "blocked", details: check.details };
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
