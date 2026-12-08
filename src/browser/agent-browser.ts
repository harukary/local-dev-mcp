import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { randomUUID, createHash } from "node:crypto";

export const AGENT_BROWSER_VERSION = "0.45.0";
export const STABLE_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export class AgentBrowserError extends Error {
  constructor(readonly code: string, message: string, readonly outcome: "not_applied" | "unknown" = "not_applied") {
    super(message);
    this.name = "AgentBrowserError";
  }
}

const dependencyError = () => new AgentBrowserError("AGENT_BROWSER_UNAVAILABLE", "Install the pinned agent-browser platform package with pnpm install --frozen-lockfile.");
const localRequire = createRequire(import.meta.url);

export function nativePackageName(platform: string = process.platform, arch: string = process.arch, glibc = Boolean((process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header?.glibcVersionRuntime)): string {
  if (platform === "darwin" && ["arm64", "x64"].includes(arch)) return "@agent-browser/cli-darwin-" + arch;
  if (platform === "linux" && ["arm64", "x64"].includes(arch)) return "@agent-browser/cli-linux-" + arch + "-" + (glibc ? "gnu" : "musl");
  throw new AgentBrowserError("BROWSER_PLATFORM_UNSUPPORTED", "The local-dev agent-browser runtime supports macOS and Linux.");
}

/** Resolve only a lockfile-pinned native dependency. Never run the upstream
 * launcher, PATH binaries, postinstall downloads, or a different project's CLI. */
export async function resolveAgentBrowser(): Promise<string> {
  const native = nativePackageName();
  try {
    const manifest = localRequire.resolve("agent-browser/package.json");
    const installed = JSON.parse(await readFile(manifest, "utf8"));
    if (installed.name !== "agent-browser" || installed.version !== AGENT_BROWSER_VERSION) throw dependencyError();
    const nativeManifest = createRequire(await realpath(manifest)).resolve(native + "/package.json");
    const pkg = JSON.parse(await readFile(nativeManifest, "utf8"));
    if (pkg.name !== native || pkg.version !== AGENT_BROWSER_VERSION) throw dependencyError();
    const executable = await realpath(join(dirname(nativeManifest), "bin", "agent-browser"));
    if (!(await stat(executable)).isFile()) throw dependencyError();
    await access(executable, constants.X_OK);
    return executable;
  } catch {
    throw dependencyError();
  }
}

/** No MCP credentials, project .env, browser configuration, proxy credentials,
 * or agent-browser provider/state overrides enter a browser subprocess. */
export function browserChildEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    ["HOME", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "PATH", "LANG", "__CF_USER_TEXT_ENCODING", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"].includes(key) || key.startsWith("LC_")
  ));
}

export function localBrowserNamespace(root: string): string {
  return "ld" + createHash("sha256").update(root).digest("hex").slice(0, 12);
}

export function newAgentSession(): string { return "s" + randomUUID().replaceAll("-", "").slice(0, 24); }

type ProcessResult = { stdout: string; exitCode: number | null };
type ProcessOptions = { timeoutMs?: number; stdin?: string; signal?: AbortSignal };

async function nativeProcess(executable: string, argv: string[], options: ProcessOptions = {}): Promise<ProcessResult> {
  const timeout = options.timeoutMs ?? 90_000;
  if (options.signal?.aborted) throw new AgentBrowserError("BROWSER_CANCELLED", "Browser operation was cancelled before starting.");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, argv, { env: browserChildEnvironment(), stdio: ["pipe", "pipe", "pipe"], cwd: dirname(executable) });
    let bytes = 0, settled = false;
    const chunks: Buffer[] = [];
    const finish = (error?: AgentBrowserError, exitCode?: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve({ stdout: Buffer.concat(chunks).toString("utf8"), exitCode: exitCode ?? null });
    };
    const interrupt = (code: string) => {
      child.kill("SIGTERM");
      finish(new AgentBrowserError(code, "Browser command outcome could not be verified. Inspect the session before retrying.", "unknown"));
    };
    const abort = () => interrupt("BROWSER_CANCELLED");
    const timer = setTimeout(() => interrupt("BROWSER_COMMAND_TIMEOUT"), timeout);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 512 * 1024) interrupt("BROWSER_OUTPUT_LIMIT");
      else chunks.push(chunk);
    });
    // Drain stderr without logging browser data, input operands or URLs.
    child.stderr.resume();
    child.stdin.on("error", () => { /* process exit is handled separately */ });
    child.on("error", () => finish(dependencyError()));
    child.on("close", (code) => finish(undefined, code));
    child.stdin.end(options.stdin);
  });
}

type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject { return value !== null && typeof value === "object" && !Array.isArray(value); }

export type NativeInvocation = ProcessOptions & { port?: number; metadata?: boolean; chromeExecutable?: string };

export class AgentBrowser {
  constructor(readonly executable: string, readonly namespace: string, readonly session: string, readonly config: string) {
    if (!/^ld[a-f0-9]{12}$/.test(namespace) || !/^s[a-f0-9]{24}$/.test(session)) throw new AgentBrowserError("BROWSER_IDENTITY_INVALID", "Invalid managed browser identity.");
  }

  async raw(command: readonly string[], options: NativeInvocation = {}): Promise<unknown> {
    const args = ["--config", this.config, "--namespace", this.namespace, "--session", this.session, "--json"];
    if (!options.metadata) {
      args.push("--no-auto-connect", "--no-auto-dialog", "--idle-timeout", "0", "--content-boundaries", "--max-output", "32000");
      if (options.port !== undefined) {
        if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new AgentBrowserError("BROWSER_ENDPOINT_INVALID", "Invalid verified debugger port.");
        args.push("--cdp", String(options.port), "--pin-tab");
      } else if (options.chromeExecutable) args.push("--executable-path", options.chromeExecutable);
    }
    const result = await nativeProcess(this.executable, [...args, ...command], options);
    let decoded: unknown;
    try { decoded = JSON.parse(result.stdout); }
    catch { throw new AgentBrowserError("BROWSER_OUTPUT_INVALID", "Browser output could not be verified. Do not retry a mutation blindly.", "unknown"); }
    if (Array.isArray(decoded) && command[0] === "batch") return decoded;
    if (!object(decoded) || decoded.success !== true || !object(decoded.data) || result.exitCode !== 0) {
      const nativeCode = object(decoded) && typeof decoded.code === "string" ? decoded.code : "";
      const code = nativeCode === "tab_gone" ? "BROWSER_TAB_GONE" : "BROWSER_ACTION_FAILED";
      // Report the typed command, not page-controlled error strings or arguments.
      const verb = command[0] && /^[a-z-]+$/.test(command[0]) ? command[0] : "command";
      throw new AgentBrowserError(code, "agent-browser " + verb + " failed. Inspect the owned tab before retrying.", "unknown");
    }
    return decoded.data;
  }

  async run(command: readonly string[], options: NativeInvocation = {}): Promise<JsonObject> {
    const data = await this.raw(command, options);
    if (!object(data)) throw new AgentBrowserError("BROWSER_OUTPUT_INVALID", "Expected a structured browser result.", "unknown");
    return data;
  }

  async info(): Promise<JsonObject> {
    const data = await this.run(["session", "info"], { metadata: true, timeoutMs: 5000 });
    if (data.namespace !== this.namespace || data.session !== this.session || typeof data.active !== "boolean" || (data.active && data.version !== AGENT_BROWSER_VERSION))
      throw new AgentBrowserError("BROWSER_IDENTITY_INVALID", "Browser daemon identity could not be verified.", "unknown");
    return data;
  }
}

export async function checkAgentBrowser(): Promise<string> {
  const executable = await resolveAgentBrowser();
  const result = await nativeProcess(executable, ["--version"], { timeoutMs: 5000 });
  if (result.exitCode !== 0 || result.stdout.trim() !== "agent-browser " + AGENT_BROWSER_VERSION) throw dependencyError();
  return AGENT_BROWSER_VERSION;
}
