import { describe, expect, test } from "bun:test";
import { inspectHybridPrerequisite } from "../src/hybrid";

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
const responses = () => [
  JSON.stringify({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } }),
  JSON.stringify({ sha }),
  JSON.stringify({ encoding: "base64", content: Buffer.from(workflow).toString("base64") }),
  JSON.stringify({ name: "CLAUDE_CODE_OAUTH_TOKEN" }),
  "b".repeat(40),
];

describe("hybrid prerequisite inspection", () => {
  test("attests the pinned default branch workflow and secret metadata", async () => {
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

  test("does not certify missing secret metadata", async () => {
    const values = responses();
    values[3] = '{}';
    expect(await inspectHybridPrerequisite(".", async () => values.shift()!)).toEqual({});
  });
});
