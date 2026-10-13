import { readFileSync } from "node:fs";

export const FILE_LINES_CHECK = "check";

/** Embed the local checker so consumers need neither this package nor dependencies. */
export function renderFileLinesSteps(): string {
  const checker = readFileSync(new URL("../scripts/file-lines.mjs", import.meta.url), "utf8");
  const command = [
    "node --input-type=module <<'QUALITY_FILE_LINES'",
    checker.trimEnd(),
    "await runFileLineCheck(process.cwd());",
    "QUALITY_FILE_LINES",
  ].join("\n").split("\n").map((line) => line ? `          ${line}` : "").join("\n");

  return `      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Enforce 1,000 lines per source file
        shell: bash
        working-directory: \${{ github.workspace }}
        run: |
${command}
`;
}
