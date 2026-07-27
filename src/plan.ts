import { resolve } from "node:path";
import { detectRepo } from "./detect";
import { readText, repoFile } from "./fs";
import {
  renderCiWorkflow,
  renderClaudeWorkflow,
  renderClaudeMd,
  renderCodeowners,
  renderDependabot,
  renderDependencyReviewWorkflow,
  renderEditorConfig,
  renderPullRequestTemplate,
  renderReviewMd,
  renderSecurityMd,
} from "./templates";
import type {
  DetectedStack,
  FileChange,
  ManualAction,
  PlanOptions,
  Profile,
  QualityCheck,
  QualityReport,
} from "./types";

type DesiredFile = {
  path: string;
  title: string;
  checkId: string;
  render: (detected: DetectedStack) => string;
  drift?: (content: string) => string | null;
  repair?: (content: string, detected: DetectedStack) => string | null;
};

const MINIMAL_FILES: DesiredFile[] = [
  {
    path: ".github/workflows/ci.yml",
    title: "GitHub Actions CI workflow",
    checkId: "ci_workflow",
    render: renderCiWorkflow,
  },
  {
    path: ".github/dependabot.yml",
    title: "Dependabot configuration",
    checkId: "dependabot",
    render: renderDependabot,
  },
  {
    path: ".github/pull_request_template.md",
    title: "Pull request template",
    checkId: "pr_template",
    render: renderPullRequestTemplate,
  },
];

const STANDARD_FILES: DesiredFile[] = [
  ...MINIMAL_FILES,
  {
    path: ".github/workflows/dependency-review.yml",
    title: "Dependency review workflow",
    checkId: "dependency_review",
    render: renderDependencyReviewWorkflow,
  },
  {
    path: ".github/workflows/claude.yml",
    title: "Code Review workflow",
    checkId: "claude_workflow",
    render: renderClaudeWorkflow,
    drift: claudeWorkflowDrift,
    repair: repairClaudeWorkflow,
  },
  {
    path: "CLAUDE.md",
    title: "Claude review instructions",
    checkId: "claude_docs",
    render: renderClaudeMd,
  },
  {
    path: "REVIEW.md",
    title: "Review guide",
    checkId: "review_docs",
    render: renderReviewMd,
  },
  {
    path: "SECURITY.md",
    title: "Security policy",
    checkId: "security_policy",
    render: renderSecurityMd,
  },
  {
    path: ".github/CODEOWNERS",
    title: "Code owners",
    checkId: "codeowners",
    render: renderCodeowners,
  },
];

const EDITORCONFIG_FILE: DesiredFile = {
  path: ".editorconfig",
  title: "EditorConfig",
  checkId: "editorconfig",
  render: renderEditorConfig,
};

export async function inspectRepo(repoPath: string): Promise<QualityReport> {
  const resolvedRepo = resolve(repoPath);
  const detected = await detectRepo(resolvedRepo);
  const checks = await checksForFiles(resolvedRepo, detected, STANDARD_FILES, false);

  checks.push({
    id: "secure_recommendations",
    title: "Secure profile recommendations",
    status: "manual",
    details: "Run `quality plan --profile secure` to include CodeQL, secret scanning, and ruleset recommendations.",
  });

  return {
    repoPath: resolvedRepo,
    detected,
    selectedProfile: "inspect",
    checks,
    plannedFileChanges: [],
    appliedFileChanges: [],
    manualActionsNeeded: [],
  };
}

export async function planRepo(repoPath: string, options: PlanOptions): Promise<QualityReport> {
  const resolvedRepo = resolve(repoPath);
  const detected = await detectRepo(resolvedRepo);
  const desiredFiles = filesForProfile(options.profile);
  const plannedFileChanges = await planFileChanges(resolvedRepo, detected, desiredFiles, options.includeContent ?? true);
  const checks = await checksForFiles(resolvedRepo, detected, desiredFiles, options.profile === "secure");
  const manualActionsNeeded = manualActionsForProfile(options.profile);

  return {
    repoPath: resolvedRepo,
    detected,
    selectedProfile: options.profile,
    checks,
    plannedFileChanges,
    appliedFileChanges: [],
    manualActionsNeeded,
  };
}

function filesForProfile(profile: Profile): DesiredFile[] {
  const required = profile === "minimal" ? MINIMAL_FILES : STANDARD_FILES;
  return [...required, EDITORCONFIG_FILE];
}

async function checksForFiles(
  repoPath: string,
  detected: DetectedStack,
  desiredFiles: DesiredFile[],
  includeSecureChecks: boolean,
): Promise<QualityCheck[]> {
  const checks: QualityCheck[] = [];

  for (const file of desiredFiles) {
    const filePath = repoFile(repoPath, file.path);
    const content = await readText(filePath);
    const fileExists = content !== null;
    const drift = fileExists && file.drift ? file.drift(content) : null;
    checks.push({
      id: file.checkId,
      title: file.title,
      status: drift ? "warning" : fileExists ? "pass" : "missing",
      details: drift
        ? drift
        : fileExists
        ? `${file.path} exists and will be preserved.`
        : `${file.path} is missing and can be created safely.`,
    });
  }

  checks.push({
    id: "package_manager",
    title: "Package manager detection",
    status: detected.packageManager === "unknown" ? "warning" : "pass",
    details:
      detected.packageManager === "unknown"
        ? "No package.json or supported lockfile was detected."
        : `Detected ${detected.packageManager} from ${detected.packageManagerSource}.`,
  });

  checks.push({
    id: "ci_scripts",
    title: "CI script selection",
    status: detected.scripts.length ? "pass" : "warning",
    details: detected.scripts.length
      ? `CI will run existing scripts only: ${detected.scripts.join(", ")}.`
      : "No supported package scripts were detected; generated CI will only verify the runtime.",
  });

  checks.push({
    id: "deployment_workflow",
    title: "Deployment workflow",
    status: detected.deploymentWorkflows.length ? "pass" : "manual",
    details: detected.deploymentWorkflows.length
      ? `Detected deployment workflow file(s): ${detected.deploymentWorkflows.join(", ")}. Trigger conditions and required secrets still need provider-specific review.`
      : "Add a provider-specific GitHub Actions deployment workflow triggered by pushes to the default branch, and configure required repository secrets or environments.",
  });

  if (includeSecureChecks) {
    checks.push(
      {
        id: "codeql",
        title: "CodeQL",
        status: "manual",
        details: "Enable CodeQL default setup or add a reviewed CodeQL workflow with repository admin access.",
      },
      {
        id: "secret_scanning",
        title: "Secret scanning",
        status: "manual",
        details: "Enable GitHub secret scanning and push protection in repository security settings.",
      },
      {
        id: "rulesets",
        title: "Branch protection and rulesets",
        status: "manual",
        details: "Configure branch rulesets for required reviews, status checks, and restricted force pushes.",
      },
    );
  }

  return checks;
}

async function planFileChanges(
  repoPath: string,
  detected: DetectedStack,
  desiredFiles: DesiredFile[],
  includeContent: boolean,
): Promise<FileChange[]> {
  const changes: FileChange[] = [];

  for (const file of desiredFiles) {
    const filePath = repoFile(repoPath, file.path);
    const existingContent = await readText(filePath);
    const fileExists = existingContent !== null;
    if (fileExists) {
      const drift = file.drift ? file.drift(existingContent) : null;
      if (drift) {
        const repairedContent = file.repair ? file.repair(existingContent, detected) : file.render(detected);
        const remainingDrift =
          repairedContent && file.drift ? file.drift(repairedContent) : null;
        changes.push({
          path: file.path,
          action: repairedContent ? "update" : "manual",
          status: repairedContent ? "planned" : "skipped",
          details: repairedContent
            ? remainingDrift
              ? `${drift} Some issues still need manual attention: ${remainingDrift}`
              : drift
            : `${drift} Add the permission manually because the workflow permissions block could not be patched safely.`,
          ...(includeContent && repairedContent ? { content: repairedContent } : {}),
        });
        continue;
      }

      changes.push({
        path: file.path,
        action: "preserve",
        status: "skipped",
        details: "File already exists; v1 preserves existing content instead of merging riskily.",
      });
      continue;
    }

    const renderedContent = file.render(detected);
    changes.push({
      path: file.path,
      action: "create",
      status: "planned",
      details: "File is missing and can be created.",
      ...(includeContent ? { content: renderedContent } : {}),
    });
  }

  return changes;
}

function claudeWorkflowDrift(content: string): string | null {
  if (!/uses:\s*anthropics\/claude-code-action@/m.test(content)) return null;

  const managed = isManagedWorkflow(content);
  const issues: string[] = [];
  if (!hasTopLevelActionsPermission(content)) issues.push("`permissions.actions: read`");
  if (managed && /^name:\s*Claude\s*(?:#.*)?$/m.test(content)) issues.push("workflow name `Code Review`");
  if (managed && /^\s+name:\s*claude\s*(?:#.*)?$/m.test(content)) issues.push("job name `code-review`");

  if (issues.length) {
    return `.github/workflows/claude.yml is missing ${issues.join(" and ")}.`;
  }

  return null;
}

function repairClaudeWorkflow(content: string): string | null {
  if (!isManagedWorkflow(content)) return null;

  let repaired = content;

  repaired = repaired
    .replace(/^name:\s*Claude\s*(?:#.*)?$/m, "name: Code Review")
    .replace(/^(\s+)name:\s*claude\s*(?:#.*)?$/m, "$1name: code-review");

  if (hasTopLevelActionsPermission(repaired)) return repaired;

  const repairedWithPermission = addActionsReadPermission(repaired);
  if (repairedWithPermission) return repairedWithPermission;

  return repaired === content ? null : repaired;
}

function addActionsReadPermission(content: string): string | null {
  if (hasTopLevelActionsPermission(content)) return content;

  const lines = content.split("\n");
  const permissionsIndex = lines.findIndex((line) => /^permissions:\s*(?:#.*)?$/.test(line));
  if (permissionsIndex === -1) return null;

  const firstPermission = lines.slice(permissionsIndex + 1).find((line) => /^\s+\S/.test(line));
  const indent = firstPermission?.match(/^(\s+)/)?.[1] ?? "  ";
  let insertIndex = permissionsIndex + 1;

  for (let index = permissionsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) break;
    if (line.trim() === "") continue;
    if (!/^\s/.test(line)) break;
    if (/^\s+[A-Za-z0-9_-]+:/.test(line)) {
      insertIndex = index + 1;
    }
  }

  lines.splice(insertIndex, 0, `${indent}actions: read`);
  return lines.join("\n");
}

function isManagedWorkflow(content: string): boolean {
  return content.includes("Managed by webapp-generator quality");
}

function hasTopLevelActionsPermission(content: string): boolean {
  const lines = content.split("\n");
  const permissionsIndex = lines.findIndex((line) => /^permissions:\s*(?:#.*)?$/.test(line));
  if (permissionsIndex === -1) return false;

  for (let index = permissionsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) break;
    if (line.trim() === "") continue;
    if (!/^\s/.test(line)) break;
    if (/^\s+actions:\s*(read|write)\s*(?:#.*)?$/.test(line)) return true;
  }

  return false;
}

function manualActionsForProfile(profile: Profile): ManualAction[] {
  if (profile !== "secure") return [];

  return [
    {
      id: "codeql",
      title: "Enable CodeQL",
      details: "Use GitHub security settings or a reviewed workflow change; this CLI does not mutate GitHub settings in v1.",
    },
    {
      id: "secret_scanning",
      title: "Enable secret scanning and push protection",
      details: "Requires GitHub Advanced Security or eligible public repository settings and admin access.",
    },
    {
      id: "rulesets",
      title: "Configure branch protection or repository rulesets",
      details: "Require pull requests, required CI checks, and signed or linear history according to team policy.",
    },
  ];
}
