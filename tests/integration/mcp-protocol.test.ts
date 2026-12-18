import { writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { createMcpServer, type AppContext } from "../../src/mcp/server.js";
import { ChatContextStore } from "../../src/project/context-store.js";
import { ShellRunner } from "../../src/shell/runner.js";
import { ToolUsageMetrics } from "../../src/metrics/tool-usage.js";
import type { ProjectConfig } from "../../src/types.js";
import { hashOpenAiSubject } from "../../src/mcp/auth.js";
import { InteractiveTurnLeaseManager } from "../../src/mcp/turn-lease.js";

it("continues ChatGPT tool calls after 20 minutes, logs milestones, and pauses at 40 minutes", async () => {
  const lease = new InteractiveTurnLeaseManager();
  const log = vi.fn().mockResolvedValue(undefined);
  const ctx = {
    registry: { getAll: () => [], get: () => undefined, has: () => false },
    contextStore: new ChatContextStore(),
    shellRunner: {},
    auditLogger: { log },
    toolUsageMetrics: { record: vi.fn(), recordCatalog: vi.fn() },
    turnLeaseManager: lease,
  } as unknown as AppContext;
  const server = createMcpServer(ctx);
  const client = new Client({ name: "turn-lease-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const meta = { "openai/session": "synthetic-session", "local-dev/turn-request-id": "synthetic-turn" };
  const key = "chatgpt-session:synthetic-session:synthetic-turn";
  const minute = 60_000;
  const start = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    await server.connect(b);
    await client.connect(a);
    const call = () => client.callTool({ name: "project.list", arguments: {}, _meta: meta });
    expect((await call()).isError).toBeUndefined();
    now.mockReturnValue(start + 20 * minute);
    expect((await call()).structuredContent).not.toHaveProperty("status", "turn_paused");
    await call();
    now.mockReturnValue(start + 30 * minute);
    expect((await call()).structuredContent).not.toHaveProperty("status", "turn_paused");
    now.mockReturnValue(start + 40 * minute);
    const paused = await call();
    expect(paused.structuredContent).toMatchObject({ status: "turn_paused", turn_limit_seconds: 2400, tool_call_executed: false });
    const observations = log.mock.calls.map(([entry]) => entry).filter(entry => entry.event === "interactive_turn_long_running" || entry.event === "interactive_turn_paused");
    expect(observations).toMatchObject([
      { event: "interactive_turn_long_running", turnElapsedMs: 20 * minute, turnLimitMs: 40 * minute, turnMilestoneMinutes: 20 },
      { event: "interactive_turn_long_running", turnElapsedMs: 30 * minute, turnLimitMs: 40 * minute, turnMilestoneMinutes: 30 },
      { event: "interactive_turn_paused", turnElapsedMs: 40 * minute, turnLimitMs: 40 * minute },
    ]);
    expect(new Set(observations.map(entry => entry.turnKeyHash)).size).toBe(1);
    expect(observations[0].turnKeyHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(observations)).not.toContain(key);
    const fresh = await client.callTool({ name: "project.list", arguments: {}, _meta: { ...meta, "local-dev/turn-request-id": "next-turn" } });
    expect(fresh.structuredContent).not.toHaveProperty("status", "turn_paused");
  } finally {
    now.mockRestore();
    await client.close();
    await server.close();
  }
});

it("records shell observations through the dispatcher and attributes polls to their actual project", async () => {
  const root = join(dirname(process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!), "shell-usage-protocol");
  await mkdir(root);
  const project: ProjectConfig = { projectId: "fixture", displayName: "Fixture", hostRoot: root, sandboxRoot: root, sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 10, maxTimeoutSeconds: 30, networkPolicy: "ask", writePolicy: "allow", approvalMode: "never", deniedPaths: [], redactionProfile: "default" };
  const metrics = new ToolUsageMetrics(join(root, "usage.json"), { flush_every: 1 });
  const server = createMcpServer({ registry: { has: (id: string) => id === "fixture", get: (id: string) => id === "fixture" ? project : undefined, getAll: () => [project] }, contextStore: new ChatContextStore(), shellRunner: new ShellRunner(), auditLogger: { log: vi.fn() }, toolUsageMetrics: metrics, turnLeaseManager: new InteractiveTurnLeaseManager() } as unknown as AppContext);
  const client = new Client({ name: "shell-usage-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const run = (command: string, async = false) => client.callTool({ name: "shell.run", arguments: { project_id: "fixture", command, async } });
    await run("true");
    await run("false");
    const started = await run("printf synthetic", true);
    const job = JSON.parse((started.content as Array<{ text: string }>)[0].text);
    expect(job.job_id).toBeTruthy();
    const status = () => client.callTool({ name: "shell.status", arguments: { job_id: job.job_id, wait_ms: 30000, output: "none" } });
    await status();
    await status();
    await client.callTool({ name: "shell.status", arguments: { job_id: "missing-job" } });
    expect(metrics.view({ recent_days: 7, project_id: "fixture", prefix: "shell." })).toMatchObject({ tools: [
      { name: "shell.run", shell_usage: { measured_calls: 3, dimensions: { mode: { sync: 2, async: 1 }, outcome: { command_succeeded: 1, command_nonzero: 1, async_started: 1 } } } },
      { name: "shell.status", shell_usage: { measured_calls: 2, dimensions: { wait_ms: { "30000": 2 }, output: { none: 2 } }, job_polling: { distinct_jobs: 1, polls: 2 } } },
    ] });
    expect(metrics.view({ recent_days: 7, prefix: "shell.status" })).toMatchObject({ tools: [{ shell_usage: { measured_calls: 3, dimensions: { outcome: { tool_error: 1 } } } }] });
  } finally { await client.close(); await server.close(); metrics.flush(); }
});

it("enforces the ChatGPT subject allowlist through the actual dispatcher", async () => {
  const root = join(dirname(process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!), "subject-auth-protocol");
  await mkdir(root);
  await writeFile(join(root, "sample.txt"), "owner-only\n");
  const project: ProjectConfig = { projectId: "fixture", displayName: "Fixture", hostRoot: root, sandboxRoot: root, sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 10, maxTimeoutSeconds: 30, networkPolicy: "ask", writePolicy: "allow", approvalMode: "never", deniedPaths: [], redactionProfile: "default" };
  const contextStore = new ChatContextStore();
  const allowedSubject = "synthetic-owner";
  const rejectedSubject = "synthetic-rejected";
  contextStore.setCurrentProject(`chatgpt-user:${hashOpenAiSubject(allowedSubject)}`, "fixture");
  const metrics = new ToolUsageMetrics(join(root, "usage.json"), { flush_every: 1 });
  const auditLog = vi.fn();
  const server = createMcpServer({ registry: { has: () => true, get: () => project, getAll: () => [project] }, contextStore, shellRunner: new ShellRunner(), auditLogger: { log: auditLog }, toolUsageMetrics: metrics, allowedOpenAiSubject: allowedSubject } as unknown as AppContext);
  const client = new Client({ name: "local-subject-auth-regression", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);

    const denied = await client.callTool({
      name: "project.list",
      arguments: {},
      _meta: {
        "openai/subject": rejectedSubject,
        "openai/organization": "synthetic-organization",
        "openai/userAgent": "synthetic-user-agent",
      },
    });
    expect(denied.isError).toBe(true);
    expect(denied.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("not authorized") })]));

    const missing = await client.callTool({ name: "project.list", arguments: {} });
    expect(missing.isError).toBe(true);

    const allowed = await client.callTool({ name: "project.list", arguments: {}, _meta: { "openai/subject": allowedSubject } });
    expect(allowed.isError).toBeUndefined();

    const link = await client.callTool({ name: "artifact.link", arguments: { path: "sample.txt" }, _meta: { "openai/subject": allowedSubject } });
    expect(link.isError).toBeUndefined();
    await expect(client.readResource({ uri: "local-dev-artifact://fixture/sample.txt", _meta: { "openai/subject": rejectedSubject } })).rejects.toThrow("not authorized");
    const allowedResource = await client.readResource({ uri: "local-dev-artifact://fixture/sample.txt", _meta: { "openai/subject": allowedSubject } });
    expect(allowedResource.contents[0]).toMatchObject({ uri: "local-dev-artifact://fixture/sample.txt" });

    const entries = auditLog.mock.calls.map(([entry]) => entry);
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "openai_subject_authorization", openAiSubjectHash: hashOpenAiSubject(allowedSubject), openAiSubjectPresent: true, openAiSubjectAuthorized: true, openAiAuthorizationBasis: "owner_subject" }),
      expect.objectContaining({
        event: "openai_subject_authorization",
        openAiSubjectHash: hashOpenAiSubject(rejectedSubject),
        openAiSubjectPresent: true,
        openAiSubjectAuthorized: false,
        openAiAuthorizationBasis: "rejected",
        requestMetaKeys: ["openai/organization", "openai/subject", "openai/userAgent"],
        requestMetaUnknownKeyCount: 0,
      }),
      expect.objectContaining({
        event: "openai_subject_authorization",
        openAiSubjectPresent: false,
        openAiSubjectAuthorized: false,
        openAiAuthorizationBasis: "rejected",
        requestMetaKeys: [],
        requestMetaUnknownKeyCount: 0,
      }),
    ]));
    expect(JSON.stringify(entries)).not.toContain(allowedSubject);
    expect(JSON.stringify(entries)).not.toContain(rejectedSubject);
    expect(JSON.stringify(entries)).not.toContain("synthetic-organization");
    expect(JSON.stringify(entries)).not.toContain("synthetic-user-agent");
  } finally { await client.close(); await server.close(); metrics.flush(); }
});

it("negotiates MCP, discovers tools, validates calls, and runs a bounded batch through the actual dispatcher", async () => {
  const root = join(dirname(process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!), "protocol");
  await mkdir(root);
  await writeFile(join(root, "sample.txt"), "alpha\nbeta\n");
  const project: ProjectConfig = { projectId: "fixture", displayName: "Fixture", hostRoot: root, sandboxRoot: root, sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 10, maxTimeoutSeconds: 30, networkPolicy: "ask", writePolicy: "allow", approvalMode: "never", deniedPaths: [], redactionProfile: "default" };
  const contextStore = new ChatContextStore();
  contextStore.setCurrentProject("default", "fixture");
  const metrics = new ToolUsageMetrics(join(root, "usage.json"), { flush_every: 1 });
  const server = createMcpServer({ registry: { has: () => true, get: () => project, getAll: () => [project] }, contextStore, shellRunner: new ShellRunner(), auditLogger: { log: vi.fn() }, toolUsageMetrics: metrics } as unknown as AppContext);
  const client = new Client({ name: "local-protocol-regression", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const tools = (await client.listTools()).tools;
    expect(tools.some(tool => tool.name === "workspace.batch")).toBe(true);
    expect(tools.some(tool => tool.name === "artifact.link")).toBe(true);
    expect(tools.some(tool => tool.name === "project.open")).toBe(false);
    const hidden = await client.callTool({ name: "project.open", arguments: { project_id: "fixture" } });
    expect(hidden.isError).toBe(true);
    expect(hidden.structuredContent).toMatchObject({ error: { code: "TOOL_UNAVAILABLE" } });
    const invalid = await client.callTool({ name: "workspace.read", arguments: { path: 17 } });
    expect(invalid.isError).toBe(true);
    const result = await client.callTool({ name: "workspace.batch", arguments: { requests: [{ tool: "workspace.read", arguments: { path: "sample.txt", max_bytes: 5 } }, { tool: "workspace.list", arguments: {} }] } });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ results: [{ tool: "workspace.read", result: { path: "sample.txt", lines: [{ line: 1, text: "alpha" }], truncated: true } }, { tool: "workspace.list" }] });
    const batch = result.structuredContent as { results: Array<{ result: Record<string, unknown> }> };
    expect(batch.results[0].result).not.toHaveProperty("project_id");
    expect(batch.results[0].result).not.toHaveProperty("absolute_path");
    expect(batch.results[1].result).not.toHaveProperty("project_id");

    const link = await client.callTool({ name: "artifact.link", arguments: { path: "sample.txt" } });
    expect(link.isError).toBeUndefined();
    const linkContent = link.content.find((item) => item.type === "resource_link");
    expect(linkContent).toMatchObject({
      type: "resource_link",
      uri: "local-dev-artifact://fixture/sample.txt",
      name: "sample.txt",
      mimeType: "text/plain; charset=utf-8",
    });
    expect(JSON.stringify(link)).not.toContain(Buffer.from("alpha\nbeta\n").toString("base64"));

    const resource = await client.readResource({ uri: "local-dev-artifact://fixture/sample.txt" });
    expect(resource.contents[0]).toMatchObject({
      uri: "local-dev-artifact://fixture/sample.txt",
      mimeType: "text/plain; charset=utf-8",
    });
    const blob = "blob" in resource.contents[0] ? resource.contents[0].blob : "";
    expect(Buffer.from(blob, "base64").toString("utf8")).toBe("alpha\nbeta\n");
    expect(metrics.snapshot().totals.measurements?.calls).toBe(4);

    const mixed = await client.callTool({ name: "workspace.batch", arguments: {
      requests: [
        { tool: "workspace.read", arguments: { path: "sample.txt" } },
        { tool: "workspace.read", arguments: { path: "missing.txt" } },
      ],
    } });
    expect(mixed.isError).toBeUndefined();
    expect(mixed.structuredContent).toMatchObject({ results: [
      { result: { path: "sample.txt" } },
      { result: { error: { code: "PATH_NOT_FOUND" } } },
    ] });

    const allFailed = await client.callTool({ name: "workspace.batch", arguments: {
      requests: [{ tool: "workspace.read", arguments: { path: "missing.txt" } }],
    } });
    expect(allFailed.isError).toBeUndefined();
    expect(metrics.snapshot().tools["workspace.batch"]).toMatchObject({
      calls: 3, failures: 1, partial_failures: 1, batch_items_total: 5, batch_items_failed: 2,
      batch_item_error_codes: { PATH_NOT_FOUND: 2 },
    });
  } finally { await client.close(); await server.close(); metrics.flush(); }
});

it("supports larger workspace.batch budgets without dropping successful reads", async () => {
  const root = join(dirname(process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!), "protocol-batch-budget");
  await mkdir(root);
  await writeFile(join(root, "large.txt"), "x".repeat(100 * 1024) + "\n");
  const project: ProjectConfig = { projectId: "fixture", displayName: "Fixture", hostRoot: root, sandboxRoot: root, sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 10, maxTimeoutSeconds: 30, networkPolicy: "ask", writePolicy: "allow", approvalMode: "never", deniedPaths: [], redactionProfile: "default" };
  const contextStore = new ChatContextStore();
  contextStore.setCurrentProject("default", "fixture");
  const metrics = new ToolUsageMetrics(join(root, "usage.json"), { flush_every: 1 });
  const server = createMcpServer({ registry: { has: () => true, get: () => project, getAll: () => [project] }, contextStore, shellRunner: new ShellRunner(), auditLogger: { log: vi.fn() }, toolUsageMetrics: metrics } as unknown as AppContext);
  const client = new Client({ name: "local-batch-budget-regression", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const read = { tool: "workspace.read", arguments: { path: "large.txt", max_bytes: 128 * 1024 } };
  try {
    await server.connect(b);
    await client.connect(a);
    const standard = await client.callTool({ name: "workspace.batch", arguments: { requests: [read, read] } });
    const standardResults = (standard.structuredContent as { results: Array<{ result: any }> }).results;
    expect(standardResults.map(item => item.result.returned_bytes)).toEqual([100 * 1024 + 1, 100 * 1024 + 1]);
    expect(standardResults.every(item => item.result.truncated === false)).toBe(true);

    const extended = await client.callTool({ name: "workspace.batch", arguments: { max_bytes: 1024 * 1024, requests: Array.from({ length: 8 }, () => read) } });
    const extendedResults = (extended.structuredContent as { results: Array<{ result: any }> }).results;
    expect(extendedResults).toHaveLength(8);
    expect(extendedResults.every(item => item.result.returned_bytes === 100 * 1024 + 1)).toBe(true);

    const dense = await client.callTool({ name: "workspace.batch", arguments: { requests: Array.from({ length: 20 }, () => read) } });
    const denseResults = (dense.structuredContent as { results: Array<{ result: any }> }).results;
    expect(denseResults).toHaveLength(20);
    expect(denseResults.every(item => item.result.error === undefined && item.result.truncated === true && item.result.next_start_column > 0)).toBe(true);
    expect(denseResults.reduce((sum, item) => sum + item.result.returned_bytes, 0)).toBeLessThan(256 * 1024);

    const smallBudget = await client.callTool({ name: "workspace.batch", arguments: { max_bytes: 1024, requests: [read] } });
    expect(smallBudget.structuredContent).toMatchObject({ results: [{ result: { truncated: true, has_more: true } }] });
  } finally { await client.close(); await server.close(); metrics.flush(); }
});

it("keeps Scheduled Task project context request-scoped", async () => {
  const root = join(dirname(process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!), "scheduled-task-project-scope");
  await mkdir(root);
  await writeFile(join(root, "sample.txt"), "scheduled-scope\n");
  const project: ProjectConfig = { projectId: "fixture", displayName: "Fixture", hostRoot: root, sandboxRoot: root, sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 10, maxTimeoutSeconds: 30, networkPolicy: "ask", writePolicy: "allow", approvalMode: "never", deniedPaths: [], redactionProfile: "default" };
  const contextStore = new ChatContextStore();
  contextStore.setCurrentProject("default", "legacy-selection");
  const metrics = new ToolUsageMetrics(join(root, "usage.json"), { flush_every: 1 });
  const registry = {
    has: (projectId: string) => projectId === project.projectId,
    get: (projectId: string) => projectId === project.projectId ? project : undefined,
    getAll: () => [project],
  };
  const server = createMcpServer({ registry, contextStore, shellRunner: new ShellRunner(), auditLogger: { log: vi.fn() }, toolUsageMetrics: metrics } as unknown as AppContext);
  const client = new Client({ name: "scheduled-task-scope-regression", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const scheduledMeta = {
    "openai/locale": "ja-JP",
    "openai/userAgent": "scheduled-test-agent",
    "openai/userLocation": { country: "JP" },
    timezone: "Asia/Tokyo",
  };

  try {
    await server.connect(b);
    await client.connect(a);

    const select = await client.callTool({ name: "project.select", arguments: { project_id: "fixture" }, _meta: scheduledMeta });
    expect(select.isError).toBe(true);
    expect(select.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("STATELESS_PROJECT_CONTEXT") })]));

    const missingScope = await client.callTool({ name: "workspace.read", arguments: { path: "sample.txt" }, _meta: scheduledMeta });
    expect(missingScope.isError).toBe(true);
    expect(missingScope.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.stringContaining("PROJECT_SCOPE_REQUIRED") })]));

    const explicit = await client.callTool({ name: "workspace.read", arguments: { project_id: "fixture", path: "sample.txt" }, _meta: scheduledMeta });
    expect(explicit.isError).toBeUndefined();
    expect(explicit.structuredContent).toMatchObject({ project_id: "fixture", path: "sample.txt" });
    expect(contextStore.getCurrentProject("chatgpt-scheduled-task:stateless")).toBeUndefined();
    expect(contextStore.getCurrentProject("default")).toBe("legacy-selection");
  } finally {
    await client.close();
    await server.close();
    metrics.flush();
  }
});

it("audits HTTP subjects without changing an intentional tunnel-token-only policy", async () => {
  const root = join(dirname(process.env.LOCAL_DEV_MCP_JOB_STORE_DIR!), "subject-audit-only-protocol");
  await mkdir(root);
  const project: ProjectConfig = { projectId: "fixture", displayName: "Fixture", hostRoot: root, sandboxRoot: root, sandboxType: "host", defaultShell: "/bin/bash", defaultTimeoutSeconds: 10, maxTimeoutSeconds: 30, networkPolicy: "ask", writePolicy: "allow", approvalMode: "never", deniedPaths: [], redactionProfile: "default" };
  const metrics = new ToolUsageMetrics(join(root, "usage.json"), { flush_every: 1 });
  const auditLog = vi.fn();
  const server = createMcpServer({ registry: { has: () => true, get: () => project, getAll: () => [project] }, contextStore: new ChatContextStore(), shellRunner: new ShellRunner(), auditLogger: { log: auditLog }, toolUsageMetrics: metrics, openAiSubjectPolicy: "tunnel_only" } as unknown as AppContext);
  const client = new Client({ name: "local-subject-audit-only-regression", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const subject = "synthetic-tunnel-user";
    const result = await client.callTool({ name: "project.list", arguments: {}, _meta: { "openai/subject": subject } });
    expect(result.isError).toBeUndefined();
    expect(auditLog).toHaveBeenCalledWith(expect.objectContaining({
      event: "openai_subject_authorization",
      openAiSubjectHash: hashOpenAiSubject(subject),
      openAiSubjectAuthorized: true,
    }));
    expect(JSON.stringify(auditLog.mock.calls)).not.toContain(subject);
  } finally { await client.close(); await server.close(); metrics.flush(); }
});
