#!/usr/bin/env bun
import { deploymentReport } from "./deployment";
import { inspectHybridPrerequisite } from "./hybrid";
import { applyRepo } from "./apply";
import { applyGitHubPolicy, inspectGitHubPolicy, planGitHubPolicy } from "./github";
import { inspectRepoWithOptions, planRepo } from "./plan";
import type { DeployTarget, GitHubPolicyReport, Profile } from "./types";
import { PartialApplyError } from "./errors";

type Command = "inspect" | "plan" | "apply";
type Namespace = "quality" | "github" | "deployment";
let jsonOutputRequested = false;

async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  jsonOutputRequested = args.json;
  if (args.help) {
    printHelp();
    return;
  }

  if (!isNamespace(args.namespace) || !isCommand(args.command) || !args.repo) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  if (args.namespace === "deployment") {
    process.stdout.write(`${JSON.stringify(await deploymentReport(args.repo, args.command, args.dryRun), null, 2)}\n`);
    return;
  }

  if (args.namespace === "github") {
    if ((args.profile ?? "standard") !== "standard") {
      throw new Error("GitHub policy commands currently support only --profile standard.");
    }
    const report =
      args.command === "inspect"
        ? await inspectGitHubPolicy(args.repo, { profile: "standard", deployTarget: args.deployTarget })
        : args.command === "plan"
          ? await planGitHubPolicy(args.repo, { profile: "standard", deployTarget: args.deployTarget })
          : await applyGitHubPolicy(args.repo, {
              profile: "standard",
              deployTarget: args.deployTarget,
              dryRun: args.dryRun,
              claudeTokenEnv: args.claudeTokenEnv,
            });

    process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : renderGitHubHuman(report));
    return;
  }

  const report =
    args.command === "inspect"
      ? await inspectRepoWithOptions(args.repo, { deployTarget: args.deployTarget })
      : args.command === "plan"
        ? await planRepo(args.repo, { profile: args.profile ?? "standard", includeContent: true, deployTarget: args.deployTarget })
        : await applyRepo(args.repo, args.profile ?? "standard", args.dryRun, args.deployTarget);

  // Include this evidence on inspect reports and no-op apply reports only.
  // A changing apply must be merged and inspected again before it can be
  // treated as ready.
  const applyMadeNoChanges = args.command === "apply"
    && Array.isArray(report.plannedFileChanges)
    && report.plannedFileChanges.length === 0
    && Array.isArray(report.appliedFileChanges)
    && report.appliedFileChanges.length === 0;
  const shouldInspectPrerequisite = args.command === "inspect" || (!args.dryRun && applyMadeNoChanges);
  const evidence = shouldInspectPrerequisite ? await inspectHybridPrerequisite(args.repo) : {};
  process.stdout.write(`${JSON.stringify({ ...report, ...evidence }, null, 2)}\n`);
}

function parseArgs(argv: string[]) {
  const [namespace, command, repo, ...rest] = argv;
  let profile: Profile | undefined;
  let dryRun = false;
  let json = false;
  let help = false;
  let claudeTokenEnv: string | undefined;
  let deployTarget: DeployTarget | undefined;

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--profile") {
      const value = rest[index + 1];
      if (!isProfile(value)) {
        throw new Error(`Invalid --profile value: ${value ?? ""}`);
      }
      profile = value;
      index += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--claude-token-env") {
      const value = rest[index + 1];
      if (!value) {
        throw new Error("--claude-token-env requires an environment variable name.");
      }
      claudeTokenEnv = value;
      index += 1;
    } else if (arg === "--deploy") {
      const value = rest[index + 1];
      if (!isDeployTarget(value)) {
        throw new Error(`Invalid --deploy value: ${value ?? ""}`);
      }
      deployTarget = value;
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { namespace, command, repo, profile, dryRun, json, help, claudeTokenEnv, deployTarget };
}

function isCommand(value: string | undefined): value is Command {
  return value === "inspect" || value === "plan" || value === "apply";
}

function isNamespace(value: string | undefined): value is Namespace {
  return value === "quality" || value === "github" || value === "deployment";
}

function isProfile(value: string | undefined): value is Profile {
  return value === "minimal" || value === "standard" || value === "secure";
}

function isDeployTarget(value: string | undefined): value is DeployTarget {
  return value === "dokku";
}

function renderGitHubHuman(report: GitHubPolicyReport): string {
  const merge = report.plannedActions?.filter((action) => action.id === "repo_merge_settings" && action.status === "planned").length
    ? "planned"
    : report.checks.find((check) => check.id === "repo_merge_settings")?.status ?? "unknown";
  const protection = report.checks.find((check) => check.id === "branch_protection");
  const branch = protection?.details ?? "unknown";
  const proposedChanges = protection?.changes?.length ? protection.changes.join(", ") : "none";
  const secret = report.checks.find((check) => check.id === "claude_secret")?.status ?? "unknown";
  const dependency = report.checks.find((check) => check.id === "dependency_review")?.details ?? "unknown";
  const fileLines = report.checks.find((check) => check.id === "file_line_limit")?.details ?? "unknown";
  const variableInspection = report.detected.variableInspection.status === "success"
    ? "success"
    : `unknown (${report.detected.variableInspection.error})`;

  return `github quality ${report.profile}
repo: ${report.repo}
merge settings: ${merge}
branch protection: ${branch}
proposed protection changes: ${proposedChanges}
claude secret: ${secret}
dependency audit: ${dependency}
repository variable inspection: ${variableInspection}
file line limit: ${fileLines}
`;
}

function printHelp(): void {
  process.stdout.write(`Usage:
  bun run src/cli.ts deployment inspect <repo> --json
  bun run src/cli.ts deployment plan <repo> --json
  bun run src/cli.ts deployment apply <repo> [--dry-run]
  bun run src/cli.ts quality inspect <repo> --json
  bun run src/cli.ts quality plan <repo> --profile standard --json
  bun run src/cli.ts quality apply <repo> --profile standard [--dry-run]
  bun run src/cli.ts quality apply <repo> --profile standard --deploy dokku [--dry-run]
  bun run src/cli.ts github inspect <owner/repo> --profile standard --json
  bun run src/cli.ts github plan <owner/repo> --profile standard --json
  bun run src/cli.ts github apply <owner/repo> --profile standard [--dry-run] [--claude-token-env CLAUDE_CODE_OAUTH_TOKEN] --json
  bun run src/cli.ts github apply <owner/repo> --profile standard --deploy dokku --json

Profiles:
  minimal   CI + file line limit + Dependabot + PR template
  standard  minimal + dependency audit + Claude review docs + SECURITY/CODEOWNERS
  secure    standard + manual CodeQL, secret scanning, and ruleset recommendations

Deploy targets:
  dokku     optional GitHub Actions CD workflow for Dokku deploys after CI passes
            GitHub apply reads DOKKU_HOST, DOKKU_APP, optional DOKKU_USER, and
            DOKKU_SSH_PRIVATE_KEY from the environment when settings are missing
`);
}

main(process.argv.slice(2)).catch((error) => {
  if (error instanceof PartialApplyError) {
    if (jsonOutputRequested) {
      process.stdout.write(`${JSON.stringify(error.report, null, 2)}\n`);
    } else {
      const applyError = error.report.applyError;
      process.stderr.write(`${error.message}\n${applyError?.retry ?? "Inspect the target before retrying."}\n`);
    }
  } else {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  }
  process.exitCode = 1;
});
