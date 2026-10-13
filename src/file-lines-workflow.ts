import { readFileSync } from "node:fs";

export const FILE_LINES_CHECK = "file-lines";

/** Embed the local checker so consumers need neither this package nor dependencies. */
export function renderFileLinesWorkflow(): string {
  const checker = readFileSync(new URL("../scripts/file-lines.mjs", import.meta.url), "utf8");
  const command = [
    "node --input-type=module <<'QUALITY_FILE_LINES'",
    checker.trimEnd(),
    "await runFileLineCheck(process.cwd());",
    "QUALITY_FILE_LINES",
  ].join("\n").split("\n").map((line) => `          ${line}`).join("\n");

  return `# Managed by webapp-generator quality. Safe to regenerate.
name: File Line Limit

on:
  pull_request:
  push:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  ${FILE_LINES_CHECK}:
    name: ${FILE_LINES_CHECK}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - name: Checkout
        uses: actions/checkout@v7
      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Enforce 1,000 lines per source file
        shell: bash
        run: |
${command}
`;
}
