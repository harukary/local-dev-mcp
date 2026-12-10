import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, access, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentBrowserSessions, BROWSER_TAB_IDLE_MS, sessionOwnerKey } from "../../src/browser/agent-sessions.js";
import { STABLE_CHROME, checkAgentBrowser } from "../../src/browser/agent-browser.js";
import { writePrivateJson } from "../../src/browser/agent-state.js";
import { CdpClient } from "../../src/browser/cdp-client.js";
import { parseDebuggerEndpoint } from "../../src/browser/managed-profiles.js";

const runLive = process.env.LOCAL_DEV_MCP_AGENT_BROWSER_LIVE_TEST === "1" && process.platform === "darwin";
describe.skipIf(!runLive)("agent-browser with isolated real Chrome", () => {
  it("uses refs, iframe, input, screenshot and suspension without copying any profile", async () => {
    await access(STABLE_CHROME);
    expect(await checkAgentBrowser()).toBe("0.45.0");
    const root = await mkdtemp(join(tmpdir(), "local-dev-agent-test-"));
    const fixture = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      if (req.url === "/frame") res.end('<button id="inside">Inner button</button>');
      else res.end('<h1>Fixture</h1><input aria-label="Name"><button onclick="document.querySelector(\'#saved\').textContent=\'Saved\'">Save</button><div id="saved"></div><iframe id="frame" src="/frame"></iframe>');
    }).listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const addr = fixture.address();
    if (!addr || typeof addr === "string") throw new Error("fixture unavailable");
    const url = "http://127.0.0.1:" + addr.port + "/";
    const runtime = new AgentBrowserSessions(root);
    const owner = { client: "test", context: "a", project: "fixture", worktree: "." };
    const session = <T>(fn: Parameters<typeof runtime.withSession<T>>[1]) => runtime.withSession(owner, fn);
    let cleaned = false;
    try {
      expect((await session(s => s.start(null, url))).status).toBe("ready");
      const snapshot = String((await session(s => s.page(["snapshot", "-i"]))).snapshot);
      expect(snapshot).toContain("Name");
      const ref = snapshot.match(/textbox "Name"[^\n]*\[ref=(e\d+)\]/)?.[1];
      expect(ref).toBeTruthy();
      await session(s => s.page(["fill", "@" + ref, "--", "Example"], { selector: "@" + ref }));
      await session(s => s.page(["click", "button"], { selector: "button" }));
      expect(String((await session(s => s.page(["get", "text", "#saved"], { selector: "#saved" }))).text)).toContain("Saved");
      const iframe = await session(s => s.page(["snapshot", "-i"], { frame: "#frame" }));
      expect(String(iframe.snapshot)).toContain("Inner button");
      expect((await session(s => s.screenshot())).byteLength).toBeGreaterThan(1000);
      const first = (await session(s => s.tabs()))[0].id;
      const second = await session(s => s.newTab(url));
      expect(first).not.toBe(second);
      await session(s => s.selectTab(first));
      expect((await session(s => s.tabs())).find(t => t.active)?.id).toBe(first);
      await expect(session(s => s.selectTab("F".repeat(32)))).rejects.toMatchObject({ code: "BROWSER_TARGET_NOT_OWNED" });
      // Failed observations leave the verified session usable.
      await expect(session(s => s.page(["get", "text", "#missing"], { selector: "#missing", timeoutMs: 1000 }))).rejects.toMatchObject({ outcome: "not_applied" });
      expect((await session(s => s.status())).status).toBe("ready");
      expect((await session(s => s.page(["snapshot", "-i"]))).snapshot).toContain("Name");
      await session(s => s.stop());
      expect((await session(s => s.status())).status).toBe("suspended");
      expect((await session(s => s.start(null))).status).toBe("ready");
      expect(await session(s => s.tabs())).toHaveLength(2);
      await session(s => s.stop(false)); cleaned = true;
    } finally {
      fixture.close();
      if (!cleaned) { try { await session(s => s.stop(false)); cleaned = true; } catch { /* keep recovery metadata */ } }
      if (cleaned) await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
  it("expires only idle owned tabs, skips a held session lock and stops the final profile lease", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-dev-idle-tabs-"));
    await writePrivateJson(join(root, "profiles", "fixture", "profile.json"), { version: 1, id: "fixture", launch: null, leases: [] });
    const runtime = new AgentBrowserSessions(root);
    const owner = { client: "test", context: "idle", project: "fixture", worktree: "." };
    const session = <T>(fn: Parameters<typeof runtime.withSession<T>>[1]) => runtime.withSession(owner, fn);
    const file = join(root, "sessions", sessionOwnerKey(owner), "session.json");
    let cleaned = false;
    try {
      await session(s => s.start("fixture"));
      const first = (await session(s => s.tabs()))[0].id;
      const second = await session(s => s.newTab());
      const now = Date.now();
      const state = JSON.parse(await readFile(file, "utf8"));
      state.targetLastUsedAt[first] = now - BROWSER_TAB_IDLE_MS;
      state.targetLastUsedAt[second] = now - BROWSER_TAB_IDLE_MS + 1;
      await writePrivateJson(file, state);
      await session(s => s.status());
      await session(s => s.tabs());
      await session(async () => {
        expect(await runtime.maintainIdleTabs(now)).toEqual({ closedTabs: 0, suspended: 0, failures: 0 });
      });
      expect(await runtime.maintainIdleTabs(now)).toEqual({ closedTabs: 1, suspended: 0, failures: 0 });
      expect((await session(s => s.tabs())).map(t => t.id)).toEqual([second]);
      expect(await runtime.profiles.status("fixture")).toMatchObject({ status: "running", sessions: 1 });
      await session(s => s.page(["get", "title"]));
      expect(await runtime.maintainIdleTabs(now + 1)).toEqual({ closedTabs: 0, suspended: 0, failures: 0 });
      const finalState = JSON.parse(await readFile(file, "utf8"));
      expect(finalState.targetLastUsedAt[second]).toBeGreaterThan(now - BROWSER_TAB_IDLE_MS + 1);
      expect(await runtime.maintainIdleTabs(finalState.targetLastUsedAt[second] + BROWSER_TAB_IDLE_MS))
        .toEqual({ closedTabs: 1, suspended: 1, failures: 0 });
      expect(await session(s => s.status())).toMatchObject({ status: "suspended", resumable_tab_count: 0 });
      expect(await runtime.profiles.status("fixture")).toMatchObject({ status: "stopped", sessions: 0 });
      await session(s => s.stop(false)); cleaned = true;
    } finally {
      if (!cleaned) { try { await session(s => s.stop(false)); await runtime.profiles.stop("fixture"); cleaned = true; } catch { /* retain recovery state */ } }
      if (cleaned) await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
  it("keeps two sessions pinned to distinct targets in one named profile", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-dev-agent-shared-test-"));
    // Provision a new stopped empty profile, never copy a real account or
    // interact with the ordinary browser's existing profiles.
    await writePrivateJson(join(root, "profiles", "fixture", "profile.json"), { version: 1, id: "fixture", launch: null, leases: [] });
    const runtime = new AgentBrowserSessions(root);
    const a = { client: "test", context: "a", project: "fixture", worktree: "." };
    const b = { ...a, context: "b" };
    let cleaned = false;
    try {
      const results = await Promise.all([runtime.withSession(a, s => s.start("fixture")), runtime.withSession(b, s => s.start("fixture"))]);
      expect(results.map(x => x.status)).toEqual(["ready", "ready"]);
      const [left, right] = await Promise.all([runtime.withSession(a, s => s.tabs()), runtime.withSession(b, s => s.tabs())]);
      expect(left).toHaveLength(1);
      expect(right).toHaveLength(1);
      expect(left[0].id).not.toBe(right[0].id);
      await expect(runtime.withSession(a, s => s.selectTab(right[0].id))).rejects.toMatchObject({ code: "BROWSER_TARGET_NOT_OWNED" });
      await expect(runtime.withSession(a, s => s.closeTab(right[0].id))).rejects.toMatchObject({ code: "BROWSER_TARGET_NOT_OWNED" });
      await expect(runtime.profiles.stop("fixture")).rejects.toMatchObject({ code: "BROWSER_PROFILE_BUSY" });
      await Promise.all([runtime.withSession(a, s => s.page(["eval", "document.title = 'A'"])), runtime.withSession(b, s => s.page(["eval", "document.title = 'B'"]))]);
      expect((await runtime.withSession(a, s => s.page(["get", "title"]))).title).toBe("A");
      expect((await runtime.withSession(b, s => s.page(["get", "title"]))).title).toBe("B");
      await runtime.withSession(a, s => s.stop(false));
      expect((await runtime.withSession(b, s => s.page(["get", "title"]))).title).toBe("B");
      await runtime.withSession(b, s => s.stop(false));
      expect((await runtime.profiles.status("fixture")).status).toBe("stopped");
      expect((await runtime.profiles.stop("fixture")).status).toBe("stopped");
      expect((await runtime.withSession(b, s => s.start("fixture"))).status).toBe("ready");
      // Simulate the operator quitting the dedicated fixture Chrome while a
      // session still holds a lease. The next start must not be blocked.
      const endpoint = parseDebuggerEndpoint(await readFile(join(root, "profiles", "fixture", "chrome", "DevToolsActivePort"), "utf8"));
      const cdp = new CdpClient("ws://127.0.0.1:" + endpoint.port + endpoint.browserPath, 3000);
      try { await cdp.connect(); await cdp.send("Browser.close").catch(() => undefined); }
      finally { cdp.close(); }
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const status = await runtime.profiles.status("fixture").catch(() => null);
        if (status?.status === "stopped") break;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      expect(await runtime.profiles.status("fixture")).toMatchObject({ status: "stopped", sessions: 1 });
      // A different context may start a new generation despite the stale lease.
      expect((await runtime.withSession(a, s => s.start("fixture"))).status).toBe("ready");
      expect(await runtime.profiles.status("fixture")).toMatchObject({ status: "running", sessions: 1 });
      // Retiring b's lost generation must leave the new Chrome and a alone.
      await runtime.withSession(b, s => s.stop(false));
      expect((await runtime.withSession(a, s => s.status())).status).toBe("ready");
      await runtime.withSession(a, s => s.stop(false));
      expect((await runtime.profiles.stop("fixture")).status).toBe("stopped");
      cleaned = true;
    } finally {
      if (!cleaned) {
        try { await runtime.withSession(a, s => s.stop(false)); await runtime.withSession(b, s => s.stop(false)); await runtime.profiles.stop("fixture"); cleaned = true; } catch { /* preserve private recovery state */ }
      }
      if (cleaned) await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
