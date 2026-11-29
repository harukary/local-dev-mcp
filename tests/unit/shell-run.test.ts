import { describe, expect, it, vi } from "vitest";
import { ChatContextStore } from "../../src/project/context-store.js";
import { handleShellRun } from "../../src/mcp/tools/shell-run.js";
import type { AppContext } from "../../src/mcp/server.js";

vi.mock("../../src/shell/credential-env.js", () => ({
  resolveCredentialEnv: vi.fn(async () => ({
    BWS_ACCESS_TOKEN: "test-token",
    PATH: "/tmp/bitwarden-bin:/usr/bin",
  })),
}));

describe("handleShellRun", () => {
  it("clears a stale selected project before returning an error", async () => {
    const contextStore = new ChatContextStore();
    contextStore.setCurrentProject("chat-a", "removed");

    const ctx = {
      registry: {
        has: (projectId: string) => projectId === "alpha",
        get: (projectId: string) => (projectId === "alpha" ? { projectId: "alpha" } : undefined),
        getAll: () => [{ projectId: "alpha" }],
      },
      contextStore,
      shellRunner: { run: vi.fn() },
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", { command: "pwd" });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe("PROJECT_NOT_SELECTED");
    expect(contextStore.getCurrentProject("chat-a")).toBeUndefined();
  });

  it("blocks forbidden-classified commands even in catastrophic_only mode", async () => {
    const contextStore = new ChatContextStore();
    contextStore.setCurrentProject("chat-a", "alpha");
    const shellRunner = { run: vi.fn() };

    const ctx = {
      registry: {
        has: (projectId: string) => projectId === "alpha",
        get: (projectId: string) => (projectId === "alpha" ? {
          projectId: "alpha",
          displayName: "Alpha",
          hostRoot: "/tmp/alpha",
          sandboxRoot: "/tmp/alpha",
          sandboxType: "host",
          defaultShell: "/bin/bash",
          defaultTimeoutSeconds: 30,
          maxTimeoutSeconds: 300,
          networkPolicy: "ask",
          writePolicy: "confirm",
          approvalMode: "catastrophic_only",
          deniedPaths: [".env"],
          redactionProfile: "default",
        } : undefined),
        getAll: () => [],
      },
      contextStore,
      shellRunner,
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", { command: "cat .env" });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe("FORBIDDEN_COMMAND");
    expect(shellRunner.run).not.toHaveBeenCalled();
    expect(ctx.auditLogger.log).toHaveBeenCalledWith(expect.objectContaining({
      event: "blocked_command",
      riskReasons: ["command accesses denied path: .env"],
      enforcementReason: "risk classifier forbids this command",
    }));
  });

  it("blocks catastrophic commands in catastrophic_only mode", async () => {
    const contextStore = new ChatContextStore();
    contextStore.setCurrentProject("chat-a", "alpha");
    const shellRunner = { run: vi.fn() };

    const ctx = {
      registry: {
        has: (projectId: string) => projectId === "alpha",
        get: (projectId: string) => (projectId === "alpha" ? {
          projectId: "alpha",
          displayName: "Alpha",
          hostRoot: "/tmp/alpha",
          sandboxRoot: "/tmp/alpha",
          sandboxType: "host",
          defaultShell: "/bin/bash",
          defaultTimeoutSeconds: 30,
          maxTimeoutSeconds: 300,
          networkPolicy: "ask",
          writePolicy: "confirm",
          approvalMode: "catastrophic_only",
          deniedPaths: [],
          redactionProfile: "default",
        } : undefined),
        getAll: () => [],
      },
      contextStore,
      shellRunner,
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", { command: "shutdown -h now" });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe("FORBIDDEN_COMMAND");
    expect(shellRunner.run).not.toHaveBeenCalled();
    expect(ctx.auditLogger.log).toHaveBeenCalledWith(expect.objectContaining({
      event: "blocked_command",
      riskReasons: ["default: read-only"],
      enforcementReason: "catastrophic command blocked by approval mode: catastrophic_only",
    }));
  });

  it.each([
    { name: "default", credentialApprovalMode: undefined, clientProfile: "chatgpt", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "APPROVAL_REQUIRED", command: "pnpm env:sync" },
    { name: "trusted project", credentialApprovalMode: "project_policy", clientProfile: "chatgpt", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "ok", command: "pnpm env:sync" },
    { name: "explicit separate approval", credentialApprovalMode: "always", clientProfile: "chatgpt", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "APPROVAL_REQUIRED", command: "pwd" },
    { name: "normal network approval", credentialApprovalMode: "project_policy", clientProfile: "chatgpt", approvalMode: "policy", writePolicy: "allow", networkPolicy: "ask", expected: "APPROVAL_REQUIRED", command: "curl https://example.com" },
    { name: "forbidden path", credentialApprovalMode: "project_policy", clientProfile: "chatgpt", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "FORBIDDEN_COMMAND", command: "cat .env" },
    { name: "catastrophic command", credentialApprovalMode: "project_policy", clientProfile: "chatgpt", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "FORBIDDEN_COMMAND", command: "shutdown -h now" },
    { name: "Cloudflare cannot perform separate approval", credentialApprovalMode: undefined, clientProfile: "cloudflare", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "APPROVAL_UNAVAILABLE", command: "pwd" },
    { name: "Cloudflare honors host project policy", credentialApprovalMode: "project_policy", clientProfile: "cloudflare", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "ok", command: "pwd" },
    { name: "Cloudflare rejects network commands requiring approval", credentialApprovalMode: "project_policy", clientProfile: "cloudflare", approvalMode: "policy", writePolicy: "allow", networkPolicy: "ask", expected: "APPROVAL_UNAVAILABLE", command: "curl https://example.com" },
    { name: "Muse cannot approve", credentialApprovalMode: "project_policy", clientProfile: "muse", approvalMode: "catastrophic_only", writePolicy: "allow", networkPolicy: "allow", expected: "APPROVAL_UNAVAILABLE", command: "pwd" },
  ])("applies credential approval policy: $name", async ({ credentialApprovalMode, clientProfile, approvalMode, writePolicy, networkPolicy, expected, command }) => {
    const contextStore = new ChatContextStore();
    contextStore.setCurrentProject("chat-a", "alpha");
    const shellRunner = {
      run: vi.fn().mockResolvedValue({
        projectId: "alpha",
        cwd: "/tmp/alpha",
        command: "pnpm env:sync",
        purpose: undefined,
        credentialScope: "bitwarden",
        riskLevel: "read",
        exitCode: 0,
        durationMs: 1,
        stdout: "ok",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        redactions: [],
      }),
    };
    const project = {
      projectId: "alpha",
      displayName: "Alpha",
      hostRoot: "/tmp/alpha",
      sandboxRoot: "/tmp/alpha",
      sandboxType: "host",
      defaultShell: "/bin/bash",
      defaultTimeoutSeconds: 30,
      maxTimeoutSeconds: 300,
      networkPolicy,
      writePolicy,
      approvalMode,
      credentialApprovalMode,
      deniedPaths: [".env"],
      redactionProfile: "default",
    };
    const ctx = {
      clientProfile,
      registry: {
        has: () => true,
        get: () => project,
        getAll: () => [project],
      },
      contextStore,
      shellRunner,
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", {
      command,
      credential_scope: "bitwarden",
    });

    if (expected === "ok") {
      expect(result.isError).not.toBe(true);
      expect(shellRunner.run).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ command, credentialScope: "bitwarden", env: expect.objectContaining({ BWS_ACCESS_TOKEN: "test-token" }) }),
        "chat-a"
      );
    } else {
      expect(result.isError).toBe(true);
      const error = JSON.parse(result.content[0].text).error;
      expect(error.code).toBe(expected);
      if (expected === "APPROVAL_UNAVAILABLE") expect(error).not.toHaveProperty("approval_request_id");
      expect(shellRunner.run).not.toHaveBeenCalled();
    }
  });
  it("requires async mode for long-running jobs", async () => {
    const contextStore = new ChatContextStore();
    const ctx = {
      registry: { has: () => true, get: () => undefined, getAll: () => [] },
      contextStore,
      shellRunner: { run: vi.fn() },
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", { command: "sleep 10", long_running: true });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe("INVALID_ARGUMENT");
  });


  it("rejects synchronous requests that approach the plugin deadline", async () => {
    const contextStore = new ChatContextStore();
    contextStore.setCurrentProject("chat-a", "alpha");
    const shellRunner = { run: vi.fn() };
    const project = {
      projectId: "alpha",
      defaultTimeoutSeconds: 30,
    };
    const ctx = {
      registry: {
        has: (projectId: string) => projectId === "alpha",
        get: (projectId: string) => (projectId === "alpha" ? project : undefined),
        getAll: () => [project],
      },
      contextStore,
      shellRunner,
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", { command: "sleep 300", timeout_seconds: 300 });
    const error = JSON.parse(result.content[0].text).error;

    expect(result.isError).toBe(true);
    expect(error.code).toBe("USE_ASYNC");
    expect(error.max_sync_timeout_seconds).toBe(240);
    expect(shellRunner.run).not.toHaveBeenCalled();
  });

  it("returns a structured timeout error that directs callers to async mode", async () => {
    const contextStore = new ChatContextStore();
    contextStore.setCurrentProject("chat-a", "alpha");
    const project = {
      projectId: "alpha",
      displayName: "Alpha",
      hostRoot: process.cwd(),
      sandboxRoot: process.cwd(),
      sandboxType: "host",
      defaultShell: "/bin/bash",
      defaultTimeoutSeconds: 30,
      maxTimeoutSeconds: 300,
      networkPolicy: "ask",
      writePolicy: "allow",
      approvalMode: "never",
      deniedPaths: [],
      redactionProfile: "default",
    };
    const shellRunner = {
      run: vi.fn().mockResolvedValue({
        projectId: "alpha",
        cwd: process.cwd(),
        command: "sleep 60",
        riskLevel: "read_only",
        exitCode: null,
        timedOut: true,
        durationMs: 30_000,
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        redactions: [],
      }),
    };
    const ctx = {
      registry: { has: () => true, get: () => project, getAll: () => [project] },
      contextStore,
      shellRunner,
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", { command: "sleep 60", timeout_seconds: 30 });
    const body = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(body.timed_out).toBe(true);
    expect(body.error.code).toBe("COMMAND_TIMEOUT");
    expect(body.error.message).toContain("async=true");
    expect(ctx.auditLogger.log).toHaveBeenCalledWith(expect.objectContaining({ error: "Command timed out after 30 seconds." }));
  });

  it("also rejects a project default timeout above the synchronous safety limit", async () => {
    const contextStore = new ChatContextStore();
    contextStore.setCurrentProject("chat-a", "alpha");
    const shellRunner = { run: vi.fn() };
    const project = {
      projectId: "alpha",
      defaultTimeoutSeconds: 300,
    };
    const ctx = {
      registry: {
        has: (projectId: string) => projectId === "alpha",
        get: (projectId: string) => (projectId === "alpha" ? project : undefined),
        getAll: () => [project],
      },
      contextStore,
      shellRunner,
      auditLogger: { log: vi.fn() },
    } as unknown as AppContext;

    const result = await handleShellRun(ctx, "chat-a", { command: "sleep 300" });
    const error = JSON.parse(result.content[0].text).error;

    expect(result.isError).toBe(true);
    expect(error.code).toBe("USE_ASYNC");
    expect(error.requested_timeout_seconds).toBe(300);
    expect(shellRunner.run).not.toHaveBeenCalled();
  });

});
