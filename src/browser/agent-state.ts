import { mkdir, lstat, readFile, writeFile, rename, realpath, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { AgentBrowserError } from "./agent-browser.js";
import { BrowserOperationCoordinator } from "./browser-operation-coordinator.js";

export const DEFAULT_AGENT_BROWSER_HOME = join(homedir(), ".local-dev-mcp", "runtime", "agent-browser");
export function agentBrowserHome(): string { return process.env.LOCAL_DEV_MCP_AGENT_BROWSER_HOME || DEFAULT_AGENT_BROWSER_HOME; }

export async function statOptional(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export async function privateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const st = await lstat(path);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid()))
    throw new AgentBrowserError("BROWSER_STATE_UNSAFE", "Managed browser state directory must be private and owned by the local user.");
  return realpath(path);
}

export async function readPrivateJson<T>(path: string): Promise<T | undefined> {
  const st = await statOptional(path);
  if (!st) return undefined;
  if (!st.isFile() || st.nlink !== 1 || st.size > 1024 * 1024 || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid()))
    throw new AgentBrowserError("BROWSER_STATE_UNSAFE", "Managed browser state is not a private regular file.");
  try { return JSON.parse(await readFile(path, "utf8")) as T; }
  catch { throw new AgentBrowserError("BROWSER_STATE_INVALID", "Managed browser state is invalid; no operation was issued."); }
}

export async function writePrivateJson(path: string, value: unknown): Promise<void> {
  await privateDirectory(dirname(path));
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } finally { await unlink(tmp).catch(() => undefined); }
}

const coordinators = new Map<string, BrowserOperationCoordinator>();
export async function withAgentLock<T>(root: string, key: string, fn: () => Promise<T>, wait = true): Promise<T> {
  const canonical = await privateDirectory(root);
  let coordinator = coordinators.get(canonical);
  if (!coordinator) {
    coordinator = new BrowserOperationCoordinator(join(canonical, "locks"));
    coordinators.set(canonical, coordinator);
  }
  return coordinator.run(key, fn, wait);
}
