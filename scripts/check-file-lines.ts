import { fileURLToPath } from "node:url";
import { runFileLineCheck } from "./file-lines.mjs";

export { checkFileLines, countLines, MAX_FILE_LINES } from "./file-lines.mjs";

if (import.meta.main) {
  await runFileLineCheck(fileURLToPath(new URL("..", import.meta.url)));
}
