import { describe, expect, test } from "bun:test";
import { codeQualityWorkflowDrift, repairCodeQualityWorkflow } from "../src/code-quality-workflow";

const ci = `name: CI
on:
  pull_request:
  push:
    branches: [main]
jobs:
  repo-checks:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: actions/setup-python@v7
        with:
          python-version: "3.12"
      - name: Test project
        working-directory: metadrive-sidecar
        run: python -m unittest -v
`;

describe("custom project CI job selection", () => {
  test("repairs repo-checks without changing its job ID, checkout or project steps", () => {
    expect(codeQualityWorkflowDrift(ci)).not.toBeNull();
    const repaired = repairCodeQualityWorkflow(ci)!;
    expect(repaired).toContain("  repo-checks:\n");
    expect(repaired).toContain("          fetch-depth: 0\n");
    expect(repaired).toContain(ci.slice(ci.indexOf("      - uses: actions/setup-python")));
    expect(repaired).toContain("# BEGIN managed source file limit");
    expect(codeQualityWorkflowDrift(repaired)).toBeNull();
    expect(repairCodeQualityWorkflow(repaired)).toBe(repaired);
  });

  test.each([
    "    if: false\n", "    continue-on-error: true\n", "    strategy:\n      matrix: ${{ fromJSON(needs.setup.outputs.matrix) }}\n"
  ])("does not relax job safety: %s", restriction => {
    expect(repairCodeQualityWorkflow(ci.replace("  repo-checks:\n", "  repo-checks:\n" + restriction))).toBeNull();
  });

  test("rejects alternate checkouts and ambiguous jobs", () => {
    expect(repairCodeQualityWorkflow(ci.replace("fetch-depth: 0", "path: other"))).toBeNull();
    const job = ci.slice(ci.indexOf("  repo-checks:"));
    expect(repairCodeQualityWorkflow(ci + job.replace("repo-checks:", "second-checks:"))).toBeNull();
  });

  test("does not bypass an unsafe preferred job using another job", () => {
    expect(repairCodeQualityWorkflow(ci + "  check:\n    if: false\n    steps: []\n")).toBeNull();
  });
});
