import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { exists, readText } from "./fs";
import type { DetectedStack, PackageManager, ScriptName } from "./types";

const SCRIPT_NAMES: ScriptName[] = [
  "check",
  "lint",
  "typecheck",
  "test",
  "test:unit",
  "build",
  "test:e2e",
];

export async function detectRepo(repoPath: string): Promise<DetectedStack> {
  const packageJsonPath = join(repoPath, "package.json");
  const packageJsonText = await readText(packageJsonPath);
  const packageJson = parsePackageJson(packageJsonText);
  const packageManager = await detectPackageManager(repoPath, packageJson);
  const scripts = detectScripts(packageJson);
  const workflows = await detectGitHubActionsWorkflows(repoPath);

  return {
    packageManager: packageManager.name,
    packageManagerSource: packageManager.source,
    defaultBranch: detectDefaultBranch(repoPath),
    scripts,
    hasPackageJson: packageJson !== null,
    hasDockerfile: await hasDockerfile(repoPath),
    hasGitHubActionsWorkflows: workflows.length > 0,
    deploymentWorkflows: workflows.filter(isDeploymentWorkflowName),
    frameworks: detectFrameworks(packageJson),
  };
}

/**
 * Resolves the repository's default branch, which may differ from the branch
 * currently checked out (e.g. a feature branch or a detached HEAD). Priority:
 *   1. The local mirror of the remote's HEAD symref (`refs/remotes/origin/HEAD`),
 *      set by `git clone` / `git remote set-head origin -a`. This is authoritative
 *      remote metadata and does not depend on what is currently checked out.
 *   2. The checked-out branch, as a documented fallback for repositories with no
 *      configured remote (e.g. a freshly `git init`'d project).
 *   3. "main", if neither is available (e.g. detached HEAD with no remote).
 */
function detectDefaultBranch(repoPath: string): string {
  return resolveOriginDefaultBranch(repoPath) ?? resolveCurrentBranch(repoPath) ?? "main";
}

function resolveOriginDefaultBranch(repoPath: string): string | null {
  const result = spawnSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
  });
  if (result.status !== 0) return null;
  const [, branch] = result.stdout.trim().match(/^origin\/(.+)$/) ?? [];
  return branch || null;
}

function resolveCurrentBranch(repoPath: string): string | null {
  const currentBranch = spawnSync("git", ["branch", "--show-current"], {
    cwd: repoPath,
    encoding: "utf8",
  }).stdout.trim();
  return currentBranch || null;
}

function parsePackageJson(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function detectPackageManager(
  repoPath: string,
  packageJson: Record<string, unknown> | null,
): Promise<{ name: PackageManager; source: string }> {
  const packageManagerField = packageJson?.packageManager;
  if (typeof packageManagerField === "string") {
    const [name = ""] = packageManagerField.split("@");
    if (isPackageManager(name)) {
      return { name, source: "package.json#packageManager" };
    }
  }

  const lockfiles: Array<[string, PackageManager]> = [
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
    ["npm-shrinkwrap.json", "npm"],
  ];

  for (const [lockfile, name] of lockfiles) {
    if (await exists(join(repoPath, lockfile))) {
      return { name, source: lockfile };
    }
  }

  return { name: packageJson ? "npm" : "unknown", source: packageJson ? "package.json" : "none" };
}

function isPackageManager(value: string): value is PackageManager {
  return value === "bun" || value === "npm" || value === "pnpm" || value === "yarn";
}

function detectScripts(packageJson: Record<string, unknown> | null): ScriptName[] {
  const scripts = packageJson?.scripts;
  if (!scripts || typeof scripts !== "object") return [];
  return SCRIPT_NAMES.filter((name) => typeof (scripts as Record<string, unknown>)[name] === "string");
}

function detectFrameworks(packageJson: Record<string, unknown> | null): string[] {
  const dependencies = {
    ...readObject(packageJson?.dependencies),
    ...readObject(packageJson?.devDependencies),
  };
  const known = ["nuxt", "next", "vite", "react", "vue", "svelte", "astro", "solid-js"];
  return known.filter((name) => dependencies[name]);
}

function readObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

async function hasDockerfile(repoPath: string): Promise<boolean> {
  try {
    const entries = await readdir(repoPath);
    return entries.some((entry) => entry === "Dockerfile" || entry.startsWith("Dockerfile."));
  } catch {
    return false;
  }
}

async function detectGitHubActionsWorkflows(repoPath: string): Promise<string[]> {
  try {
    const entries = await readdir(join(repoPath, ".github", "workflows"));
    return entries.filter((entry) => entry.endsWith(".yml") || entry.endsWith(".yaml")).sort();
  } catch {
    return [];
  }
}

function isDeploymentWorkflowName(entry: string): boolean {
  const name = entry.replace(/\.(ya?ml)$/i, "").toLowerCase();
  const segments = name.split(/[-_.]+/).filter(Boolean);
  return name.includes("deploy")
    || segments.includes("cd")
    || (segments.includes("release") && !segments.some((segment) => segment === "notes" || segment === "drafter"));
}
