import { isDeepStrictEqual } from "node:util";
import { managedAuditPolicyDrift } from "./dependency-audit-policy";
import { hasProjectCiSteps } from "./project-ci";
import { resolveProjectCiPath } from "./project-ci-path";
import { hasFullClaudeHistory, repairClaudeHistory } from "./claude-workflow-history";
import { resolve } from "node:path";
import { isMap, isScalar, isSeq, parseDocument, type Node, type Pair, type YAMLMap } from "yaml";
import { detectRepo } from "./detect";
import { readText, repoFile } from "./fs";
import { codeQualityWorkflowDrift, repairCodeQualityWorkflow } from "./code-quality-workflow";
import {
  renderCiWorkflow,
  renderClaudeWorkflow,
  renderClaudeMd,
  renderCodeowners,
  renderDependabot,
  renderDependencyReviewWorkflow,
  renderDokkuDeployWorkflow,
  dokkuDeployStrategy,
  renderEditorConfig,
  renderPullRequestTemplate,
  renderRunnerSelectionWorkflow,
  renderReviewMd,
  renderSecurityMd,
  dependencyAuditCompatibilityError,
} from "./templates";
import type {
  DetectedStack,
  DeployTarget,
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
  drift?: (content: string, detected: DetectedStack) => string | null;
  repair?: (content: string, detected: DetectedStack) => string | null;
};

const MINIMAL_FILES: DesiredFile[] = [
  {
    path: ".github/workflows/runner-selection.yml",
    title: "Reusable GitHub Actions runner selection workflow",
    checkId: "runner_selection_workflow",
    render: renderRunnerSelectionWorkflow,
    drift: runnerSelectionWorkflowDrift,
    repair: (content) => isManagedWorkflow(content) ? renderRunnerSelectionWorkflow() : null,
  },
  {
    path: ".github/workflows/ci.yml",
    title: "GitHub Actions CI workflow",
    checkId: "ci_workflow",
    render: renderCiWorkflow,
    drift: codeQualityWorkflowDrift,
    repair: repairCodeQualityWorkflow,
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

const isNativeWithoutJsPackageManager = async (repoPath: string, detected: DetectedStack): Promise<boolean> =>
  !detected.hasPackageJson && detected.packageManager === "unknown" && !detected.packageManagerVersionError
    && await readText(repoFile(repoPath, "package.json")) === null;

const STANDARD_FILES: DesiredFile[] = [
  ...MINIMAL_FILES,
  {
    path: ".github/workflows/dependency-review.yml",
    title: "Dependency audit workflow",
    checkId: "dependency_review",
    render: renderDependencyReviewWorkflow,
    drift: dependencyAuditWorkflowDrift,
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

function dependencyAuditWorkflowDrift(content: string): string | null {
  return managedAuditPolicyDrift(content);
}

function runnerSelectionWorkflowDrift(content: string): string | null {
  if (!isManagedWorkflow(content)) return null;
  return content === renderRunnerSelectionWorkflow()
    ? null
    : "The managed runner selector must use the repository's RUNS_ON setting and GitHub-hosted selector job.";
}

const EDITORCONFIG_FILE: DesiredFile = {
  path: ".editorconfig",
  title: "EditorConfig",
  checkId: "editorconfig",
  render: renderEditorConfig,
};

function deployFileForTarget(target: DeployTarget, strict = false): DesiredFile {
  if (target === "dokku") {
    return {
      path: ".github/workflows/deploy.yml",
      title: "Dokku deployment workflow",
      checkId: "deploy_workflow_dokku",
      render: renderDokkuDeployWorkflow,
      drift: (content, detected) => dokkuDeployWorkflowDrift(content, detected, strict),
      repair: (content, detected) => {
        if (!isManagedWorkflow(content)) return null;
        return dokkuDeployWorkflowDrift(content, detected) ? renderDokkuDeployWorkflow(detected) : content;
      },
    };
  }

  throw new Error(`Unsupported deploy target: ${target}`);
}

export async function inspectRepo(repoPath: string): Promise<QualityReport> {
  return inspectRepoWithOptions(repoPath, {});
}

export async function inspectRepoWithOptions(
  repoPath: string,
  options: { deployTarget?: DeployTarget },
): Promise<QualityReport> {
  const resolvedRepo = resolve(repoPath);
  const detected = await detectRepo(resolvedRepo);
  const desiredFiles = await resolveCiFile(resolvedRepo, options.deployTarget
    ? [...STANDARD_FILES, deployFileForTarget(options.deployTarget)]
    : STANDARD_FILES);
  const checks = await checksForFiles(resolvedRepo, detected, desiredFiles, false, options.deployTarget);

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
  const desiredFiles = options.deploymentOnly ? [] : filesForProfile(options.profile);
  const deployFiles = options.deployTarget ? [deployFileForTarget(options.deployTarget, options.deploymentOnly)] : [];
  const allDesiredFiles = await resolveCiFile(resolvedRepo, [...desiredFiles, ...deployFiles]);
  const plannedFileChanges = (await planFileChanges(resolvedRepo, detected, allDesiredFiles, true))
    .filter(change => !options.deploymentOnly || change.path === ".github/workflows/deploy.yml");
  const checks = await checksForFiles(resolvedRepo, detected, allDesiredFiles, options.profile === "secure", options.deployTarget);
  const manualActionsNeeded = [
    ...(options.deploymentOnly ? [] : manualActionsForProfile(options.profile)),
    ...manualActionsForDeployTarget(options.deployTarget, detected),
  ];

  return {
    repoPath: resolvedRepo,
    detected,
    selectedProfile: options.profile,
    checks: options.deploymentOnly
      ? checks.filter(check => ["deploy_workflow_dokku", "dokku_deploy_strategy", "dokku_image"].includes(check.id))
      : checks,
    plannedFileChanges: options.includeContent === false
      ? plannedFileChanges.map(({ content, previousContent, ...change }) => change)
      : options.includePreviousContent
        ? plannedFileChanges
        : plannedFileChanges.map(({ previousContent, ...change }) => change),
    appliedFileChanges: [],
    manualActionsNeeded,
  };
}

async function resolveCiFile(repoPath: string, files: DesiredFile[]): Promise<DesiredFile[]> {
  if (!files.some(file => file.checkId === "ci_workflow")) return files;
  const path = await resolveProjectCiPath(repoPath);
  return files.map(file => file.checkId === "ci_workflow" ? { ...file, path } : file);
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
  deployTarget?: DeployTarget,
): Promise<QualityCheck[]> {
  const checks: QualityCheck[] = [];

  for (const file of desiredFiles) {
    const filePath = repoFile(repoPath, file.path);
    const content = await readText(filePath);
    const fileExists = content !== null;
    const drift = fileExists && file.drift ? file.drift(content, detected) : null;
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

  const nativeWithoutJsPackageManager = await isNativeWithoutJsPackageManager(repoPath, detected);
  const existingNativeCi = nativeWithoutJsPackageManager
    && checks.some(check => check.id === "ci_workflow" && check.status === "pass")
    && await hasProjectCiSteps(repoPath);

  const nativeCiNeedsManualWorkflow = nativeWithoutJsPackageManager
    && checks.some(check => check.id === "ci_workflow" && check.status === "missing");

  if (nativeCiNeedsManualWorkflow) {
    const ci = checks.find(check => check.id === "ci_workflow");
    if (ci) {
      ci.status = "warning";
      ci.details = "No JavaScript package manager is available to generate this workflow. Add the repository's native build and test commands manually.";
    }
  }

  if (existingNativeCi) {
    const audit = checks.find(check => check.id === "dependency_review");
    if (audit?.status === "missing") {
      audit.status = "pass";
      audit.applicable = false;
      audit.details = "JavaScript dependency auditing is not applicable: no package.json or supported JavaScript package manager is present; native checks remain project-owned.";
    }
  }

  checks.push({
    id: "package_manager",
    title: "JavaScript package manager detection",
    ...(existingNativeCi ? { applicable: false } : {}),
    status: existingNativeCi ? "pass" : detected.packageManager === "unknown" || detected.packageManagerVersionError ? "warning" : "pass",
    details:
      existingNativeCi
        ? "JavaScript package tooling is not required: no package.json is present and the existing CI workflow is preserved."
        : detected.packageManager === "unknown"
        ? "No package.json or supported lockfile was detected."
        : detected.packageManagerVersionError
        ? detected.packageManagerVersionError
        : `Detected ${detected.packageManager} from ${detected.packageManagerSource}.`,
  });

  checks.push({
    id: "ci_scripts",
    title: "JavaScript CI script selection",
    ...(existingNativeCi ? { applicable: false } : {}),
    status: existingNativeCi ? "pass" : detected.scripts.length ? "pass" : "warning",
    details: existingNativeCi
      ? "Package scripts are not required: project-native checks remain owned by the existing CI workflow."
      : detected.scripts.length
      ? `CI will run existing scripts only: ${detected.scripts.join(", ")}.`
      : "No supported package scripts were detected; generated CI will only verify the runtime.",
  });

  if (deployTarget) {
    const selection = dokkuDeployStrategy(detected);
    checks.push({
      id: "dokku_deploy_strategy",
      title: "Dokku deployment strategy",
      status: "pass",
      details: selection.strategy === "image"
        ? `Image deploy selected because ${selection.reason} The workflow builds and publishes an immutable GHCR image, deploys it with git:from-image, and verifies the deployed digest.`
        : `Git-push deploy selected because ${selection.reason} The workflow keeps the source push so Dokku can build the app with its detected buildpack. Add a Dockerfile or set DOKKU_DOCKERFILE to opt in to image deploys.`,
    });
    if (selection.strategy === "image") {
      checks.push({
        id: "dokku_image",
        title: "Dokku image prerequisites",
        status: "pass",
        details: [
          selection.reason,
          "Allow packages: write for the build job.",
          "Configure a per-app GHCR read credential with read:packages and registry:login on Dokku 0.25+ (git:from-image requires 0.24+).",
          "Optional repository variables DOKKU_DOCKERFILE (default Dockerfile) and DOKKU_IMAGE (default lowercase ghcr.io/owner/repo) override the build inputs.",
        ].join(" "),
      });
    }
    checks.push({
      id: "deploy_config_dokku",
      title: "Dokku deployment configuration",
      status: "manual",
      details: selection.strategy === "image"
        ? "Configure DOKKU_HOST and DOKKU_APP as repository variables or secrets, DOKKU_HOST_KEY as a repository variable or secret with the pinned SSH host key, DOKKU_SSH_PRIVATE_KEY as a repository secret, and optionally DOKKU_USER. Optionally set DOKKU_IMAGE and DOKKU_DOCKERFILE to override the GHCR image name and Dockerfile path."
        : "Configure DOKKU_HOST and DOKKU_APP as repository variables or secrets, DOKKU_HOST_KEY as a repository variable or secret with the pinned SSH host key, DOKKU_SSH_PRIVATE_KEY as a repository secret, and optionally DOKKU_USER.",
    });
  } else {
    checks.push({
      id: "deployment_workflow",
      title: "Deployment workflow",
      status: detected.deploymentWorkflows.length ? "pass" : "manual",
      details: detected.deploymentWorkflows.length
        ? `Detected deployment workflow file(s): ${detected.deploymentWorkflows.join(", ")}. Run with \`--deploy dokku\` to validate the managed Dokku workflow shape.`
        : "Deployment setup is optional. Run with `--deploy dokku` to plan a managed GitHub Actions deployment workflow.",
    });
  }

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
    const legacyDependencyWorkflow = file.path === ".github/workflows/dependency-review.yml"
      && existingContent?.includes("actions/dependency-review-action");
    const legacyMigrationDetails = legacyDependencyWorkflow
      ? isManagedWorkflow(existingContent ?? "")
        ? " The existing managed dependency-review-action workflow remains until the package-manager prerequisite is fixed."
        : " The existing custom dependency-review-action workflow is preserved and must be migrated manually."
      : "";
    if (file.checkId === "ci_workflow" && !fileExists && await isNativeWithoutJsPackageManager(repoPath, detected)) {
      changes.push({
        path: file.path,
        action: "manual",
        status: "skipped",
        details: "No JavaScript package manager is available to generate this workflow. Add the repository's native build and test commands manually instead of generating Bun commands.",
      });
      continue;
    }
    if (file.checkId === "ci_workflow" && detected.packageManagerVersionError) {
      changes.push({
        path: file.path,
        action: "manual",
        status: "skipped",
        details: `${detected.packageManagerVersionError} CI generation was skipped to avoid creating a workflow that cannot install pnpm.`,
      });
      continue;
    }
    if (file.path === ".github/workflows/dependency-review.yml" && detected.packageManager === "unknown") {
      changes.push({
        path: file.path,
        action: "manual",
        status: "skipped",
        details: `Dependency audit generation was skipped because no supported package manager or package manifest was detected.${legacyMigrationDetails}`,
      });
      continue;
    }
    if (file.path === ".github/workflows/dependency-review.yml" && detected.packageManagerVersionError) {
      changes.push({
        path: file.path,
        action: "manual",
        status: "skipped",
        details: `${detected.packageManagerVersionError} Dependency audit generation was skipped to avoid creating a workflow that cannot install pnpm.${legacyMigrationDetails}`,
      });
      continue;
    }
    if (file.path === ".github/workflows/dependency-review.yml") {
      const compatibilityError = dependencyAuditCompatibilityError(detected);
      if (compatibilityError) {
        changes.push({
          path: file.path,
          action: "manual",
          status: "skipped",
          details: `${compatibilityError} Dependency audit generation was skipped.${legacyMigrationDetails}`,
        });
        continue;
      }
    }
    if (fileExists) {
      const drift = file.drift ? file.drift(existingContent, detected) : null;
      if (drift) {
        const repairedContent = file.repair ? file.repair(existingContent, detected) : file.render(detected);
        const remainingDrift =
          repairedContent && file.drift ? file.drift(repairedContent, detected) : null;
        changes.push({
          path: file.path,
          action: repairedContent ? "update" : "manual",
          status: repairedContent ? "planned" : "skipped",
          details: repairedContent
            ? remainingDrift
              ? `${drift} Some issues still need manual attention: ${remainingDrift}`
              : drift
            : `${drift} Update the workflow manually because it could not be patched safely.`,
          ...(includeContent && repairedContent ? { content: repairedContent, previousContent: existingContent } : {}),
        });
        continue;
      }

      changes.push({
        path: file.path,
        action: "preserve",
        status: "skipped",
        details: legacyDependencyWorkflow
          ? "Custom dependency-review-action workflow is preserved and must be migrated manually; its GitHub Advanced Security requirement may prevent it from running."
          : "File already exists; v1 preserves existing content instead of merging riskily.",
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

  // Keep existing managed Dokku workflows current even when callers do not
  // request deployment setup again. This migrates old CI-completion triggers.
  if (!changes.some((change) => change.path === ".github/workflows/deploy.yml")) {
    const deployPath = ".github/workflows/deploy.yml";
    const deploy = await readText(repoFile(repoPath, deployPath));
    if (deploy && isManagedWorkflow(deploy) && dokkuDeployWorkflowDrift(deploy, detected)) {
      const selection = dokkuDeployStrategy(detected);
      changes.push({
        path: deployPath, action: "update", status: "planned",
        details: selection.strategy === "image"
          ? "Update the managed Dokku workflow to build and publish a GHCR image, deploy with git:from-image, and verify the deployed digest."
          : "Update the managed Dokku workflow to restore the source-push buildpack deployment.",
        content: renderDokkuDeployWorkflow(detected),
        previousContent: deploy,
      });
    }
  }

  const legacyPath = ".github/workflows/file-lines.yml";
  const legacy = await readText(repoFile(repoPath, legacyPath));
  if (legacy !== null) {
    const ciPath = desiredFiles.find(file => file.checkId === "ci_workflow")?.path;
    const ci = changes.find(change => change.path === ciPath);
    const nextCi = ci?.content ?? (ciPath ? await readText(repoFile(repoPath, ciPath)) : null);
    const canDelete = isManagedWorkflow(legacy) && nextCi !== null && codeQualityWorkflowDrift(nextCi) === null;
    changes.push({
      path: legacyPath,
      action: canDelete ? "delete" : "manual",
      status: canDelete ? "planned" : "skipped",
      details: canDelete
        ? "Remove the redundant managed workflow after integrating its guard into CI."
        : "Preserve the legacy guard until CI is safely migrated; review custom workflows manually.",
    });
  }
  return changes;
}

export function claudeWorkflowDrift(content: string): string | null {
  if (!/uses:\s*anthropics\/claude-code-action@/m.test(content)) return null;

  const managed = isManagedWorkflow(content);
  const issues: string[] = [];
  if (!hasEffectiveActionsPermission(content)) issues.push("`permissions.actions: read`");
  if (managed && !hasFullClaudeHistory(content)) issues.push("full git history checkout before Claude review");
  if (managed && /^name:\s*Claude\s*(?:#.*)?$/m.test(content)) issues.push("workflow name `Code Review`");
  if (managed && /^\s+name:\s*claude\s*(?:#.*)?$/m.test(content)) issues.push("job name `code-review`");

  if (issues.length) {
    return `.github/workflows/claude.yml is missing ${issues.join(" and ")}.`;
  }

  return null;
}

function dokkuDeployWorkflowDrift(content: string, detected: DetectedStack, strict = false): string | null {
  if (!strict && !isManagedWorkflow(content)) return null;

  const issues: string[] = [];
  if (!hasDefaultBranchPushTrigger(content, detected.defaultBranch)) issues.push("default-branch push trigger");
  if (/^  workflow_run:/m.test(content)) issues.push("absence of workflow completion trigger");
  // Compare parsed job definitions so permission scope and step order matter,
  // while comments, mapping order and YAML quoting do not.
  const managedSettings = (yaml: string) => {
    const document = parseDocument(yaml, { uniqueKeys: true });
    if (document.errors.length) return null;
    const { permissions, concurrency, jobs, on } = document.toJS() ?? {};
    return { triggers: on, permissions, concurrency, jobs };
  };
  if (!isDeepStrictEqual(managedSettings(content), managedSettings(renderDokkuDeployWorkflow(detected)))) {
    issues.push(dokkuDeployStrategy(detected).strategy === "image"
      ? "managed GHCR image build, Dokku git:from-image deployment and digest verification"
      : "managed Dokku source-push deployment for buildpack apps");
  }

  return issues.length
    ? `.github/workflows/deploy.yml is missing ${issues.join(", ")}.`
    : null;
}

/** Compare the trigger value as YAML data; quoting style is not workflow drift. */
function hasDefaultBranchPushTrigger(content: string, defaultBranch: string): boolean {
  const document = parseDocument(content, { uniqueKeys: true });
  if (document.errors.length) return false;
  const triggers = document.get("on", true);
  if (!isMap(triggers)) return false;
  const push = triggers.get("push", true);
  if (!isMap(push)) return false;
  // YAMLMap.get's keepScalar overload omits collection nodes from its type,
  // although a YAML sequence is valid here at runtime.
  const branches = push.get("branches", true) as Node | undefined;
  return isScalar(branches)
    ? branches.value === defaultBranch
    : isSeq(branches) && branches.items.length === 1
      && isScalar(branches.items[0]) && branches.items[0].value === defaultBranch;
}

export function repairClaudeWorkflow(content: string): string | null {
  if (!isManagedWorkflow(content)) return null;

  let repaired = repairClaudeHistory(content);
  if (repaired === null) return null;

  repaired = repaired
    .replace(/^name:\s*Claude\s*(?:#.*)?$/m, "name: Code Review")
    .replace(/^(\s+)name:\s*claude\s*(?:#.*)?$/m, "$1name: code-review");

  if (hasEffectiveActionsPermission(repaired)) return repaired;

  const repairedWithPermission = addActionsReadPermission(repaired);
  if (repairedWithPermission) return repairedWithPermission;

  return repaired === content ? null : repaired;
}

function addActionsReadPermission(content: string): string | null {
  const parsed = parseWorkflow(content);
  if (!parsed || parsed.actionJobs.some((job) => job.hasOverride && !job.grantsActions)) return null;

  const permissions = parsed.document.get("permissions", true);
  if (isMap(permissions)) {
    const actions = mapPair(permissions, "actions");
    if (actions) {
      if (!isScalar(actions.value) || !actions.value.range) return null;
      return replaceRange(content, actions.value.range, "read");
    }

    if (!permissions.range) return null;
    if (permissions.flow) {
      const close = content.lastIndexOf("}", permissions.range[1]);
      if (close < permissions.range[0]) return null;
      let insertion = close;
      while (insertion > permissions.range[0] && /[ \t]/.test(content[insertion - 1] ?? "")) insertion -= 1;
      const separator = permissions.items.length ? ", " : "";
      return content.slice(0, insertion) + `${separator}actions: read` + content.slice(insertion);
    }

    const firstKey = permissions.items[0]?.key as Node | null | undefined;
    const keyStart = firstKey?.range?.[0];
    const lineStart = keyStart === undefined ? -1 : content.lastIndexOf("\n", keyStart - 1);
    const indent = keyStart === undefined ? "  " : content.slice(lineStart + 1, keyStart);
    return content.slice(0, permissions.range[1]) + `${indent}actions: read\n` + content.slice(permissions.range[1]);
  }

  if (permissions !== undefined) return null;
  const root = parsed.document.contents;
  if (!isMap(root)) return null;
  const jobs = mapPair(root, "jobs");
  if (!isScalar(jobs?.key) || !jobs.key.range) return null;
  return content.slice(0, jobs.key.range[0]) + "permissions:\n  actions: read\n\n" + content.slice(jobs.key.range[0]);
}

function isManagedWorkflow(content: string): boolean {
  return content.includes("Managed by webapp-generator quality");
}

function hasEffectiveActionsPermission(content: string): boolean {
  const parsed = parseWorkflow(content);
  if (!parsed || !parsed.actionJobs.length) return false;
  const topLevelGrant = grantsActions(parsed.document.get("permissions", true));
  return parsed.actionJobs.every((job) => job.hasOverride ? job.grantsActions : topLevelGrant);
}

function parseWorkflow(content: string): {
  document: ReturnType<typeof parseDocument>;
  actionJobs: Array<{ hasOverride: boolean; grantsActions: boolean }>;
} | null {
  const document = parseDocument(content, { uniqueKeys: true });
  if (document.errors.length) return null;
  const jobs = document.get("jobs", true);
  if (!isMap(jobs)) return { document, actionJobs: [] };

  const actionJobs = jobs.items.flatMap((job) => {
    if (!isMap(job.value)) return [];
    const value = job.value.toJSON() as { steps?: Array<{ uses?: unknown }> };
    if (!value.steps?.some((step) => typeof step?.uses === "string"
      && step.uses.startsWith("anthropics/claude-code-action@"))) return [];
    const permissions = job.value.get("permissions", true);
    return [{ hasOverride: permissions !== undefined, grantsActions: grantsActions(permissions) }];
  });
  return { document, actionJobs };
}

function grantsActions(permissions: unknown): boolean {
  if (isMap(permissions)) {
    const value = mapPair(permissions, "actions")?.value;
    return isScalar(value) && (value.value === "read" || value.value === "write");
  }
  return isScalar(permissions) && (permissions.value === "read-all" || permissions.value === "write-all");
}

function mapPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((pair) => isScalar(pair.key) && pair.key.value === key);
}

function replaceRange(content: string, range: NonNullable<Node["range"]>, replacement: string): string {
  return content.slice(0, range[0]) + replacement + content.slice(range[1]);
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

function manualActionsForDeployTarget(deployTarget: DeployTarget | undefined, detected: DetectedStack): ManualAction[] {
  if (deployTarget !== "dokku") return [];
  const imageDeploy = dokkuDeployStrategy(detected).strategy === "image";

  return [
    {
      id: "dokku_host",
      title: "Configure DOKKU_HOST",
      details: "Set repository variable or secret DOKKU_HOST to the Dokku SSH host, for example dokku.example.com.",
    },
    {
      id: "dokku_app",
      title: "Configure DOKKU_APP",
      details: "Set repository variable or secret DOKKU_APP to the Dokku app name.",
    },
    {
      id: "dokku_host_key",
      title: "Configure DOKKU_HOST_KEY",
      details: "Set repository variable or secret DOKKU_HOST_KEY to the pinned Dokku SSH host key from ssh-keyscan. The workflow verifies the scanned key against this value and refuses to deploy when it is missing or does not match.",
    },
    {
      id: "dokku_ssh_private_key",
      title: "Configure DOKKU_SSH_PRIVATE_KEY",
      details: imageDeploy
        ? "Set repository secret DOKKU_SSH_PRIVATE_KEY to a private key authorized for Dokku git:from-image and git:report."
        : "Set repository secret DOKKU_SSH_PRIVATE_KEY to a private key authorized for Dokku git deploys.",
    },
    ...(imageDeploy
      ? [{
          id: "dokku_image_settings",
          title: "Configure optional image settings",
          details: "Set repository variable DOKKU_IMAGE to override the lowercase GHCR image name, and DOKKU_DOCKERFILE to use a Dockerfile outside the repository root.",
        }]
      : []),
    {
      id: "dokku_user",
      title: "Configure DOKKU_USER if needed",
      details: "Optional. The workflow defaults to dokku when DOKKU_USER is not set.",
    },
  ];
}
