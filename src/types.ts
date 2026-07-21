export type Profile = "minimal" | "standard" | "secure";
export type CheckStatus = "pass" | "missing" | "warning" | "manual";
export type ChangeStatus = "planned" | "applied" | "skipped" | "unchanged";

export type PackageManager = "bun" | "npm" | "pnpm" | "yarn" | "unknown";

export type ScriptName =
  | "lint"
  | "typecheck"
  | "test"
  | "test:unit"
  | "build"
  | "test:e2e";

export interface DetectedStack {
  packageManager: PackageManager;
  packageManagerSource: string;
  scripts: ScriptName[];
  hasPackageJson: boolean;
  hasDockerfile: boolean;
  hasGitHubActionsWorkflows: boolean;
  frameworks: string[];
}

export interface QualityCheck {
  id: string;
  title: string;
  status: CheckStatus;
  details: string;
}

export interface FileChange {
  path: string;
  action: "create" | "preserve" | "manual";
  status: ChangeStatus;
  details: string;
  content?: string;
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
}

export interface PlanOptions {
  profile: Profile;
  includeContent?: boolean;
}
