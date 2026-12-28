import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeWorkflowDrift, repairClaudeWorkflow } from "../src/plan";
import {
  renderCiWorkflow,
  renderClaudeWorkflow,
  renderDependencyReviewWorkflow,
  renderDokkuDeployWorkflow,
} from "../src/templates";
import type { DetectedStack } from "../src/types";

const detected: DetectedStack = {
  packageManager: "bun",
  packageManagerSource: "bun.lock",
  scripts: ["test"],
  hasPackageJson: true,
  hasDockerfile: false,
  hasGitHubActionsWorkflows: true,
  deploymentWorkflows: [],
  defaultBranch: "main",
  frameworks: [],
};

function workflow(permissions = ""): string {
  return [
    "# Managed by webapp-generator quality. Safe to regenerate.",
    "name: Code Review",
    "on:",
    "  issue_comment:",
    "    types: [created]",
    permissions,
    "jobs:",
    "  claude:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v7",
    "        with:",
    "          fetch-depth: 0",
    "      - uses: anthropics/claude-code-action@v1",
    "",
  ].filter((line) => line !== "").join("\n") + "\n";
}

function actionlint(contents: string[]): void {
  const directory = mkdtempSync(join(tmpdir(), "quality-actionlint-"));
  try {
    const paths = contents.map((content, index) => {
      const path = join(directory, `${index}.yaml`);
      writeFileSync(path, content);
      return path;
    });
    const result = Bun.spawnSync([
      "go", "run", "github.com/rhysd/actionlint/cmd/actionlint@v1.7.12",
      "-shellcheck=",
      "-pyflakes=",
      ...paths,
    ]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

describe("managed Code Review workflow permissions", () => {
  test.each([
    ["absent", "", "permissions:\n  actions: read\n\njobs:"],
    ["missing action", "permissions:\n  contents: read", "  contents: read\n  actions: read"],
    ["none", "permissions:\n  contents: read\n  actions: none # repair me", "  actions: read # repair me"],
    ["inline none", "permissions: { contents: read, actions: none }", "permissions: { contents: read, actions: read }"],
    ["inline missing", "permissions: { contents: read }", "permissions: { contents: read, actions: read }"],
  ])("repairs %s permissions without disturbing unrelated content", (_name, permissions, expected) => {
    const original = workflow(permissions);
    const repaired = repairClaudeWorkflow(original);

    expect(repaired).not.toBeNull();
    expect(repaired).toContain(expected);
    expect(repaired).toContain("uses: anthropics/claude-code-action@v1");
    expect(repaired!.match(/actions:/g)).toHaveLength(1);
    expect(repairClaudeWorkflow(repaired!)).toBe(repaired);
    expect(claudeWorkflowDrift(repaired!)).toBeNull();
  });

  test.each(["read", "write"])("preserves an effective top-level actions: %s", (access) => {
    const original = workflow(`permissions:\n  contents: read\n  actions: ${access}`);
    expect(claudeWorkflowDrift(original)).toBeNull();
    expect(repairClaudeWorkflow(original)).toBe(original);
  });

  test("uses an effective job-level permission override", () => {
    const original = workflow().replace(
      "    runs-on:",
      "    permissions: { contents: read, actions: write }\n    runs-on:",
    );
    expect(claudeWorkflowDrift(original)).toBeNull();
    expect(repairClaudeWorkflow(original)).toBe(original);
  });

  test.each([
    "    permissions: {}\n",
    "    permissions:\n      contents: read\n",
    "    permissions: { actions: none }\n",
  ])("declines an ineffective job-level override", (override) => {
    const original = workflow("permissions: { contents: read }").replace("    runs-on:", override + "    runs-on:");
    expect(claudeWorkflowDrift(original)).toContain("permissions.actions");
    expect(repairClaudeWorkflow(original)).toBeNull();
  });

  test("declines a workflow that already has duplicate permission keys", () => {
    const original = workflow("permissions:\n  actions: none\n  actions: write");
    expect(repairClaudeWorkflow(original)).toBeNull();
  });
});

test("generated workflow fixtures pass strict GitHub Actions validation", () => {
  const repaired = [
    workflow(),
    workflow("permissions:\n  contents: read\n  actions: none"),
    workflow("permissions: { contents: read, actions: none }"),
  ].map((fixture) => repairClaudeWorkflow(fixture)!);
  actionlint([...repaired,
    renderCiWorkflow(detected),
    renderClaudeWorkflow(),
    renderDependencyReviewWorkflow(detected),
    renderDokkuDeployWorkflow(detected),
    renderDokkuDeployWorkflow({ ...detected, hasDockerfile: true }),
    renderDokkuDeployWorkflow({ ...detected, dokkuDockerfile: "docker/Dockerfile" }),
  ]);
}, 30_000);
