import { describe, expect, test } from "bun:test";
import { executeCommand, GitHubClient, GitHubClientError, githubError, type CommandRequest } from "../src/github-client";

describe("shared GitHub client", () => {
  test("merges a partial environment with the process environment", async () => {
    const client = new GitHubClient({ cwd: process.cwd(), env: { GITHUB_CLIENT_TEST_VALUE: "present" } });
    const result = await client.command(process.execPath, [
      "-e",
      "console.log(JSON.stringify({ path: process.env.PATH, value: process.env.GITHUB_CLIENT_TEST_VALUE }))",
    ]);

    expect(JSON.parse(result.stdout)).toEqual({ path: process.env.PATH, value: "present" });
  });

  test("passes explicit execution context and pagination to the injected executor", async () => {
    let request: CommandRequest | undefined;
    const controller = new AbortController();
    const client = new GitHubClient({
      cwd: "/work/repo",
      env: { GH_HOST: "example.test" },
      timeoutMs: 321,
      signal: controller.signal,
      executor: async value => {
        request = value;
        return { stdout: JSON.stringify([{ variables: [{ name: "DOKKU_HOST", value: "host" }] }]), stderr: "", exitCode: 0 };
      },
    });

    await expect(client.apiPages("repos/acme/app/actions/variables", "variables", isSetting)).resolves.toEqual([
      { name: "DOKKU_HOST", value: "host" },
    ]);
    expect(request).toMatchObject({
      command: "gh",
      args: ["api", "repos/acme/app/actions/variables", "--paginate", "--slurp"],
      cwd: "/work/repo",
      timeoutMs: 321,
      signal: controller.signal,
    });
    expect(request?.env.GH_HOST).toBe("example.test");
  });

  test("rejects malformed JSON consistently", async () => {
    const client = new GitHubClient({ cwd: "/work", executor: async () => ({ stdout: "not-json", stderr: "", exitCode: 0 }) });
    try {
      await client.apiJson(["repos/acme/app"], "repository", isObject);
      throw new Error("expected invalid JSON");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubClientError);
      expect((error as GitHubClientError).kind).toBe("invalid-json");
    }
  });

  test("returns structured, redacted permission errors", async () => {
    const client = new GitHubClient({ cwd: "/work", executor: async () => ({ stdout: "", stderr: "HTTP 403 for ghs_sensitive", exitCode: 1 }) });
    try {
      await client.api(["repos/acme/app"]);
      throw new Error("expected permission error");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubClientError);
      expect((error as GitHubClientError).kind).toBe("permission");
      expect(String(error)).not.toContain("ghs_sensitive");
    }
  });

  test("classifies timeout and cancellation from executor exit codes", () => {
    expect(githubError("gh api", { stdout: "", stderr: "HTTP 403 timed out", exitCode: 1 }).kind).toBe("permission");
    expect(githubError("gh api", { stdout: "", stderr: '{"message":"Forbidden","status":"403"}', exitCode: 1 }).kind).toBe("permission");
    expect(githubError("gh api", { stdout: "", stderr: "workflow run cancelled", exitCode: 1 }).kind).toBe("command");
    expect(githubError("gh api", { stdout: "", stderr: "", exitCode: 124 }).kind).toBe("timeout");
    expect(githubError("gh api", { stdout: "", stderr: "", exitCode: 130 }).kind).toBe("cancelled");
  });

  test("redacts all common GitHub token prefixes", () => {
    const error = githubError("gh api", { stdout: "", stderr: "gho_secret github_pat_secret", exitCode: 1 });
    expect(error.message).not.toContain("gho_secret");
    expect(error.message).not.toContain("github_pat_secret");
  });

  test("reports preflight command and authentication failures", async () => {
    const missing = new GitHubClient({ cwd: "/work", executor: async () => ({ stdout: "", stderr: "missing", exitCode: 127 }) });
    await expect(missing.preflight()).rejects.toMatchObject({ kind: "command", operation: "gh --version" });

    let call = 0;
    const unauthenticated = new GitHubClient({ cwd: "/work", executor: async () =>
      ++call === 1 ? { stdout: "gh version", stderr: "", exitCode: 0 } : { stdout: "", stderr: "denied", exitCode: 1 } });
    await expect(unauthenticated.preflight()).rejects.toMatchObject({ kind: "auth", operation: "gh auth status" });
  });

  test("classifies network failures", () => {
    expect(githubError("gh api", { stdout: "", stderr: "Could not resolve host: api.github.com", exitCode: 1 }).kind).toBe("network");
  });

  test("executeCommand bounds runtime and honors pre-cancellation", async () => {
    const request = { command: process.execPath, args: ["-e", "await Bun.sleep(1000)"], cwd: process.cwd(), env: process.env, timeoutMs: 20 };
    await expect(executeCommand(request)).resolves.toMatchObject({ exitCode: 124, stderr: "Command timed out." });

    const controller = new AbortController();
    controller.abort();
    await expect(executeCommand({ ...request, signal: controller.signal })).resolves.toMatchObject({ exitCode: 130, stderr: "Command cancelled." });
  });

  test("executeCommand arms its timeout before flushing stdin", async () => {
    const result = await executeCommand({
      command: process.execPath,
      args: ["-e", "await Bun.sleep(1000)"],
      cwd: process.cwd(),
      env: process.env,
      stdin: "x".repeat(1024 * 1024),
      timeoutMs: 20,
    });
    expect(result).toMatchObject({ exitCode: 124, stderr: "Command timed out." });
  });
});

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSetting(value: unknown): value is { name: string; value?: string } {
  return isObject(value) && typeof value.name === "string";
}
