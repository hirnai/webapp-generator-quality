#!/usr/bin/env bun
import { applyRepo } from "./apply";
import { inspectRepo, planRepo } from "./plan";
import type { Profile } from "./types";

type Command = "inspect" | "plan" | "apply";

async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return;
  }

  if (args.namespace !== "quality" || !isCommand(args.command) || !args.repo) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  const report =
    args.command === "inspect"
      ? await inspectRepo(args.repo)
      : args.command === "plan"
        ? await planRepo(args.repo, { profile: args.profile ?? "standard", includeContent: true })
        : await applyRepo(args.repo, args.profile ?? "standard", args.dryRun);

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

function parseArgs(argv: string[]) {
  const [namespace, command, repo, ...rest] = argv;
  let profile: Profile | undefined;
  let dryRun = false;
  let json = false;
  let help = false;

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
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { namespace, command, repo, profile, dryRun, json, help };
}

function isCommand(value: string | undefined): value is Command {
  return value === "inspect" || value === "plan" || value === "apply";
}

function isProfile(value: string | undefined): value is Profile {
  return value === "minimal" || value === "standard" || value === "secure";
}

function printHelp(): void {
  process.stdout.write(`Usage:
  bun run src/cli.ts quality inspect <repo> --json
  bun run src/cli.ts quality plan <repo> --profile standard --json
  bun run src/cli.ts quality apply <repo> --profile standard [--dry-run]

Profiles:
  minimal   CI + Dependabot + PR template
  standard  minimal + dependency review + Claude review docs + SECURITY/CODEOWNERS
  secure    standard + manual CodeQL, secret scanning, and ruleset recommendations
`);
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
