import { expect, test } from "bun:test";
import { parse } from "yaml";
import { claudeWorkflowDrift, repairClaudeWorkflow } from "../src/plan";
import { renderClaudeWorkflow } from "../src/templates";

test.each([undefined, 1, 20])("repairs shallow checkout depth %s without changing review pins or authentication", depth => {
  let workflow = renderClaudeWorkflow().replace("anthropics/claude-code-action@v1", "anthropics/claude-code-action@v1.0.262");
  workflow = depth === undefined ? workflow.replace("        with:\n          fetch-depth: 0\n", "") : workflow.replace("fetch-depth: 0", `fetch-depth: ${depth}`);
  expect(claudeWorkflowDrift(workflow)).toContain("full git history");
  const repaired = repairClaudeWorkflow(workflow)!;
  const steps = parse(repaired).jobs.claude.steps;
  expect(steps[0].with["fetch-depth"]).toBe(0);
  expect(steps[1].uses).toBe("anthropics/claude-code-action@v1.0.262");
  expect(steps[1].with.claude_code_oauth_token).toBe("${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}");
  expect(claudeWorkflowDrift(repaired)).toBeNull();
  expect(repairClaudeWorkflow(repaired)).toBe(repaired);
});

test("adds a full checkout before a managed review action when none exists", () => {
  const workflow = renderClaudeWorkflow().replace("      - name: Checkout\n        uses: actions/checkout@v7\n        with:\n          fetch-depth: 0\n", "");
  const repaired = repairClaudeWorkflow(workflow)!;
  expect(parse(repaired).jobs.claude.steps[0]).toMatchObject({ uses: "actions/checkout@v7", with: { "fetch-depth": 0 } });
  expect(claudeWorkflowDrift(repaired)).toBeNull();
});
