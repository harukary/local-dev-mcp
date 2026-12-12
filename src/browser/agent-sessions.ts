import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { unlink, readFile, readdir } from "node:fs/promises";
import { BrowserLockBusyError } from "./browser-operation-coordinator.js";
import { z } from "zod";
import { AgentBrowser, AgentBrowserError, localBrowserNamespace, newAgentSession, resolveAgentBrowser, STABLE_CHROME } from "./agent-browser.js";
import { agentBrowserHome, privateDirectory, readPrivateJson, statOptional, withAgentLock, writePrivateJson } from "./agent-state.js";
import { ManagedChromeProfiles, validateProfileName } from "./managed-profiles.js";
import { requestSignal } from "../mcp/request-context.js";

const targetPattern = /^[0-9a-f]{32}$/i;
const keyPattern = /^[a-f0-9]{64}$/;
const target = z.string().regex(targetPattern);
export const BROWSER_TAB_IDLE_MS = 60 * 60_000;
const stateSchema = z.object({
  version: z.literal(1),
  owner: z.string().regex(keyPattern),
  session: z.string().regex(/^s[a-f0-9]{24}$/),
  profile: z.string().nullable(),
  generation: z.uuid().nullable(),
  pid: z.number().int().positive().nullable(),
  phase: z.enum(["opening", "ready", "uncertain", "closing", "suspended"]),
  pendingTarget: z.boolean(),
  targets: z.array(target).max(32),
  active: target.nullable(),
  frame: z.string().nullable(),
  lastUsedAt: z.number(),
  targetLastUsedAt: z.record(target, z.number().int().nonnegative()).optional(),
  resume: z.array(z.object({ url: z.string(), active: z.boolean() }).strict()).max(32),
  closeIntent: z.object({ preserve: z.boolean(), rememberTabs: z.boolean(), captured: z.boolean() }).optional(),
  unownedSince: z.record(target, z.number().int().nonnegative()).optional(),
}).strict();
type State = z.infer<typeof stateSchema>;
type Data = Record<string, unknown>;
export type OwnedTab = { id: string; type: "page"; active: boolean; title: string; url: string; keep?: string };
export type SessionOwner = { client: string; context: string; project: string; worktree: string };

function fail(code: string, message: string, outcome: "not_applied" | "unknown" = "not_applied"): never { throw new AgentBrowserError(code, message, outcome); }
export function sessionOwnerKey(owner: SessionOwner): string {
  if (!owner.client || !owner.context || !owner.project || !owner.worktree)
    fail("BROWSER_OWNER_MISSING", "An authenticated work context and project are required.");
  return createHash("sha256").update(JSON.stringify([owner.client, owner.context, owner.project, owner.worktree])).digest("hex");
}
export function pageUrl(raw: string): string {
  if (raw === "about:blank") return raw;
  if (typeof raw !== "string" || raw.length > 32768 || /[\u0000-\u0020]/.test(raw))
    fail("BROWSER_URL_INVALID", "Use a valid HTTP or HTTPS URL.");
  let value: URL;
  try { value = new URL(raw); } catch { fail("BROWSER_URL_INVALID", "Use a valid HTTP or HTTPS URL."); }
  if (!["http:", "https:"].includes(value.protocol) || value.username || value.password)
    fail("BROWSER_URL_INVALID", "Only HTTP(S) without embedded credentials is supported.");
  return value.toString();
}
function publicUrl(raw: string): string {
  if (raw === "about:blank") return raw;
  try { const url = new URL(pageUrl(raw)); url.search = ""; url.hash = ""; return url.toString(); }
  catch { return "[redacted-url]"; }
}
const privateFields = /^(?:lifecycle|runtime|socketDir|webSocketDebuggerUrl|cdpUrl|password|cookie|cookies|token|secret|authorization|refs|removedRefs)$/i;
export function safeBrowserData(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[truncated]";
  if (typeof value === "string") return value.replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, raw => publicUrl(raw)).slice(0, 65_536);
  if (Array.isArray(value)) return value.slice(0, 512).map(v => safeBrowserData(v, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) => !privateFields.test(key)).slice(0, 512).map(([key, v]) => [key, safeBrowserData(v, depth + 1)]));
  return value;
}

function parseTabs(data: Data): OwnedTab[] {
  if (!Array.isArray(data.tabs)) fail("BROWSER_OUTPUT_INVALID", "Tab inventory could not be verified.", "unknown");
  return data.tabs.filter(t => t?.type === "page").map(t => {
    if (typeof t.targetId !== "string" || !targetPattern.test(t.targetId) || typeof t.active !== "boolean")
      fail("BROWSER_OUTPUT_INVALID", "Tab identity is invalid.", "unknown");
    return { id: t.targetId, type: "page" as const, active: t.active, title: String(t.title ?? ""), url: String(t.url ?? ""), keep: typeof t.keep === "string" ? t.keep : undefined };
  });
}
const cleanTab = (tab: OwnedTab): OwnedTab => ({ ...tab, url: publicUrl(tab.url), title: String(safeBrowserData(tab.title)) });
const parseTarget = (data: Data): string => {
  if (typeof data.targetId !== "string" || !targetPattern.test(data.targetId))
    fail("BROWSER_TARGET_UNVERIFIED", "The new target could not be identified.", "unknown");
  return data.targetId;
};

export class AgentBrowserSessions {
  readonly profiles: ManagedChromeProfiles;
  constructor(readonly home = agentBrowserHome()) { this.profiles = new ManagedChromeProfiles(home); }

  async withSession<T>(owner: SessionOwner, operation: (session: Session) => Promise<T>): Promise<T> {
    return this.withKey(sessionOwnerKey(owner), operation);
  }

  private async withKey<T>(key: string, operation: (session: Session) => Promise<T>, wait = true): Promise<T> {
    if (!keyPattern.test(key)) fail("BROWSER_OWNER_MISSING", "Invalid managed session key.");
    const root = await privateDirectory(this.home);
    return withAgentLock(root, "session:" + key, async () => {
      requestSignal()?.throwIfAborted();
      const dir = await privateDirectory(join(await privateDirectory(join(root, "sessions")), key));
      const file = join(dir, "session.json");
      const stored = await readPrivateJson<unknown>(file);
      let state: State | undefined;
      if (stored) {
        const parsed = stateSchema.safeParse(stored);
        if (!parsed.success || parsed.data.owner !== key || new Set(parsed.data.targets).size !== parsed.data.targets.length
          || (parsed.data.active && !parsed.data.targets.includes(parsed.data.active))
          || (parsed.data.profile !== null && validateProfileName(parsed.data.profile) !== parsed.data.profile)
          || (parsed.data.profile === null && parsed.data.generation !== null)
          || Object.keys(parsed.data.targetLastUsedAt ?? {}).some(id => !parsed.data.targets.includes(id)))
          fail("BROWSER_STATE_INVALID", "Session metadata is invalid; no action was executed.");
        state = parsed.data;
      }
      const config = join(dir, "agent-browser.json");
      const existingConfig = await readPrivateJson<unknown>(config);
      if (!existingConfig) await writePrivateJson(config, {});
      else if (JSON.stringify(existingConfig) !== "{}") fail("BROWSER_CONFIG_INVALID", "Managed agent-browser config changed.");
      return operation(new Session(root, key, dir, config, file, state, this.profiles));
    }, wait);
  }

  /** Lock the sessions first, then the profile (the same order as page
   * operations). A newly attached lease or an uncertain owner defers the
   * profile sweep rather than guessing ownership during an in-flight action. */
  private async reconcileProfile(name: string, keys: string[], now: number, idleMs: number) {
    const result = { adopted: 0, unownedClosed: 0 };
    const locked: { file: string; state: State }[] = [];
    const reconcile = () => this.profiles.withAutomationTabs(name, async tabs => {
      if (!tabs.leases.length) {
        if (tabs.requestedAt <= now - idleMs) {
          result.unownedClosed = (await tabs.list()).length;
          await tabs.stopUnleased();
        }
        return;
      }
      const owners = locked.filter(x => tabs.leases.includes(x.state.session));
      if (owners.length !== tabs.leases.length ||
          new Set(owners.map(x => x.state.session)).size !== owners.length ||
          owners.some(x => x.state.profile !== name || x.state.generation !== tabs.generation ||
            (x.state.phase !== "ready" && x.state.phase !== "uncertain") || x.state.pendingTarget)) return;

      const pages = await tabs.list();
      const live = new Set(pages.map(t => t.targetId));
      const startup = new Set(tabs.startupTargets);
      const ownerByTarget = new Map<string, State>();
      for (const { state } of owners) {
        for (const id of state.targets) {
          if (ownerByTarget.has(id)) fail("BROWSER_STATE_INVALID", "Conflicting target ownership.");
          ownerByTarget.set(id, state);
        }
      }
      const before = owners.map(x => JSON.stringify(x.state));
      for (const { state } of owners) {
        state.targets = state.targets.filter(id => live.has(id));
        if (state.active && !live.has(state.active)) { state.active = null; state.frame = null; }
        const previous = state.targetLastUsedAt ?? {};
        state.targetLastUsedAt = Object.fromEntries(state.targets.map(id => [id, previous[id] ?? now]));
      }
      // CDP proves opener relationships, including nested popups. Never assign
      // an unrelated or opener-less target to a session.
      let changed = true;
      while (changed) {
        changed = false;
        for (const page of pages) {
          if (ownerByTarget.has(page.targetId) || startup.has(page.targetId) || !page.openerId) continue;
          const owner = ownerByTarget.get(page.openerId);
          if (!owner || owner.targets.length >= 32) continue;
          owner.targets.push(page.targetId);
          owner.targetLastUsedAt![page.targetId] = now;
          ownerByTarget.set(page.targetId, owner);
          result.adopted++;
          changed = true;
        }
      }
      for (const [i, entry] of owners.entries()) {
        if (JSON.stringify(entry.state) !== before[i]) await writePrivateJson(entry.file, entry.state);
      }
      const unknown = pages.filter(t => !ownerByTarget.has(t.targetId));
      const firstSeen = Object.fromEntries(unknown.map(t => [t.targetId, tabs.unownedSince[t.targetId] ?? now]));
      const bootstrap = unknown.filter(t => startup.has(t.targetId)).map(t => t.targetId);
      // Persist the first observation before attempting disposal, including
      // across host restarts. Bootstrap targets can go as soon as an owned
      // page exists; all other unattributed targets get a full idle grace.
      if (JSON.stringify(bootstrap) !== JSON.stringify(tabs.startupTargets) ||
          JSON.stringify(firstSeen) !== JSON.stringify(tabs.unownedSince))
        await tabs.remember(bootstrap, firstSeen);
      const hasOwnedPage = pages.some(t => ownerByTarget.has(t.targetId));
      const due = unknown.filter(t => (hasOwnedPage && startup.has(t.targetId)) ||
        firstSeen[t.targetId] <= now - idleMs).map(t => t.targetId);
      result.unownedClosed = await tabs.close(due);
    }, false);
    const lock = async (i: number): Promise<unknown> => {
      if (i === keys.length) return reconcile();
      return this.withKey(keys[i], async session => {
        const state = await readPrivateJson<State>(session.file);
        if (state) locked.push({ file: session.file, state });
        return lock(i + 1);
      }, false);
    };
    await lock(0);
    return result;
  }

  /** A maintenance pass never queues behind a page call. Reconcile real
   * profile targets before expiring their per-session clocks. */
  async maintainIdleTabs(now = Date.now(), idleMs = BROWSER_TAB_IDLE_MS) {
    const result = { closedTabs: 0, suspended: 0, failures: 0, adopted: 0, unownedClosed: 0 };
    if (!(await statOptional(this.home))) return result;
    const root = await privateDirectory(this.home);
    const sessions = join(root, "sessions");
    const observed: { key: string; state: State }[] = [];
    if (await statOptional(sessions)) {
      const entries = await readdir(await privateDirectory(sessions), { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !keyPattern.test(entry.name)) continue;
        try {
          const dir = await privateDirectory(join(sessions, entry.name));
          const state = await readPrivateJson<State>(join(dir, "session.json"));
          if (state && state.phase !== "suspended") observed.push({ key: entry.name, state });
        } catch { result.failures++; }
      }
    }
    const profiles = join(root, "profiles");
    if (process.platform === "darwin" && await statOptional(profiles)) {
      for (const entry of await readdir(await privateDirectory(profiles), { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          validateProfileName(entry.name);
          const keys = observed.filter(x => x.state.profile === entry.name).map(x => x.key).sort();
          const reconciled = await this.reconcileProfile(entry.name, keys, now, idleMs);
          result.adopted += reconciled.adopted;
          result.unownedClosed += reconciled.unownedClosed;
        } catch (error) { if (!(error instanceof BrowserLockBusyError)) result.failures++; }
      }
    }
    for (const { key, state } of observed) {
      try {
        if (state.phase !== "ready" || state.pendingTarget) {
          if (!state.closeIntent && state.lastUsedAt > now - idleMs) continue;
        } else if (state.profile !== null || state.pid === null) {
          if (state.targetLastUsedAt && state.targets.length > 0 &&
              state.targets.every(id => state.targetLastUsedAt?.[id] !== undefined && state.targetLastUsedAt[id] > now - idleMs)) continue;
          if (state.targets.length === 0 && state.lastUsedAt > now - idleMs) continue;
        }
        const expired = await this.withKey(key, async session => {
          const reconciled = await session.reconcileAnonymous(now, idleMs);
          result.adopted += reconciled.adopted;
          result.unownedClosed += reconciled.unownedClosed;
          return session.expireIdleTabs(now, idleMs);
        }, false);
        result.closedTabs += expired.closedTabs;
        result.suspended += expired.suspended ? 1 : 0;
      } catch (error) { if (!(error instanceof BrowserLockBusyError)) result.failures++; }
    }
    return result;
  }
}

export class Session {
  private runner?: AgentBrowser;
  private port?: number;
  private runtimeVerified = false;
  constructor(
    readonly root: string, readonly owner: string, readonly dir: string, readonly config: string, readonly file: string,
    private state: State | undefined, readonly profiles: ManagedChromeProfiles,
  ) {}

  get profile() { return this.state?.profile; }
  get activeTarget() { return this.state?.active ?? null; }
  get id() { return this.owner.slice(0, 32); }
  get isReady() { return this.state?.phase === "ready" || this.state?.phase === "uncertain"; }
  get exists() { return this.state !== undefined; }
  private activity(now = Date.now()) {
    const state = this.state!;
    const previous = state.targetLastUsedAt ?? {};
    state.targetLastUsedAt = Object.fromEntries(state.targets.map(id => [id, previous[id] ?? now]));
    return state.targetLastUsedAt;
  }
  private async save(touchSession = true) {
    if (this.state) {
      this.activity();
      if (touchSession) this.state.lastUsedAt = Date.now();
      await writePrivateJson(this.file, this.state);
    }
  }
  private async touch(id: string | null) {
    if (!id || !this.state?.targets.includes(id)) return;
    this.activity()[id] = Date.now();
    await this.save();
  }
  private async getRunner() {
    if (!this.state) fail("BROWSER_SESSION_MISSING", "Open a browser first.");
    if (!this.runner || this.runner.session !== this.state.session)
      this.runner = new AgentBrowser(await resolveAgentBrowser(), localBrowserNamespace(this.root), this.state.session, this.config);
    return this.runner;
  }
  private async invoke(args: readonly string[], timeoutMs = 90_000) {
    return (await this.getRunner()).run(args, { port: this.port, chromeExecutable: process.platform === "darwin" ? STABLE_CHROME : undefined, timeoutMs, signal: requestSignal() });
  }
  private async info() { return (await this.getRunner()).info(); }
  private async verifyRuntime() {
    if (this.runtimeVerified) return;
    const state = this.state;
    if (!state) fail("BROWSER_SESSION_MISSING", "Open a browser first.");
    if (state.profile) {
      const lease = await this.profiles.acquire(state.profile, state.session);
      if (state.generation !== lease.generation) fail("BROWSER_SESSION_LOST", "The Chrome generation changed; no action was issued.");
      this.port = lease.port;
    }
    const info = await this.info();
    if (info.active !== true || state.pid === null || info.pid !== state.pid
      || (info.runtime as Data | undefined)?.browserLaunched !== true)
      fail("BROWSER_SESSION_LOST", "The browser daemon identity changed or is unavailable. Inspect the session before retrying.");
    this.runtimeVerified = true;
  }
  private async rawTabs() { return parseTabs(await this.invoke(["tab", "list"])); }
  private async verifyActive() {
    const state = this.state!;
    if (!state.active || !state.targets.includes(state.active)) fail("BROWSER_TARGET_REQUIRED", "Select an owned target before operating.");
    const tabs = await this.rawTabs();
    if (!tabs.some(t => t.id === state.active && t.active))
      fail("BROWSER_TAB_GONE", "The owned active tab is absent or no longer selected. Explicitly select an owned tab or open a new one.");
    return state.active;
  }
  private async ensureReady() {
    if (!this.state) fail("BROWSER_SESSION_MISSING", "Open or start a browser first.");
    if (!this.isReady || this.state.pendingTarget) fail("BROWSER_OUTCOME_UNCERTAIN", "Inspect the interrupted tab operation with browser.recover.");
    await this.verifyRuntime();
  }
  private async recordNewTarget(data: Data) {
    const state = this.state!;
    const id = parseTarget(data);
    if (state.targets.includes(id)) fail("BROWSER_TARGET_UNVERIFIED", "Chrome did not allocate a new target.", "unknown");
    if (state.targets.length >= 32) fail("BROWSER_TARGET_LIMIT", "Close an owned tab first.");
    state.targets.push(id);
    state.active = id;
    state.pendingTarget = false;
    state.frame = null;
    await this.save();
    await this.invoke(["tab", "keep", "live", id]);
    await this.verifyActive();
    return id;
  }
  private async create(profile: string | null, url: string, resume: State["resume"] = []) {
    const state: State = { version: 1, owner: this.owner, session: newAgentSession(), profile, generation: null, pid: null,
      phase: "opening", pendingTarget: false, targets: [], active: null, frame: null, lastUsedAt: Date.now(), resume };
    this.state = state;
    this.port = undefined;
    this.runtimeVerified = false;
    await this.save();
    if ((await this.info()).active !== false) fail("BROWSER_SESSION_UNVERIFIED", "New session daemon identity is already active.");
    if (profile) {
      const lease = await this.profiles.acquire(profile, state.session, true);
      state.generation = lease.generation;
      this.port = lease.port;
      await this.save();
    }
    state.pendingTarget = true;
    await this.save();
    const initial = await this.invoke(["open", "about:blank"]);
    const info = await this.info();
    if (info.active !== true || !Number.isSafeInteger(info.pid) || (info.runtime as Data | undefined)?.browserLaunched !== true)
      fail("BROWSER_SESSION_UNVERIFIED", "Browser daemon startup is unverified.", "unknown");
    state.pid = info.pid as number;
    await this.recordNewTarget(initial);
    if (url !== "about:blank") {
      await this.invoke(["open", url]);
      await this.verifyActive();
    }
    await this.verifyRuntime();
    state.phase = "ready";
    await this.save();
  }
  async start(profile: string | null, url?: string) {
    if (profile) validateProfileName(profile);
    const requested = url === undefined ? undefined : pageUrl(url);
    if (this.state && this.state.phase !== "suspended") {
      if (this.state.profile !== profile) fail("BROWSER_PROFILE_CONFLICT", "Stop the existing session before selecting a different profile.");
      if (this.isReady && !this.state.pendingTarget) {
        try { await this.ensureReady(); }
        catch (error) {
          if (!(error instanceof AgentBrowserError) || !["BROWSER_SESSION_LOST", "BROWSER_PROFILE_LEASE_LOST"].includes(error.code)) throw error;
          await this.recover();
        }
      } else await this.recover();
      if (this.isReady) {
        if (requested) await this.open(requested);
        else await this.touch(this.state.active);
        return this.status();
      }
    }
    const resume = this.state?.profile === profile ? this.state?.resume ?? [] : [];
    const first = resume[0];
    await this.create(profile, requested ?? first?.url ?? "about:blank", resume);
    if (requested === undefined && resume.length) {
      let active = first.active ? this.activeTarget : null;
      for (const tab of resume.slice(1)) {
        const id = await this.newTab(tab.url);
        if (tab.active) active = id;
      }
      if (active) await this.selectTab(active);
    }
    this.state!.resume = [];
    await this.save();
    return this.status();
  }
  async open(url: string) {
    const normalized = pageUrl(url);
    await this.ensureReady();
    const state = this.state!;
    if (!state.active) return this.newTab(normalized);
    await this.verifyActive();
    if (state.frame) { await this.invoke(["frame", "main"]); state.frame = null; await this.save(); }
    try { await this.invoke(["open", normalized]); }
    finally { await this.touch(state.active); }
    return state.active!;
  }
  async status() {
    const state = this.state;
    if (!state) return { status: "not_created", session_id: this.id, backend: "agent-browser", profile: null, tabs: [] };
    if (state.phase === "suspended") return { status: "suspended", session_id: this.id, backend: "agent-browser", profile: state.profile, resumable_tab_count: state.resume.length };
    let runtimeVerified = false;
    let verificationError: { code: string; message: string } | undefined;
    try { await this.verifyRuntime(); runtimeVerified = true; }
    catch (error) {
      // Observation only; never restart or replay because an inspection failed.
      verificationError = error instanceof AgentBrowserError
        ? { code: error.code, message: error.message }
        : { code: "BROWSER_SESSION_UNVERIFIED", message: "Browser runtime verification did not complete." };
    }
    return { status: runtimeVerified ? state.phase : "lost", session_id: this.id, backend: "agent-browser",
      profile: state.profile, active_target_id: state.active, target_count: state.targets.length, pending_target: state.pendingTarget, runtime_verified: runtimeVerified,
      ...(verificationError ? { verification_error: verificationError } : {}) };
  }
  async tabs() {
    await this.ensureReady();
    const state = this.state!;
    return (await this.rawTabs()).filter(t => state.targets.includes(t.id)).map(t => cleanTab({ ...t, active: t.id === state.active && t.active }));
  }
  async newTab(url = "about:blank") {
    const normalized = pageUrl(url);
    await this.ensureReady();
    const state = this.state!;
    if (state.targets.length >= 32) fail("BROWSER_TARGET_LIMIT", "Close an owned tab before opening a new one.");
    state.pendingTarget = true;
    await this.save();
    const id = await this.recordNewTarget(await this.invoke(["tab", "new", "about:blank"]));
    try { if (normalized !== "about:blank") await this.invoke(["open", normalized]); }
    finally { await this.touch(id); }
    return id;
  }
  async selectTab(id: string) {
    await this.ensureReady();
    const state = this.state!;
    if (!targetPattern.test(id) || !state.targets.includes(id)) fail("BROWSER_TARGET_NOT_OWNED", "The requested target does not belong to this session.");
    if (!(await this.rawTabs()).some(t => t.id === id)) fail("BROWSER_TAB_GONE", "The owned target is gone.");
    await this.invoke(["tab", id]);
    state.active = id;
    state.frame = null;
    await this.save();
    await this.invoke(["tab", "keep", "live", id]);
    await this.verifyActive();
    await this.touch(id);
    return id;
  }
  async closeTab(id: string) {
    await this.ensureReady();
    await this.closeOwnedTab(id);
  }
  private async closeAnonymousTab(id: string) {
    if ((await this.rawTabs()).some(t => t.id === id)) {
      const reply = await this.invoke(["tab", "close", id]);
      if (reply.targetId !== id || (await this.rawTabs()).some(t => t.id === id))
        fail("BROWSER_TARGET_UNVERIFIED", "The target close was not confirmed.", "unknown");
    }
  }
  private async closeOwnedTab(id: string, touchSession = true) {
    const state = this.state!;
    if (!targetPattern.test(id) || !state.targets.includes(id)) fail("BROWSER_TARGET_NOT_OWNED", "The requested target does not belong to this session.");
    if (state.profile) {
      const done = await this.profiles.withAutomationTabs(state.profile, async tabs => {
        if (tabs.generation !== state.generation || !tabs.leases.includes(state.session))
          fail("BROWSER_SESSION_LOST", "The Chrome generation changed.");
        await tabs.close([id]);
        return true;
      });
      if (!done) fail("BROWSER_SESSION_LOST", "Chrome is no longer running.");
    } else {
      await this.verifyRuntime();
      await this.closeAnonymousTab(id);
    }
    state.targets = state.targets.filter(target => target !== id);
    if (state.active === id) { state.active = null; state.frame = null; }
    await this.save(touchSession);
  }

  /** Anonymous Chrome belongs exclusively to its verified private daemon.
   * Unlike a shared profile, its newly observed pages need no opener proof. */
  async reconcileAnonymous(now: number, idleMs: number) {
    const result = { adopted: 0, unownedClosed: 0 };
    const state = this.state;
    if (!state || state.profile !== null || state.phase !== "ready" || state.pendingTarget || state.pid === null) return result;
    try { await this.verifyRuntime(); }
    catch (error) {
      if (error instanceof AgentBrowserError && error.code === "BROWSER_SESSION_LOST") return result;
      throw error;
    }
    const tabs = await this.rawTabs();
    const before = JSON.stringify(state);
    const live = new Set(tabs.map(t => t.id));
    state.targets = state.targets.filter(id => live.has(id));
    if (state.active && !live.has(state.active)) { state.active = null; state.frame = null; }
    const activity = this.activity(now);
    for (const tab of tabs) {
      if (state.targets.includes(tab.id) || state.targets.length >= 32) continue;
      state.targets.push(tab.id);
      activity[tab.id] = state.unownedSince?.[tab.id] ?? now;
      result.adopted++;
    }
    const extra = tabs.filter(t => !state.targets.includes(t.id));
    state.unownedSince = Object.fromEntries(extra.map(t => [t.id, state.unownedSince?.[t.id] ?? now]));
    if (JSON.stringify(state) !== before) await this.save(false);
    for (const tab of extra) {
      if (state.unownedSince[tab.id] > now - idleMs) continue;
      await this.closeAnonymousTab(tab.id);
      delete state.unownedSince[tab.id];
      await this.save(false);
      result.unownedClosed++;
    }
    return result;
  }
  private async selectFrame(frame: string | undefined, selector?: string) {
    const state = this.state!;
    // Reference IDs from an iframe snapshot stay in that frame unless the
    // caller explicitly selects another. CSS selectors retain the old main-frame default.
    const desired = frame === undefined && selector?.startsWith("@") ? state.frame : frame ?? null;
    if (desired !== state.frame) {
      await this.invoke(["frame", desired ?? "main"]);
      state.frame = desired;
      await this.save();
    }
  }
  /** Internal only: the MCP adapter constructs a closed set of command arrays.
   * No external tool can pass raw flags, CDP endpoints, paths or session names. */
  async page(args: readonly string[], options: { frame?: string; selector?: string; mutation?: boolean; timeoutMs?: number } = {}): Promise<Data> {
    await this.ensureReady();
    const id = await this.verifyActive();
    try {
      await this.selectFrame(options.frame, options.selector);
      return await this.invoke(args, options.timeoutMs);
    }
    catch (error) {
      if (!options.mutation && error instanceof AgentBrowserError)
        throw new AgentBrowserError(error.code, error.message, "not_applied");
      throw error;
    } finally { await this.touch(id); }
  }
  async screenshot(): Promise<Buffer> {
    const dir = await privateDirectory(join(this.dir, "artifacts"));
    const destination = join(dir, randomUUID() + ".png");
    try {
      const result = await this.page(["screenshot", destination]);
      if (result.path !== destination) fail("BROWSER_ARTIFACT_UNVERIFIED", "Screenshot path could not be verified.", "unknown");
      const st = await statOptional(destination);
      if (!st?.isFile() || st.nlink !== 1 || st.size > 6 * 1024 * 1024 || st.size < 8)
        fail("BROWSER_ARTIFACT_INVALID", "Screenshot is missing or exceeds the image limit.");
      const bytes = await readFile(destination);
      if (!bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])))
        fail("BROWSER_ARTIFACT_INVALID", "Screenshot is not a PNG.");
      return bytes;
    } finally { await unlink(destination).catch(() => undefined); }
  }
  private async generationLost() {
    const state = this.state!;
    if (state.profile) {
      const lease = await this.profiles.leaseStatus(state.profile, state.session);
      if (!lease || lease.status === "stopped" || (state.generation !== null && lease.generation !== state.generation)) return true;
      if (lease.status !== "running") fail("BROWSER_PROFILE_UNAVAILABLE", "The profile cannot be verified; no state was discarded.");
    }
    const info = await this.info();
    return info.active === false || (info.runtime as Data | undefined)?.browserLaunched !== true || (state.pid !== null && info.pid !== state.pid);
  }
  async recover() {
    const state = this.state;
    if (!state || state.phase === "suspended") return this.status();
    if (state.phase === "closing")
      return { ...(await this.stop(state.closeIntent?.preserve ?? true, state.closeIntent?.rememberTabs ?? state.resume.length > 0)), previous_action_replayed: false };
    if (await this.generationLost()) {
      return { ...(await this.stop()), previous_action_replayed: false };
    }
    // An interrupted initial attach can leave a daemon without its PID saved.
    // Its private random session identity is known, but unknown tabs are not adopted.
    if (state.pid === null && state.phase === "opening") {
      const info = await this.info();
      if (info.active !== true || !Number.isSafeInteger(info.pid)) {
        return { ...(await this.stop()), previous_action_replayed: false };
      }
      state.pid = info.pid as number;
      if (state.profile && state.generation === null) {
        const lease = await this.profiles.leaseStatus(state.profile, state.session);
        if (!lease || lease.status !== "running") fail("BROWSER_SESSION_LOST", "The profile is unavailable.");
        state.generation = lease.generation;
      }
      await this.save();
    }
    await this.verifyRuntime();
    const tabs = await this.rawTabs();
    state.targets = state.targets.filter(id => tabs.some(t => t.id === id));
    if (!state.active || !tabs.some(t => t.id === state.active && t.active && state.targets.includes(t.id))) state.active = null;
    state.frame = null;
    if (state.active) await this.invoke(["frame", "main"]);
    const unknownTarget = state.pendingTarget;
    state.pendingTarget = false;
    state.phase = "ready";
    await this.save();
    return { ...(await this.status()), previous_action_replayed: false, ...(unknownTarget ? { unknown_target_not_adopted: true } : {}) };
  }
  async expireIdleTabs(now = Date.now(), idleMs = BROWSER_TAB_IDLE_MS) {
    const state = this.state;
    if (!state || state.phase === "suspended") return { closedTabs: 0, suspended: false };
    if (state.phase !== "ready" || state.pendingTarget) {
      // An abandoned startup, uncertain action or interrupted close is not
      // exempt forever. Resume disposal, never the interrupted page operation.
      if (!state.closeIntent && state.lastUsedAt > now - idleMs) return { closedTabs: 0, suspended: false };
      const count = state.targets.length;
      await this.stop(state.closeIntent?.preserve ?? true, state.closeIntent?.rememberTabs ?? false);
      return { closedTabs: count, suspended: true };
    }
    // Old records had only a session timestamp (and did not count every read).
    // Give untracked targets a full grace period rather than guess their age.
    if (!state.targetLastUsedAt || state.targets.some(id => state.targetLastUsedAt?.[id] === undefined)) {
      this.activity(now);
      await writePrivateJson(this.file, state);
    }
    const due = state.targets.filter(id => state.targetLastUsedAt![id] <= now - idleMs);
    if (due.length === state.targets.length && (due.length > 0 || state.lastUsedAt <= now - idleMs)) {
      await this.stop(true, false);
      return { closedTabs: due.length, suspended: true };
    }
    for (const id of due) {
      // Closing a specific verified target is idempotent after observing its
      // presence. Keep its record until absence is confirmed.
      await this.closeOwnedTab(id, false);
    }
    return { closedTabs: due.length, suspended: false };
  }
  async stop(preserve = true, rememberTabs = preserve) {
    const state = this.state;
    if (!state) return this.status();
    if (state.phase === "suspended") {
      if (!preserve) { await unlink(this.file); this.state = undefined; }
      return this.status();
    }
    const lease = state.profile ? await this.profiles.leaseStatus(state.profile, state.session) : undefined;
    const sameGeneration = !!lease && (state.generation === null || state.generation === lease.generation);
    const liveGeneration = sameGeneration && lease.status === "running";
    if (sameGeneration && !liveGeneration && lease.status !== "stopped")
      fail("BROWSER_PROFILE_UNAVAILABLE", "Chrome ownership or readiness is unverified; no session was discarded.");
    const info = await this.info();
    if (info.active === true && state.pid === null && state.phase === "opening" && Number.isSafeInteger(info.pid))
      state.pid = info.pid as number;
    if (info.active === true && info.pid !== state.pid)
      fail("BROWSER_SESSION_UNVERIFIED", "Daemon identity changed; no session was discarded.");
    const ownDaemon = info.active === true;
    const intent = state.closeIntent ??= { preserve, rememberTabs, captured: false };
    if (!preserve) { intent.preserve = false; intent.rememberTabs = false; intent.captured = true; state.resume = []; }
    state.phase = "closing";
    await this.save(false);
    const capture = async (tabs: { id: string; url: string }[]) => {
      if (intent.captured) return;
      state.resume = intent.rememberTabs ? tabs.filter(t => state.targets.includes(t.id)).flatMap(t => {
        try { return [{ url: pageUrl(t.url), active: t.id === state.active }]; } catch { return []; }
      }) : [];
      intent.captured = true;
      await this.save(false);
    };
    const closeDaemon = async () => {
      if (!ownDaemon) return;
      const runner = await this.getRunner();
      // The private daemon may already have stopped after an earlier attempt.
      const observed = await this.info();
      if (observed.active === false) return;
      if (observed.pid !== state.pid) fail("BROWSER_SESSION_UNVERIFIED", "Daemon identity changed.");
      try { await runner.run(["close"], { metadata: true, timeoutMs: 30_000 }); }
      catch (error) { if ((await this.info()).active !== false) throw error; }
      if ((await this.info()).active !== false) fail("BROWSER_SESSION_UNVERIFIED", "Daemon close was not confirmed.", "unknown");
    };
    if (state.profile && liveGeneration) {
      const retired = await this.profiles.withAutomationTabs(state.profile, async tabs => {
        if (tabs.generation !== lease.generation || !tabs.leases.includes(state.session))
          fail("BROWSER_SESSION_LOST", "The Chrome generation changed.");
        if (!intent.captured) await capture((await tabs.list()).map(t => ({ id: t.targetId, url: t.url })));
        await closeDaemon();
        // Chrome, not the daemon, is authoritative about live target IDs.
        // Retain the ownership record until the tabs and lease are retired.
        await tabs.retire(state.session, state.targets);
        return true;
      });
      if (!retired) fail("BROWSER_SESSION_LOST", "Chrome stopped during cleanup; verify again.");
    } else {
      if (!intent.captured) await capture(!state.profile && ownDaemon && (info.runtime as Data | undefined)?.browserLaunched === true
        ? await this.rawTabs() : []);
      await closeDaemon();
      if (state.profile && sameGeneration) await this.profiles.release(state.profile, state.session, lease.generation);
    }
    this.runtimeVerified = false;
    const unknownTarget = state.pendingTarget;
    if (!intent.rememberTabs) state.resume = [];
    if (intent.preserve) {
      state.phase = "suspended"; state.targets = []; state.active = null; state.frame = null; state.pid = null; state.generation = null; state.pendingTarget = false;
      delete state.closeIntent;
      delete state.unownedSince;
      await this.save(false);
    } else {
      await unlink(this.file);
      this.state = undefined;
    }
    return { ...(await this.status()), ...(unknownTarget ? { unknown_target_not_adopted: true } : {}) };
  }
}
