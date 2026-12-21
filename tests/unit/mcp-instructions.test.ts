import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ChatContextStore } from "../../src/project/context-store.js";
import {
  createMcpServer,
  CLOUDFLARE_GEMINI_SERVER_INSTRUCTIONS,
  CLOUDFLARE_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
  type AppContext,
} from "../../src/mcp/server.js";

const closeables: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closeables.splice(0).map((item) => item.close().catch(() => undefined)));
});

describe("MCP server instructions", () => {
  it("advertises the project Skill discovery workflow during initialization", async () => {
    const ctx = {
      registry: {
        getAll: () => [],
        get: () => undefined,
        has: () => false,
      },
      contextStore: new ChatContextStore(),
      shellRunner: {},
      auditLogger: { log: vi.fn().mockResolvedValue(undefined) },
      toolUsageMetrics: {
        record: vi.fn(),
        recordCatalog: vi.fn(),
        snapshot: () => ({ version: 1, totals: { calls: 0 }, tools: {}, projects: {}, ratios: { shell_run_share: 0 } }),
      },
    } as unknown as AppContext;

    const client = new Client({ name: "test-client", version: "1.0.0" });
    const server = createMcpServer(ctx);
    closeables.push(client, server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(client.getInstructions()).toContain("ChatGPT Scheduled Tasks");
    expect(client.getInstructions()).toContain("pass project_id and optional working_dir directly");
    expect(client.getInstructions()).toContain("Call skills.list once for the selected or explicitly scoped project");
    expect(client.getInstructions()).toContain("call skills.read for that exact SKILL.md");
    expect(client.getInstructions()).toContain("Do not read unrelated skills");
    expect(client.getInstructions()).toContain("Do not call skills.list again unless the project changes");
    expect(client.getInstructions()).toContain("Use git.inspect/status/diff/log/show for read-only Git inspection");
    expect(client.getInstructions()).toContain("Use git.commit for normal commits of an already-reviewed staged snapshot");
    expect(client.getInstructions()).toContain("Use git.push for normal pushes of the current branch to its configured upstream");
    expect(client.getInstructions()).toContain("wait_ms=30000 and output=none");
    expect(client.getInstructions()).toContain("For model-only inspection of a project image, try image.read first");
    expect(client.getInstructions()).toContain("IMAGE_TOO_LARGE");
    expect(client.getInstructions()).toContain("preview_unavailable");
    expect(client.getInstructions()).toContain("artifact.link/resource materialization is a fallback");
    expect(client.getInstructions()).toContain("Move or copy files needed for future work");
    expect(client.getInstructions()).toContain("uploads after 7 days");
  });

  it("splits Cloudflare instructions between /mcp-claude and /mcp-gemini", async () => {
    const baseCtx = {
      registry: {
        getAll: () => [],
        get: () => undefined,
        has: () => false,
      },
      contextStore: new ChatContextStore(),
      shellRunner: {},
      auditLogger: { log: vi.fn().mockResolvedValue(undefined) },
      toolUsageMetrics: {
        record: vi.fn(),
        recordCatalog: vi.fn(),
        snapshot: () => ({ version: 1, totals: { calls: 0 }, tools: {}, projects: {}, ratios: { shell_run_share: 0 } }),
      },
      clientProfile: "cloudflare" as const,
    } as unknown as AppContext;

    const connect = async (ctx: AppContext) => {
      const client = new Client({ name: "test-client", version: "1.0.0" });
      const server = createMcpServer(ctx);
      closeables.push(client, server);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return client.getInstructions();
    };

    const claudeInstructions = await connect({ ...baseCtx, cloudflareClient: "claude" });
    expect(claudeInstructions).toBe(CLOUDFLARE_SERVER_INSTRUCTIONS);
    expect(claudeInstructions).not.toContain("Google Drive");

    const geminiInstructions = await connect({ ...baseCtx, cloudflareClient: "gemini" });
    expect(geminiInstructions).toBe(CLOUDFLARE_GEMINI_SERVER_INSTRUCTIONS);
    expect(geminiInstructions).toContain("Google Drive");

    const legacyInstructions = await connect({ ...baseCtx, cloudflareClient: undefined });
    expect(legacyInstructions).toBe(CLOUDFLARE_GEMINI_SERVER_INSTRUCTIONS);
  });
});
