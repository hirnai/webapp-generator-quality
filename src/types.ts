export type Profile = "minimal" | "standard" | "secure";
export type DeployTarget = "dokku";
export type CheckStatus = "pass" | "missing" | "warning" | "manual";
export type ChangeStatus = "planned" | "applied" | "skipped" | "unchanged" | "failed" | "unattempted";
export type GitHubPolicyStatus = "pass" | "missing" | "partial" | "warning" | "blocked" | "manual";
export type GitHubPolicySeverity = "info" | "low" | "medium" | "high";
export type PackageManager = "bun" | "npm" | "pnpm" | "yarn" | "unknown";

export type ScriptName =
  | "check"
  | "lint"
  | "typecheck"
  | "test"
  | "test:unit"
  | "build"
  | "test:e2e";

export interface DetectedStack {
  packageManager: PackageManager;
  packageManagerSource: string;
  packageManagerVersion?: string;
  packageManagerVersionError?: string;
  defaultBranch: string;
  scripts: ScriptName[];
  hasPackageJson: boolean;
  hasDockerfile: boolean;
  /** Explicit DOKKU_DOCKERFILE override used to select the image deploy strategy. */
  dokkuDockerfile?: string;
  hasGitHubActionsWorkflows: boolean;
  deploymentWorkflows: string[];
  frameworks: string[];
}

export interface QualityCheck {
  /** False when an ecosystem-specific discovery check does not apply to this repository. */
  applicable?: boolean;
  id: string;
  title: string;
  status: CheckStatus;
  details: string;
}

export interface FileChange {
  path: string;
  action: "create" | "update" | "delete" | "preserve" | "manual";
  status: ChangeStatus;
  details: string;
  content?: string;
  /** Content observed at planning time; apply uses this to detect concurrent edits before replacing. */
  previousContent?: string;
}

export interface ManualAction {
  id: string;
  title: string;
  details: string;
}

export interface QualityReport {
  repoPath: string;
  detected: DetectedStack;
  selectedProfile: Profile | "inspect";
  checks: QualityCheck[];
  plannedFileChanges: FileChange[];
  appliedFileChanges: FileChange[];
  manualActionsNeeded: ManualAction[];
  applyError?: ApplyError;
}

export interface ApplyError {
  message: string;
  action: string;
  retry: string;
}

export interface PlanOptions {
  deploymentOnly?: boolean;
  profile: Profile;
  includeContent?: boolean;
  /**
   * Internal: lets applyRepo read FileChange.previousContent for its
   * concurrency check. Never set this from a public plan/preview caller —
   * it would embed full pre-existing file contents in that output.
   */
  includePreviousContent?: boolean;
  deployTarget?: DeployTarget;
}

export interface GitHubPolicyCheck {
  id: string;
  title: string;
  status: GitHubPolicyStatus;
  severity: GitHubPolicySeverity;
  details: string;
  desired?: unknown;
  actual?: unknown;
  /** Effective payload that would be sent, merged with the existing configuration. */
  proposed?: unknown;
  changes?: string[];
  fixAvailable: boolean;
}

export interface GitHubPolicyAction {
  id: string;
  action: string;
  status: "planned" | "skipped" | "blocked" | "applied" | "failed" | "unattempted";
  details: string;
}

export interface GitHubPolicyReport {
  repo: string;
  profile: string;
  detected: {
    private?: boolean;
    defaultBranch?: string;
    planSupportsBranchProtection: boolean;
    variableInspection: { status: "success" } | { status: "unknown"; error: string };
  };
  checks: GitHubPolicyCheck[];
  plannedActions?: GitHubPolicyAction[];
  appliedActions?: GitHubPolicyAction[];
  applyError?: ApplyError;
}
