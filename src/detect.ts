import { readdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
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

const REMOTE_HEAD_TIMEOUT_MS = 5_000;

export async function detectRepo(repoPath: string): Promise<DetectedStack> {
  const packageJsonPath = join(repoPath, "package.json");
  const packageJsonText = await readText(packageJsonPath);
  const packageJson = parsePackageJson(packageJsonText);
  const packageManager = await detectPackageManager(repoPath, packageJson);
  const scripts = detectScripts(packageJson);
  const workflows = await detectGitHubActionsWorkflows(repoPath);
  const dokkuDockerfile = process.env.DOKKU_DOCKERFILE?.trim();

  return {
    packageManager: packageManager.name,
    packageManagerSource: packageManager.source,
    ...(packageManager.version ? { packageManagerVersion: packageManager.version } : {}),
    ...(packageManager.versionError ? { packageManagerVersionError: packageManager.versionError } : {}),
    defaultBranch: detectDefaultBranch(repoPath),
    scripts,
    hasPackageJson: packageJson !== null,
    hasDockerfile: await hasDockerfile(repoPath),
    ...(dokkuDockerfile ? { dokkuDockerfile } : {}),
    hasGitHubActionsWorkflows: workflows.length > 0,
    deploymentWorkflows: workflows.filter(isDeploymentWorkflowName),
    frameworks: detectFrameworks(packageJson),
  };
}

/**
 * Resolves the repository's default branch, which may differ from the branch
 * currently checked out (e.g. a feature branch or a detached HEAD). Priority:
 *   1. The live `origin` HEAD symref, queried directly from the remote so a missing
 *      or stale local `refs/remotes/origin/HEAD` cannot select the wrong branch.
 *   2. The cached remote HEAD, as an availability fallback when the live remote is
 *      temporarily unavailable or does not advertise HEAD.
 *   3. The checked-out branch, then "main", when no remote metadata is available.
 */
function detectDefaultBranch(repoPath: string): string {
  if (!isGitRoot(repoPath)) return "main";
  if (hasOriginRemote(repoPath)) {
    const defaultBranch = resolveLiveOriginDefaultBranch(repoPath) ?? resolveCachedOriginDefaultBranch(repoPath);
    if (defaultBranch) return defaultBranch;
  }
  return resolveCurrentBranch(repoPath) ?? "main";
}

function isGitRoot(repoPath: string): boolean {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: repoPath,
    encoding: "utf8",
  });
  if (result.status !== 0) return false;
  try {
    return realpathSync(resolve(result.stdout.trim())) === realpathSync(resolve(repoPath));
  } catch {
    return false;
  }
}

function hasOriginRemote(repoPath: string): boolean {
  return spawnSync("git", ["remote", "get-url", "origin"], { cwd: repoPath }).status === 0;
}

function resolveLiveOriginDefaultBranch(repoPath: string): string | null {
  const result = spawnSync("git", ["ls-remote", "--symref", "origin", "HEAD"], {
    cwd: repoPath,
    encoding: "utf8",
    timeout: REMOTE_HEAD_TIMEOUT_MS,
  });
  if (result.status !== 0) return null;
  const [, branch] = result.stdout.match(/^ref: refs\/heads\/(.+)\tHEAD$/m) ?? [];
  return branch || null;
}

function resolveCachedOriginDefaultBranch(repoPath: string): string | null {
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
): Promise<{ name: PackageManager; source: string; version?: string; versionError?: string }> {
  const packageManagerField = packageJson?.packageManager;
  if (typeof packageManagerField === "string") {
    const separator = packageManagerField.indexOf("@");
    const name = separator === -1 ? packageManagerField : packageManagerField.slice(0, separator);
    const version = separator === -1 ? "" : packageManagerField.slice(separator + 1);
    if (isPackageManager(name)) {
      if (name !== "pnpm") {
        return {
          name,
          source: "package.json#packageManager",
          ...(isExactVersion(version) ? { version } : {}),
        };
      }
      if (isExactVersion(version)) {
        return { name, source: "package.json#packageManager", version };
      }
      return {
        name,
        source: "package.json#packageManager",
        versionError: `package.json#packageManager must pin pnpm to an exact version (for example, pnpm@10.0.0); received ${JSON.stringify(packageManagerField)}.`,
      };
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
      if (name === "yarn") {
        const yarnLock = await readText(join(repoPath, lockfile));
        return /^# yarn lockfile v1\s*$/m.test(yarnLock ?? "")
          ? { name, source: lockfile, version: "1" }
          : { name, source: lockfile };
      }
      return name === "pnpm"
        ? { name, source: lockfile, version: "10" }
        : { name, source: lockfile };
    }
  }

  return { name: packageJson ? "npm" : "unknown", source: packageJson ? "package.json" : "none" };
}

function isExactVersion(value: string): boolean {
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value);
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
