export type CommandResult = { stdout: string; stderr: string; exitCode: number };

export type CommandRequest = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
};

export type CommandExecutor = (request: CommandRequest) => Promise<CommandResult>;

export type GitHubClientOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  executor?: CommandExecutor;
};

export type GitHubErrorKind = "auth" | "permission" | "network" | "timeout" | "cancelled" | "invalid-json" | "command";

export class GitHubClientError extends Error {
  constructor(
    message: string,
    readonly kind: GitHubErrorKind,
    readonly operation: string,
    readonly result?: CommandResult,
  ) {
    super(message);
    this.name = "GitHubClientError";
  }
}

export class GitHubClient {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly signal?: AbortSignal;
  private readonly executor: CommandExecutor;

  constructor(options: GitHubClientOptions) {
    this.cwd = options.cwd;
    this.env = { ...(options.env ?? process.env) };
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.signal = options.signal;
    this.executor = options.executor ?? executeCommand;
  }

  async preflight(): Promise<void> {
    const version = await this.gh(["--version"], { throwOnError: false });
    if (version.exitCode !== 0) throw new GitHubClientError("GitHub CLI `gh` is required for github policy commands.", "command", "gh --version", version);
    const auth = await this.gh(["auth", "status"], { throwOnError: false });
    if (auth.exitCode !== 0) throw new GitHubClientError("GitHub CLI is not authenticated. Run `gh auth login` and try again.", "auth", "gh auth status", auth);
  }

  async gh(args: string[], options: { stdin?: string; throwOnError?: boolean; timeoutMs?: number } = {}): Promise<CommandResult> {
    // Keep arguments (which may include variable values) out of errors and reports.
    const operation = `gh ${args[0] ?? ""}`.trim();
    const result = await this.executor({
      command: "gh", args, cwd: this.cwd, env: this.env, stdin: options.stdin,
      timeoutMs: options.timeoutMs ?? this.timeoutMs, signal: this.signal,
    });
    if (options.throwOnError !== false && result.exitCode !== 0) throw githubError(operation, result);
    return result;
  }

  api(args: string[], options: { stdin?: string; throwOnError?: boolean } = {}): Promise<CommandResult> {
    return this.gh(["api", ...args], options);
  }

  async json<T>(args: string[], label: string, validate: (value: unknown) => value is T): Promise<T> {
    const result = await this.gh(args);
    return parseGitHubJson(result.stdout, label, validate);
  }

  async apiJson<T>(args: string[], label: string, validate: (value: unknown) => value is T): Promise<T> {
    const result = await this.api(args);
    return parseGitHubJson(result.stdout, label, validate);
  }

  async apiPages<T>(path: string, label: string, validateItem: (value: unknown) => value is T): Promise<T[]> {
    const value = await this.apiJson<unknown[]>([path, "--paginate", "--slurp"], label, Array.isArray);
    if (value.some(page => !isRecord(page) || !Array.isArray(page[label]) || (page[label] as unknown[]).some(item => !validateItem(item)))) {
      throw new GitHubClientError(`Invalid ${label} response from GitHub CLI.`, "invalid-json", `gh api ${path}`);
    }
    return value.flatMap(page => (page as Record<string, unknown>)[label] as T[]);
  }

  async command(command: string, args: string[], options: { cwd?: string; operation?: string } = {}): Promise<CommandResult> {
    const result = await this.executor({ command, args, cwd: options.cwd ?? this.cwd, env: this.env, timeoutMs: this.timeoutMs, signal: this.signal });
    if (result.exitCode !== 0) throw githubError(options.operation ?? command, result);
    return result;
  }
}

export function parseGitHubJson<T>(text: string, label: string, validate: (value: unknown) => value is T): T {
  let value: unknown;
  try { value = JSON.parse(text); } catch {
    throw new GitHubClientError(`Could not parse ${label} response from GitHub CLI.`, "invalid-json", label);
  }
  if (!validate(value)) throw new GitHubClientError(`Invalid ${label} response from GitHub CLI.`, "invalid-json", label);
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function githubError(operation: string, result: CommandResult): GitHubClientError {
  const detail = sanitize([result.stderr, result.stdout].filter(Boolean).join("\n"));
  const kind: GitHubErrorKind = result.exitCode === 124 ? "timeout"
    : result.exitCode === 130 ? "cancelled"
    : /HTTP 403|status code 403|"status"\s*:\s*"403"|Resource not accessible|Must have admin rights/.test(detail) ? "permission"
    : /Could not resolve host|Failed to connect/.test(detail) ? "network" : "command";
  const prefix = kind === "permission" ? "was denied by GitHub permissions" : kind === "network" ? "failed due to a network error" : "failed";
  return new GitHubClientError(`${operation} ${prefix}. ${detail}`.trim(), kind, operation, result);
}

function sanitize(value: string): string {
  return value.replace(/(?:gh[opsu]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/g, "[redacted]").trim();
}

export const executeCommand: CommandExecutor = async request => {
  if (request.signal?.aborted) return { stdout: "", stderr: "Command cancelled.", exitCode: 130 };
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([request.command, ...request.args], {
      cwd: request.cwd, env: request.env, stdin: request.stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe",
    });
  } catch (error) {
    return { stdout: "", stderr: error instanceof Error ? error.message : String(error), exitCode: 127 };
  }
  let timedOut = false;
  let cancelled = false;
  const kill = () => { if (!cancelled && !timedOut) { cancelled = true; child.kill(); } };
  request.signal?.addEventListener("abort", kill, { once: true });
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, request.timeoutMs);
  try {
    if (request.stdin !== undefined && child.stdin && typeof child.stdin !== "number") {
      try {
        child.stdin.write(request.stdin);
        await child.stdin.flush();
        child.stdin.end();
      } catch {
        // The process may exit, time out, or be cancelled while stdin is being flushed.
        // Its exit result below remains the authoritative structured outcome.
      }
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout && typeof child.stdout !== "number" ? new Response(child.stdout).text() : "",
      child.stderr && typeof child.stderr !== "number" ? new Response(child.stderr).text() : "",
      child.exited,
    ]);
    return { stdout, stderr: timedOut ? "Command timed out." : cancelled ? "Command cancelled." : stderr, exitCode: timedOut ? 124 : cancelled ? 130 : exitCode };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", kill);
  }
};
