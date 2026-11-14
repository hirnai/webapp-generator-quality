import { describe, expect, test } from "bun:test";
import { inspectHybridPrerequisite, shouldAttachHybridPrerequisite } from "../src/hybrid";

const sha = "a".repeat(40);
const workflow = `name: Claude Code
on:
  issue_comment:
    types: [created]
jobs:
  review:
    steps:
      - uses: anthropics/claude-code-action@v1
        with:
          claude_code_oauth_token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
`;
const responses = (value = workflow) => [
  JSON.stringify({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } }),
  JSON.stringify({ sha }),
  JSON.stringify({ encoding: "base64", content: Buffer.from(value).toString("base64") }),
  JSON.stringify({ name: "CLAUDE_CODE_OAUTH_TOKEN" }),
  "b".repeat(40),
];

describe("hybrid prerequisite inspection", () => {
  test.each([
    ["inspect", { command: "inspect", dryRun: false, report: {} }, true],
    ["no-op apply", { command: "apply", dryRun: false, report: { plannedFileChanges: [], appliedFileChanges: [] } }, true],
    ["apply with preserved files", { command: "apply", dryRun: false, report: {
      plannedFileChanges: [{ action: "preserve", status: "skipped" }],
      appliedFileChanges: [{ action: "preserve", status: "unchanged" }],
    } }, true],
    ["apply with changes", { command: "apply", dryRun: false, report: {
      plannedFileChanges: [{ action: "create", status: "planned" }],
      appliedFileChanges: [{ action: "create", status: "applied" }],
    } }, false],
    ["apply with manual actions", { command: "apply", dryRun: false, report: {
      plannedFileChanges: [{ action: "manual", status: "skipped" }],
      appliedFileChanges: [{ action: "manual", status: "skipped" }],
    } }, false],
    ["dry-run apply", { command: "apply", dryRun: true, report: { plannedFileChanges: [], appliedFileChanges: [] } }, false],
    ["plan", { command: "plan", dryRun: false, report: { plannedFileChanges: [], appliedFileChanges: [] } }, false],
  ])("attaches prerequisite evidence only for %s", (_label, input, expected) => {
    expect(shouldAttachHybridPrerequisite(input as Parameters<typeof shouldAttachHybridPrerequisite>[0])).toBe(expected);
  });

  test("attests an unmarked workflow with the pinned issue-comment route and secret metadata", async () => {
    const values = responses();
    const commands: string[][] = [];
    const result = await inspectHybridPrerequisite(".", async (args) => {
      commands.push(args);
      return values.shift()!;
    });
    expect(result.qualityPrerequisite?.defaultBranchSha).toBe(sha);
    expect(result.qualityPrerequisite?.authentication.status).toBe("pass");
    expect(commands[2]?.[2]).toEndWith(`?ref=${sha}`);
    expect(commands[3]?.[2]).toEndWith("/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN");
  });

  test.each([0, 1, 2, 3, 4])("omits evidence if inspection step %s is unavailable", async (failed) => {
    const values = responses();
    let index = 0;
    const result = await inspectHybridPrerequisite(".", async () => {
      if (index++ === failed) throw new Error("Denied");
      return values.shift()!;
    });
    expect(result).toEqual({});
  });

  test("does not certify commented-out workflow instructions", async () => {
    const values = responses();
    values[2] = JSON.stringify({ encoding: "base64", content: Buffer.from(workflow.replace("- uses:", "# uses:")).toString("base64") });
    expect(await inspectHybridPrerequisite(".", async () => values.shift()!)).toEqual({});
  });

  test("does not certify malformed YAML", async () => {
    const values = responses("on: [");
    expect(await inspectHybridPrerequisite(".", async () => values.shift()!)).toEqual({});
  });

  test("does not certify a workflow without the issue-comment trigger", async () => {
    const values = responses(workflow.replace("  issue_comment:\n    types: [created]\n", ""));
    expect(await inspectHybridPrerequisite(".", async () => values.shift()!)).toEqual({});
  });

  test("does not certify a disabled Claude job", async () => {
    const values = responses(workflow.replace("  review:\n    steps:", "  review:\n    if: false\n    steps:"));
    expect(await inspectHybridPrerequisite(".", async () => values.shift()!)).toEqual({});
  });

  test.each([
    ["scalar", "on: issue_comment"],
    ["array", "on:\n  - issue_comment"],
  ])("accepts %s syntax for the issue-comment trigger", async (_label, trigger) => {
    const values = responses(workflow.replace("on:\n  issue_comment:\n    types: [created]", trigger));
    expect((await inspectHybridPrerequisite(".", async () => values.shift()!)).qualityPrerequisite?.defaultBranchSha).toBe(sha);
  });

  test("does not certify missing secret metadata", async () => {
    const values = responses();
    values[3] = '{}';
    expect(await inspectHybridPrerequisite(".", async () => values.shift()!)).toEqual({});
  });
});
