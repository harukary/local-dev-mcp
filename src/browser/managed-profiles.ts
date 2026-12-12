import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { access, readFile, readlink, readdir, unlink, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AgentBrowserError, browserChildEnvironment, STABLE_CHROME } from "./agent-browser.js";
import { agentBrowserHome, privateDirectory, readPrivateJson, writePrivateJson, statOptional, withAgentLock } from "./agent-state.js";
import { CdpClient } from "./cdp-client.js";

const exec = promisify(execFile);
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const profilePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const sessionPattern = /^s[a-f0-9]{24}$/;
const pageId = z.string().regex(/^[0-9a-f]{32}$/i);
const stateSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  launch: z.object({
    generation: z.uuid(),
    mode: z.enum(["login", "automation"]),
    requestedAt: z.number(),
    process: z.object({ pid: z.number().int().positive(), start: z.string() }).nullable(),
    startupTargets: z.array(pageId).optional(),
    unownedSince: z.record(pageId, z.number().int().nonnegative()).optional(),
  }).nullable(),
  leases: z.array(z.string().regex(sessionPattern)).max(128),
}).strict();
type ProfileState = z.infer<typeof stateSchema>;
type Launch = NonNullable<ProfileState["launch"]>;
type ProcessIdentity = { pid: number; start: string; uid: number; command: string; executable: string };
type Endpoint = { port: number; browserPath: string };
type Profile = { dir: string; file: string; state: ProfileState };
type Observation = { status: "stopped" | "starting" | "login" | "running" | "unreachable"; process?: ProcessIdentity; endpoint?: Endpoint };

export type ManagedPage = { targetId: string; url: string; openerId?: string };
type AutomationTabs = {
  generation: string;
  leases: readonly string[];
  requestedAt: number;
  startupTargets: readonly string[];
  unownedSince: Readonly<Record<string, number>>;
  list: () => Promise<ManagedPage[]>;
  close: (ids: readonly string[]) => Promise<number>;
  remember: (startupTargets: string[], unownedSince: Record<string, number>) => Promise<void>;
  stopUnleased: () => Promise<void>;
  retire: (lease: string, ids: readonly string[]) => Promise<void>;
};

async function listPages(client: CdpClient): Promise<ManagedPage[]> {
  const data = await client.send<{ targetInfos: unknown[] }>("Target.getTargets");
  if (!Array.isArray(data.targetInfos)) fail("BROWSER_TARGET_UNVERIFIED", "Chrome target inventory is unavailable.");
  const pages = z.array(z.object({ targetId: pageId, url: z.string(), openerId: pageId.optional() }))
    .parse(data.targetInfos.filter(t => t && typeof t === "object" && (t as { type?: string }).type === "page"));
  if (new Set(pages.map(t => t.targetId)).size !== pages.length)
    fail("BROWSER_TARGET_UNVERIFIED", "Chrome returned duplicate target identities.");
  return pages;
}

async function closePages(client: CdpClient, ids: readonly string[]): Promise<number> {
  let closed = 0;
  for (const id of new Set(ids)) {
    pageId.parse(id);
    // Observe the exact target before every close, including after an interrupted
    // maintenance pass. Never replay an unverified page action.
    if (!(await listPages(client)).some(t => t.targetId === id)) continue;
    await client.send("Target.closeTarget", { targetId: id });
    let present = (await listPages(client)).some(t => t.targetId === id);
    for (const delay of [50, 150, 300]) {
      if (!present) break;
      await pause(delay);
      present = (await listPages(client)).some(t => t.targetId === id);
    }
    if (present) fail("BROWSER_TARGET_UNVERIFIED", "Chrome target close could not be confirmed.");
    closed++;
  }
  return closed;
}

async function withPages<T>(endpoint: Endpoint, action: (client: CdpClient) => Promise<T>): Promise<T> {
  const client = new CdpClient("ws://127.0.0.1:" + endpoint.port + endpoint.browserPath, 3000);
  try { await client.connect(); return await action(client); }
  finally { client.close(); }
}

function fail(code: string, message: string): never { throw new AgentBrowserError(code, message); }
export function validateProfileName(id: string): string {
  if (typeof id !== "string" || id.length > 48 || !profilePattern.test(id)) fail("BROWSER_PROFILE_INVALID", "Use a lowercase profile name with letters, digits and hyphens (maximum 48 characters).");
  return id;
}
function validateOwner(owner: string) {
  if (!sessionPattern.test(owner)) fail("BROWSER_IDENTITY_INVALID", "Invalid managed session lease.");
}
// These commands only observe local process ownership. Retry a transient OS
// failure once, never a browser mutation, and never trust incomplete output.
async function systemOutput(command: string, args: string[], allowNoMatch = false): Promise<string> {
  const name = command.split("/").pop();
  for (const timeout of [4000, 10000]) {
    try {
      return (await exec(command, args, { env: { ...browserChildEnvironment(), LC_ALL: "C" }, timeout, maxBuffer: 256 * 1024 })).stdout;
    } catch (error) {
      const e = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean; signal?: string };
      if (allowNoMatch && e.code === 1 && !e.stderr?.trim()) return e.stdout ?? "";
      const timedOut = e.code === "ETIMEDOUT" || (e.killed && e.signal === "SIGTERM");
      const transient = timedOut || ["EAGAIN", "EINTR", "EBUSY"].includes(String(e.code));
      if (transient && timeout === 4000) continue;
      const reason = timedOut ? "timed out" : transient ? "temporarily unavailable" :
        e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output limit exceeded" :
        e.signal ? "interrupted" : "command failed";
      // Do not include argv, stdout/stderr or paths from the OS.
      fail("BROWSER_PROFILE_INSPECTION_FAILED", "Chrome ownership inspection failed (" + name + ": " + reason + ").");
    }
  }
  fail("BROWSER_PROFILE_INSPECTION_FAILED", "Chrome ownership inspection did not complete.");
}
async function inspect(pid: number): Promise<ProcessIdentity | undefined> {
  const raw = (await systemOutput("/bin/ps", ["-ww", "-p", String(pid), "-o", "uid=", "-o", "lstart=", "-o", "command="], true)).trim();
  if (!raw) return undefined;
  const match = raw.match(/^(\d+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.+)$/);
  if (!match) fail("BROWSER_PROFILE_INSPECTION_FAILED", "Could not parse Chrome process identity.");
  const executable = (await systemOutput("/bin/ps", ["-ww", "-p", String(pid), "-o", "comm="], true)).trim();
  return executable ? { pid, uid: Number(match[1]), start: match[2], command: match[3], executable } : undefined;
}
function chromeArgs(dir: string, launch: Launch): string[] {
  return ["--user-data-dir=" + dir, "--profile-directory=Default", "--no-first-run", "--no-default-browser-check",
    "--local-dev-browser-generation=" + launch.generation,
    ...(launch.mode === "automation" ? ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"] : []), "about:blank"];
}
function sameProcess(a: ProcessIdentity, b: NonNullable<Launch["process"]>) { return a.pid === b.pid && a.start === b.start; }
async function singletonPid(dir: string): Promise<number | undefined> {
  const lock = join(dir, "SingletonLock");
  const st = await statOptional(lock);
  if (!st) return undefined;
  if (!st.isSymbolicLink() || st.uid !== process.getuid?.()) fail("BROWSER_PROFILE_CONFLICT", "Chrome singleton lock is unrecognized.");
  const match = (await readlink(lock)).match(/^(.*)-([1-9]\d*)$/);
  if (!match || match[1] !== hostname() || !Number.isSafeInteger(Number(match[2]))) fail("BROWSER_PROFILE_CONFLICT", "Chrome profile is locked by an unknown host.");
  return Number(match[2]);
}
function matchesLaunch(p: ProcessIdentity, dir: string, launch: Launch | null): boolean {
  return !!launch && p.uid === process.getuid?.() && p.executable === STABLE_CHROME
    && p.command === [STABLE_CHROME, ...chromeArgs(dir, launch)].join(" ");
}
export async function findProcess(profile: Profile): Promise<{ process?: ProcessIdentity; singleton?: number }> {
  const { dir, state: { launch } } = profile;
  const singleton = await singletonPid(dir);
  // Chrome's private singleton lock identifies the process actually using the
  // profile. With a recorded generation and matching lock, verify that exact
  // process afresh; a scan of unrelated Chrome profiles adds no assurance.
  // Never cache PID identity or debugger ownership across observations.
  if (launch?.process && singleton === launch.process.pid) {
    const p = await inspect(singleton);
    if (p) {
      if (!matchesLaunch(p, dir, launch) || !sameProcess(p, launch.process))
        fail("BROWSER_PROFILE_CONFLICT", "Chrome process identity changed or does not own this profile.");
      return { process: p, singleton };
    }
    // A stale lock or exited process still needs the full discovery path.
  }
  const pids = new Set((await systemOutput("/usr/bin/pgrep", ["-u", String(process.getuid?.()), "-x", "Google Chrome"], true)).trim().split(/\s+/).filter(Boolean).map(Number));
  if (singleton) pids.add(singleton);
  if (launch?.process) pids.add(launch.process.pid);
  const matching: ProcessIdentity[] = [];
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0) fail("BROWSER_PROFILE_INSPECTION_FAILED", "Invalid Chrome PID.");
    const p = await inspect(pid);
    if (!p) continue;
    if (launch && matchesLaunch(p, dir, launch)) {
      if (launch.process && !sameProcess(p, launch.process)) fail("BROWSER_PROFILE_CONFLICT", "Chrome process identity changed.");
      matching.push(p);
    } else if (pid === singleton || p.command.includes("--user-data-dir=" + dir)) {
      fail("BROWSER_PROFILE_CONFLICT", "An unrecognized process owns this Chrome profile.");
    }
  }
  if (matching.length > 1 || (matching.length && singleton && singleton !== matching[0].pid
    && (Date.now() - (launch?.requestedAt ?? 0) > 15_000 || await inspect(singleton))))
    fail("BROWSER_PROFILE_CONFLICT", "Chrome profile ownership is ambiguous.");
  return { process: matching[0], singleton };
}

export function parseDebuggerEndpoint(raw: string): Endpoint {
  const lines = raw.trim().split(/\r?\n/);
  const port = Number(lines[0]);
  if (lines.length !== 2 || !/^[1-9]\d{0,4}$/.test(lines[0]) || port > 65535
    || !/^\/devtools\/browser\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(lines[1]))
    fail("BROWSER_ENDPOINT_INVALID", "Invalid Chrome debugger metadata.");
  return { port, browserPath: lines[1] };
}
export function verifyDebuggerListeners(raw: string, pid: number, port: number): boolean {
  let currentPid = 0, count = 0;
  for (const line of raw.trim().split("\n")) {
    if (line.startsWith("p")) currentPid = Number(line.slice(1));
    if (!line.startsWith("n")) continue;
    if (currentPid !== pid || !["n127.0.0.1:" + port, "n[::1]:" + port].includes(line))
      fail("BROWSER_ENDPOINT_UNSAFE", "The debugger is not an exclusively owned loopback listener.");
    count++;
  }
  return count > 0;
}
async function verifiedEndpoint(dir: string, pid: number): Promise<Endpoint | undefined> {
  const file = join(dir, "DevToolsActivePort");
  const st = await statOptional(file);
  if (!st) return undefined;
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || st.size > 1024)
    fail("BROWSER_ENDPOINT_INVALID", "Chrome debugger metadata is not a recognized regular file.");
  const endpoint = parseDebuggerEndpoint(await readFile(file, "utf8"));
  const listeners = await systemOutput("/usr/sbin/lsof", ["-nP", "-iTCP:" + endpoint.port, "-sTCP:LISTEN", "-Fpn"], true);
  if (!verifyDebuggerListeners(listeners, pid, endpoint.port)) return undefined;
  let value: { webSocketDebuggerUrl?: string } | undefined;
  // A busy machine can delay even a loopback response. Retry only a failed
  // read; a mismatched endpoint or an HTTP error is never accepted.
  for (const timeout of [1500, 4000]) {
    try {
      const response = await fetch("http://127.0.0.1:" + endpoint.port + "/json/version", { signal: AbortSignal.timeout(timeout), redirect: "error" });
      if (!response.ok) return undefined;
      value = await response.json() as typeof value;
      break;
    } catch { /* bounded retry of a read-only probe */ }
  }
  if (!value) return undefined;
  if (value.webSocketDebuggerUrl !== "ws://127.0.0.1:" + endpoint.port + endpoint.browserPath)
    fail("BROWSER_ENDPOINT_UNSAFE", "The debugger endpoint does not match the verified Chrome generation.");
  return endpoint;
}
async function observe(profile: Profile): Promise<Observation> {
  const owned = await findProcess(profile);
  const launch = profile.state.launch;
  if (!owned.process) return { status: launch && !launch.process && Date.now() - launch.requestedAt < 15_000 ? "starting" : "stopped" };
  if (!launch || owned.singleton !== owned.process.pid) return { status: "starting", process: owned.process };
  if (launch.mode === "login") return { status: "login", process: owned.process };
  const endpoint = await verifiedEndpoint(profile.dir, owned.process.pid);
  return { status: endpoint ? "running" : "unreachable", process: owned.process, endpoint };
}

export class ManagedChromeProfiles {
  constructor(readonly home = agentBrowserHome()) {}
  private async withProfile<T>(id: string, create: boolean, action: (profile: Profile | undefined) => Promise<T>, wait = true): Promise<T> {
    validateProfileName(id);
    if (process.platform !== "darwin") fail("BROWSER_PROFILE_UNSUPPORTED", "Named stable Chrome profiles currently require macOS.");
    const root = await privateDirectory(this.home);
    return withAgentLock(root, "profile:" + id, async () => {
      const dir = join(await privateDirectory(join(root, "profiles")), id);
      if (!create && !(await statOptional(dir))) return action(undefined);
      const canonical = await privateDirectory(dir);
      const file = join(canonical, "profile.json");
      const stored = await readPrivateJson<unknown>(file);
      if (!stored && !create) fail("BROWSER_STATE_INVALID", "Named profile manifest is missing.");
      const parsed = stateSchema.safeParse(stored ?? { version: 1, id, launch: null, leases: [] });
      if (!parsed.success || parsed.data.id !== id || new Set(parsed.data.leases).size !== parsed.data.leases.length
        || (!parsed.data.launch && parsed.data.leases.length)) fail("BROWSER_STATE_INVALID", "Named profile metadata is invalid.");
      const chromeDir = await privateDirectory(join(canonical, "chrome"));
      const profile = { dir: chromeDir, file, state: parsed.data };
      if (!stored) await writePrivateJson(file, profile.state);
      return action(profile);
    }, wait);
  }

  /** Host-only reconciliation/cleanup. No external client can choose arbitrary
   * targets. The generation and debugger are verified under the profile lock. */
  async withAutomationTabs<T>(id: string, action: (tabs: AutomationTabs) => Promise<T>, wait = true): Promise<T | undefined> {
    return this.withProfile(id, false, async profile => {
      if (!profile || profile.state.launch?.mode !== "automation") return undefined;
      const seen = await observe(profile);
      if (seen.status === "stopped") return undefined;
      if (seen.status !== "running" || !seen.endpoint) fail("BROWSER_PROFILE_UNAVAILABLE", "Chrome automation ownership is unverified.");
      const launch = profile.state.launch;
      return withPages(seen.endpoint, client => action({
        generation: launch.generation, leases: [...profile.state.leases], requestedAt: launch.requestedAt,
        startupTargets: launch.startupTargets ?? [], unownedSince: launch.unownedSince ?? {},
        list: () => listPages(client),
        close: ids => closePages(client, ids),
        remember: async (startupTargets, unownedSince) => {
          launch.startupTargets = startupTargets;
          launch.unownedSince = unownedSince;
          await writePrivateJson(profile.file, profile.state);
        },
        stopUnleased: async () => {
          if (profile.state.leases.length) fail("BROWSER_PROFILE_BUSY", "Chrome still has active leases.");
          await this.shutdown(profile, seen);
          await writePrivateJson(profile.file, profile.state);
        },
        retire: async (lease, ids) => {
          if (!profile.state.leases.includes(lease)) fail("BROWSER_PROFILE_LEASE_LOST", "The lease is no longer held.");
          // Decide last-lease shutdown and release atomically. A new session
          // cannot attach between the decision and the actual cleanup.
          if (profile.state.leases.length === 1) await this.shutdown(profile, seen);
          else await closePages(client, ids);
          profile.state.leases = profile.state.leases.filter(x => x !== lease);
          await writePrivateJson(profile.file, profile.state);
        },
      }));
    }, wait);
  }

  private async launch(profile: Profile, mode: Launch["mode"]): Promise<Observation> {
    await access(STABLE_CHROME, constants.X_OK).catch(() => fail("BROWSER_CHROME_MISSING", "Install stable Google Chrome in /Applications."));
    const endpointFile = join(profile.dir, "DevToolsActivePort");
    const old = await statOptional(endpointFile);
    if (old) {
      if (!old.isFile() || old.nlink !== 1 || old.uid !== process.getuid?.()) fail("BROWSER_ENDPOINT_INVALID", "Refusing to remove unrecognized debugger metadata.");
      await unlink(endpointFile);
    }
    const launch: Launch = { generation: randomUUID(), mode, requestedAt: Date.now(), process: null };
    profile.state.launch = launch;
    await writePrivateJson(profile.file, profile.state);
    const child = spawn(STABLE_CHROME, chromeArgs(profile.dir, launch), { env: browserChildEnvironment(), detached: true, stdio: "ignore" });
    await once(child, "spawn");
    child.unref();
    while (Date.now() - launch.requestedAt < 15_000) {
      const seen = await observe(profile);
      if (seen.process) {
        if (seen.process.pid !== child.pid) fail("BROWSER_PROFILE_CONFLICT", "Chrome launch process changed.");
        if (!launch.process) {
          launch.process = { pid: seen.process.pid, start: seen.process.start };
          await writePrivateJson(profile.file, profile.state);
        }
      }
      if (seen.status === (mode === "login" ? "login" : "running")) {
        if (mode === "automation" && seen.endpoint) {
          // Record Chrome's own bootstrap/restored tabs before any session has
          // attached. Keep at least one until the first owned tab exists.
          launch.startupTargets = await withPages(seen.endpoint, async client => (await listPages(client)).map(t => t.targetId));
          launch.unownedSince = {};
          await writePrivateJson(profile.file, profile.state);
        }
        return seen;
      }
      if (child.exitCode !== null || child.signalCode !== null) fail("BROWSER_PROFILE_START_FAILED", "Chrome exited before readiness.");
      await pause(150);
    }
    fail("BROWSER_PROFILE_START_UNCERTAIN", "Chrome readiness could not be verified. Inspect the profile before retrying.");
  }
  async list() {
    const dir = join(await privateDirectory(this.home), "profiles");
    if (!(await statOptional(dir))) return [];
    const entries = await readdir(await privateDirectory(dir), { withFileTypes: true });
    return Promise.all(entries.filter(e => e.isDirectory() && profilePattern.test(e.name)).map(e => this.status(e.name)));
  }
  async status(id: string) {
    return this.withProfile(id, false, async profile => {
      if (!profile) return { id, status: "absent" as const, sessions: 0 };
      const result = await observe(profile);
      return { id, status: result.status, sessions: profile.state.leases.length };
    });
  }
  async login(id: string) {
    return this.withProfile(id, true, async profile => {
      if (!profile) fail("BROWSER_PROFILE_INVALID", "Profile is unavailable.");
      const existing = await observe(profile);
      if (existing.status === "stopped") profile.state.leases = [];
      if (profile.state.leases.length) fail("BROWSER_PROFILE_BUSY", "Close attached sessions before login.");
      if (existing.status === "login") return { id, status: "login", sessions: 0 };
      if (existing.status !== "stopped") fail("BROWSER_PROFILE_BUSY", "Stop the managed Chrome instance before login.");
      await this.launch(profile, "login");
      return { id, status: "login", sessions: 0 };
    });
  }
  async acquire(id: string, owner: string, start = false): Promise<{ generation: string; port: number }> {
    validateOwner(owner);
    return this.withProfile(id, false, async profile => {
      if (!profile) fail("BROWSER_PROFILE_MISSING", "Create the named profile with the local profile login command first.");
      const state = profile.state;
      let seen = await observe(profile);
      if (seen.status === "stopped") {
        if (!start) fail("BROWSER_SESSION_LOST", "The Chrome generation has stopped. Start a new session.");
        // Only a positively stopped Chrome can invalidate all its old leases.
        state.leases = [];
        seen = await this.launch(profile, "automation");
      }
      const existing = state.leases.includes(owner);
      if (seen.status !== "running" || !seen.endpoint || !state.launch || !state.launch.process)
        fail("BROWSER_PROFILE_UNAVAILABLE", "Chrome is not in a verified automation generation. Quit the login window or reconcile the existing sessions.");
      if (!existing && !start) fail("BROWSER_PROFILE_LEASE_LOST", "The session does not hold a profile lease.");
      if (!existing) {
        if (state.leases.length >= 128) fail("BROWSER_PROFILE_CAPACITY", "The profile session limit was reached.");
        state.leases.push(owner);
        await writePrivateJson(profile.file, state);
      }
      return { generation: state.launch.generation, port: seen.endpoint.port };
    });
  }
  async leaseStatus(id: string, owner: string) {
    validateOwner(owner);
    return this.withProfile(id, false, async profile => {
      if (!profile || !profile.state.leases.includes(owner) || !profile.state.launch) return undefined;
      const seen = await observe(profile);
      return { generation: profile.state.launch.generation, status: seen.status, port: seen.endpoint?.port };
    });
  }
  async release(id: string, owner: string, generation: string) {
    validateOwner(owner);
    await this.withProfile(id, false, async profile => {
      if (!profile || profile.state.launch?.generation !== generation || !profile.state.leases.includes(owner)) return;
      // Keep the final lease until shutdown is verified, under the same lock
      // as acquire. No concurrent session can attach during Chrome shutdown.
      if (profile.state.leases.length === 1) await this.shutdown(profile);
      profile.state.leases = profile.state.leases.filter(lease => lease !== owner);
      await writePrivateJson(profile.file, profile.state);
    });
  }
  async stop(id: string) {
    return this.withProfile(id, false, async profile => {
      if (!profile) return { id, status: "absent" };
      const seen = await observe(profile);
      if (seen.status !== "stopped" && profile.state.leases.length) fail("BROWSER_PROFILE_BUSY", "Close attached sessions before stopping Chrome.");
      await this.shutdown(profile, seen);
      await writePrivateJson(profile.file, profile.state);
      return { id, status: "stopped" };
    });
  }
  private async shutdown(profile: Profile, observation?: Observation) {
      const seen = observation ?? await observe(profile);
      if (seen.status === "login") fail("BROWSER_PROFILE_LOGIN_ACTIVE", "Quit the dedicated login Chrome window normally, then check status.");
      if (seen.status !== "stopped") {
        if (seen.status !== "running" || !seen.endpoint || !seen.process) fail("BROWSER_PROFILE_UNAVAILABLE", "Chrome cannot be safely stopped because ownership or the debugger is unverified.");
        const client = new CdpClient("ws://127.0.0.1:" + seen.endpoint.port + seen.endpoint.browserPath, 3000);
        try { await client.connect(); await client.send("Browser.close").catch(() => undefined); }
        finally { client.close(); }
        const deadline = Date.now() + 15_000;
        let stopped = false;
        // During normal exit, ps and the singleton lock may briefly disagree.
        // Retry observation only; never send another close or signal.
        while (Date.now() < deadline) {
          try {
            const current = await observe(profile);
            if (current.status === "stopped") { stopped = true; break; }
          } catch (error) {
            if (!(error instanceof AgentBrowserError) || !["BROWSER_PROFILE_CONFLICT", "BROWSER_PROFILE_INSPECTION_FAILED", "BROWSER_ENDPOINT_INVALID"].includes(error.code)) throw error;
          }
          await pause(150);
        }
        if (!stopped) fail("BROWSER_PROFILE_STOP_UNCERTAIN", "Chrome exit was not confirmed.");
      }
      profile.state.launch = null;
      profile.state.leases = [];
  }
  async remove(id: string, confirmed: boolean) {
    if (!confirmed) fail("BROWSER_PROFILE_CONFIRM_REQUIRED", "Explicit --confirm is required to delete the stopped profile.");
    return this.withProfile(id, false, async profile => {
      if (!profile) return { id, status: "absent" };
      if ((await observe(profile)).status !== "stopped") fail("BROWSER_PROFILE_BUSY", "Only a stopped profile can be removed.");
      await rm(join(profile.dir, ".."), { recursive: true });
      return { id, status: "removed" };
    });
  }
}
