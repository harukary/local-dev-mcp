import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, type AppContext } from "../../src/mcp/server.js";
import { ChatContextStore } from "../../src/project/context-store.js";
import { InteractiveTurnLeaseManager } from "../../src/mcp/turn-lease.js";
import { buildToolDefinitions } from "../../src/mcp/tool-definitions.js";
import { allowedBrowserProfiles } from "../../src/browser/agent-browser-mode.js";
import type { ProjectConfig } from "../../src/types.js";

afterEach(() => vi.unstubAllEnvs());

it("exposes agent-browser tools for all clients and restricts profile grants to the host policy", () => {
  for (const profile of ["chatgpt", "cloudflare", "muse"] as const) {
    const tools = buildToolDefinitions(profile);
    expect(tools.find(t => t.name === "browser.batch")?.inputSchema.properties).toHaveProperty("browser_context_id");
    expect(tools.find(t => t.name === "browser.start")?.inputSchema.properties).toHaveProperty("profile");
  }
  vi.stubEnv("LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY", JSON.stringify({ chatgpt: { "*": ["work"], restricted: [] } }));
  expect(allowedBrowserProfiles("chatgpt", "fixture")).toEqual(["work"]);
  expect(allowedBrowserProfiles("chatgpt", "restricted")).toEqual([]);
  expect(allowedBrowserProfiles("muse", "fixture")).toEqual([]);
});

describe.skipIf(process.env.LOCAL_DEV_MCP_AGENT_BROWSER_LIVE_TEST !== "1" || process.platform !== "darwin")("agent-browser MCP protocol", () => {
  it("dispatches real browser operations and rejects unowned contexts", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-dev-agent-mcp-test-"));
    vi.stubEnv("LOCAL_DEV_MCP_AGENT_BROWSER_HOME", join(root, "state"));
    vi.stubEnv("LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY", "{}");
    const fixture = createServer((_req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end('<input id="name" aria-label="Name"><button id="save" onclick="document.querySelector(\'#saved\').textContent=\'Saved\'">Save</button><div id="saved"></div>');
    }).listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const addr = fixture.address();
    if (!addr || typeof addr === "string") throw new Error("fixture unavailable");
    const project: ProjectConfig = { projectId: "fixture", displayName: "Fixture", hostRoot: root, sandboxRoot: root, sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 10, maxTimeoutSeconds: 30, networkPolicy: "ask", writePolicy: "allow", approvalMode: "never", deniedPaths: [], redactionProfile: "default" };
    const server = createMcpServer({
      registry: { has: (id: string) => id === "fixture", get: (id: string) => id === "fixture" ? project : undefined, getAll: () => [project] },
      contextStore: new ChatContextStore(), auditLogger: { log: vi.fn().mockResolvedValue(undefined) },
      toolUsageMetrics: { record: vi.fn(), recordCatalog: vi.fn() }, turnLeaseManager: new InteractiveTurnLeaseManager(),
    } as unknown as AppContext);
    const client = new Client({ name: "browser-test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: { project_id: "fixture", ...args }, _meta: { "openai/session": "browser-test" } });
    const payload = (result: Awaited<ReturnType<typeof call>>) => {
      expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(true);
      return result.structuredContent as Record<string, any>;
    };
    let cleaned = false;
    try {
      await server.connect(b); await client.connect(a);
      expect((await client.listTools()).tools.some(t => t.name === "browser.batch")).toBe(true);
      const start = payload(await call("browser.start", { profile: "anonymous", url: "http://127.0.0.1:" + addr.port }));
      expect(start.status).toBe("ready");
      const snapshot = payload(await call("browser.snapshot"));
      const name = String(snapshot.snapshot).match(/textbox "Name"[^\n]*\[ref=(e\d+)\]/)?.[1];
      expect(name).toBeTruthy();
      const typed = payload(await call("browser.type", { selector: "@" + name, text: "Example" }));
      expect(typed.action_applied).toBe(true);
      const batch = payload(await call("browser.batch", { steps: [
        { action: "click", selector: "#save" },
        { action: "wait", text: "Saved" },
        { action: "snapshot", interactive: false },
      ] }));
      expect(batch.completed).toBe(3);
      expect(String(batch.results[2].result.snapshot)).toContain("Saved");
      const screen = await call("browser.screenshot");
      expect(screen.isError).not.toBe(true);
      expect((screen.content as Array<{ type: string }>).some(c => c.type === "image")).toBe(true);
      const rejected = await call("browser.status", { browser_context_id: "b" + "1".repeat(32) });
      expect(rejected.isError).toBe(true);
      expect(payload(await call("browser.stop", { preserve: false })).status).toBe("not_created");
      cleaned = true;
    } finally {
      if (!cleaned) { try { cleaned = payload(await call("browser.stop", { preserve: false })).status === "not_created"; } catch { /* preserve recovery state */ } }
      await client.close(); await server.close(); fixture.close();
      if (cleaned) await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
