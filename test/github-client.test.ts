import { describe, expect, test } from "bun:test";
import { GitHubClient, GitHubClientError, type CommandRequest } from "../src/github-client";

describe("shared GitHub client", () => {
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
});

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSetting(value: unknown): value is { name: string; value?: string } {
  return isObject(value) && typeof value.name === "string";
}
