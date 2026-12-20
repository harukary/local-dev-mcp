import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatContextStore } from "../../src/project/context-store.js";
import type { AppContext } from "../../src/mcp/server.js";
import type { ProjectConfig } from "../../src/types.js";
import { androidDevices, AndroidConnectionError, type AndroidDevice } from "../../src/mcp/tools/mobile-android.js";
import { handleMobileCurrentApp, handleMobileSnapshot, runMobileToolOperation, handleMobileLaunchApp, handleMobileListDevices, handleMobileOpenUrl, handleMobilePress, handleMobileRestartApp, handleMobileScreenshot, handleMobileStatus, handleMobileStopApp, handleMobileSwipe, handleMobileTap, handleMobileTapElement, handleMobileType, handleMobileWait, parseAndroidCurrentApp } from "../../src/mcp/tools/mobile.js";

let tmpRoot = "";
let cliRoot = "";
const previousEnv = new Map<string, string | undefined>();

beforeEach(() => {
  const keys = ["LOCAL_DEV_MCP_AGENT_DEVICE_BIN", "LOCAL_DEV_MCP_ROAMRUNCTL_BIN", "ANDROID_HOME", "ANDROID_SDK_ROOT", "PATH", "LOCAL_DEV_MCP_ANDROID_DEVICES_FILE"];
  for (const key of keys) previousEnv.set(key, process.env[key]);

  // Unit tests must not enumerate the host's real simulators or paired devices.
  cliRoot = mkdtempSync(join(tmpdir(), "local-dev-mobile-clis-"));
  mkdirSync(join(cliRoot, "platform-tools"));
  writeFileSync(join(cliRoot, "xcrun"), "#!/bin/sh\nprintf '{\"devices\":{}}\\n'\n", { mode: 0o755 });
  const adb = "#!/bin/sh\nprintf 'List of devices attached\\n\\n'\n";
  writeFileSync(join(cliRoot, "adb"), adb, { mode: 0o755 });
  writeFileSync(join(cliRoot, "platform-tools", "adb"), adb, { mode: 0o755 });
  writeFileSync(join(cliRoot, "roamrunctl"), "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo test; fi\n", { mode: 0o755 });
  process.env.PATH = cliRoot + ":" + (previousEnv.get("PATH") ?? "");
  process.env.ANDROID_HOME = cliRoot;
  process.env.ANDROID_SDK_ROOT = cliRoot;
  process.env.LOCAL_DEV_MCP_ANDROID_DEVICES_FILE = join(cliRoot, "android-devices.json");
  process.env.LOCAL_DEV_MCP_ROAMRUNCTL_BIN = join(cliRoot, "roamrunctl");
  process.env.LOCAL_DEV_MCP_AGENT_DEVICE_BIN = join(cliRoot, "missing-agent-device");
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, previous] of previousEnv) {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  previousEnv.clear();
  if (tmpRoot) { rmSync(tmpRoot, { recursive: true, force: true }); tmpRoot = ""; }
  if (cliRoot) { rmSync(cliRoot, { recursive: true, force: true }); cliRoot = ""; }
});

function createProject(hostRoot: string): ProjectConfig {
  return {
    projectId: "alpha",
    displayName: "Alpha",
    hostRoot,
    sandboxRoot: hostRoot,
    sandboxType: "host",
    defaultShell: "/bin/bash",
    defaultTimeoutSeconds: 30,
    maxTimeoutSeconds: 300,
    networkPolicy: "ask",
    writePolicy: "allow",
    approvalMode: "catastrophic_only",
    deniedPaths: [".env", ".env.*", "secrets"],
    redactionProfile: "default",
  };
}

function createContext(project: ProjectConfig) {
  const contextStore = new ChatContextStore();
  contextStore.setCurrentProject("chat-a", project.projectId);
  return {
    registry: {
      has: (projectId: string) => projectId === project.projectId,
      get: (projectId: string) => (projectId === project.projectId ? project : undefined),
      getAll: () => [project],
    },
    contextStore,
    auditLogger: { log: vi.fn().mockResolvedValue(undefined) },
  } as unknown as AppContext;
}

function payload(result: { structuredContent?: unknown; content: Array<{ text?: string }> }) {
  // Text fallbacks may truncate large device lists; inspect structuredContent.
  return (result.structuredContent ?? JSON.parse(result.content[0].text ?? "{}")) as Record<string, any>;
}

describe("mobile tools", () => {
  it("parses Android foreground activities from dumpsys variants", () => {
    expect(parseAndroidCurrentApp("mCurrentFocus=Window{abc u0 dev.example.app/dev.example.app.MainActivity}")).toEqual({
      package_name: "dev.example.app",
      activity: "dev.example.app.MainActivity",
    });
    expect(parseAndroidCurrentApp("mResumedActivity: ActivityRecord{abc u0 com.example/.HomeActivity t42}")).toEqual({
      package_name: "com.example",
      activity: ".HomeActivity",
    });
    expect(parseAndroidCurrentApp("nothing useful")).toBeNull();
  });

  it("reports backend availability and device list shape", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));

    const result = await handleMobileStatus(ctx, "chat-a");
    const body = payload(result);

    expect(body.project_id).toBe("alpha");
    expect(result.structuredContent).toEqual(body);
    expect(body.backends).toMatchObject({
      ios_simctl: { available: expect.any(Boolean) },
      ios_physical_roamrunctl: { available: expect.any(Boolean) },
      ios_simulator_agent_device: { available: expect.any(Boolean) },
      android_adb: { available: expect.any(Boolean) },
      android_agent_device: { available: expect.any(Boolean) },
    });
    expect(Array.isArray(body.devices)).toBe(true);
    expect(body.artifact_dir).toBe(".local-dev-mcp/artifacts/tmp/mobile");
  }, 20_000);

  it("lists devices without requiring any device to exist", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));

    const result = await handleMobileListDevices(ctx, "chat-a");
    const body = payload(result);

    expect(body.project_id).toBe("alpha");
    expect(result.structuredContent).toEqual(body);
    expect(Array.isArray(body.devices)).toBe(true);
  }, 20_000);

  it("recovers only registered disconnected devices during public inventory", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));
    const offline: AndroidDevice = { id: "android:QA_LIST", alias: "qa-list", serial: "QA_LIST", name: "qa-list",
      platform: "android", type: "device", state: "offline", backend: "android_adb", transports: [] };
    const ready: AndroidDevice = { ...offline, state: "device", adb_serial: "100.70.1.4:37000", transport_id: 31, connection: "tailnet" };
    const unregistered = { ...offline, id: "android:OTHER", alias: undefined };
    const unauthorized = { ...offline, id: "android:AUTH", alias: "auth", state: "unauthorized" };
    vi.spyOn(androidDevices, "list").mockResolvedValue([offline, unregistered, unauthorized]);
    const ensure = vi.spyOn(androidDevices, "ensure").mockResolvedValueOnce(ready)
      .mockRejectedValueOnce(new AndroidConnectionError("MOBILE_ANDROID_OFFLINE", "offline", offline));
    const first = payload(await handleMobileListDevices(ctx, "chat-a"));
    expect(first.devices).toEqual(expect.arrayContaining([ready, unregistered, unauthorized]));
    expect(ensure).toHaveBeenCalledExactlyOnceWith(offline.id);
    const second = payload(await handleMobileStatus(ctx, "chat-a"));
    expect(second.devices).toEqual(expect.arrayContaining([{ ...offline, recovery: { status: "failed", code: "MOBILE_ANDROID_OFFLINE" } }]));
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(ctx.contextStore.get("chat-a")?.mobileDeviceId).toBeUndefined();
  }, 20_000);

  it("does not recover a registered device in the middle of another chat's operation", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));
    const offline: AndroidDevice = { id: "android:QA_LIST_BUSY", alias: "qa-list-busy", serial: "QA_LIST_BUSY", name: "qa-list-busy",
      platform: "android", type: "device", state: "offline", backend: "android_adb", transports: [] };
    const ready: AndroidDevice = { ...offline, state: "device", adb_serial: "100.70.1.4:37000", transport_id: 32, connection: "tailnet" };
    ctx.contextStore.setCurrentProject("chat-b", "alpha");
    vi.spyOn(androidDevices, "list").mockResolvedValue([offline]);
    vi.spyOn(androidDevices, "registeredId").mockResolvedValue(offline.id);
    const ensure = vi.spyOn(androidDevices, "ensure").mockResolvedValue(ready);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const start = new Promise<void>(resolve => { started = resolve; });
    const running = runMobileToolOperation(ctx, "chat-a", "mobile.tap", { device: offline.id }, async () => {
      started(); await gate; return { ok: true };
    });
    try {
      await start;
      const result = payload(await handleMobileListDevices(ctx, "chat-b"));
      expect(result.devices).toEqual(expect.arrayContaining([{ ...offline, recovery: { status: "busy" } }]));
      expect(ensure).toHaveBeenCalledExactlyOnceWith(offline.id);
    } finally {
      release();
      await running;
    }
  }, 20_000);

  it("returns a structured error when no requested device is found", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));

    const result = await handleMobileScreenshot(ctx, "chat-a", { device: "definitely-not-a-real-device-id" });
    const body = payload(result);

    expect(result.isError).toBe(true);
    expect(body.error.code).toBe("MOBILE_DEVICE_NOT_FOUND");
  }, 20_000);

  it("uses the stable identity for chat selection and pins the verified transport for direct ADB", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));
    const device: AndroidDevice = {
      id: "android:QA_SERIAL", name: "qa-phone", alias: "qa-phone", serial: "QA_SERIAL", platform: "android", type: "device",
      state: "device", backend: "android_adb", adb_serial: "192.168.1.2:37000", transport_id: 17, connection: "lan", transports: [],
    };
    const adb = join(cliRoot, "platform-tools", "adb");
    writeFileSync(adb, '#!/bin/sh\n[ "$1" = "-t" ] && [ "$2" = "17" ] || exit 99\nprintf "mCurrentFocus=Window{abc u0 com.example/.HomeActivity}\\n"\n', { mode: 0o755 });
    vi.spyOn(androidDevices, "registeredId").mockResolvedValueOnce(device.id);
    const ensure = vi.spyOn(androidDevices, "ensure").mockResolvedValue(device);
    const args = { device: "qa-phone" };
    const first = await runMobileToolOperation(ctx, "chat-a", "mobile.current_app", args, () => handleMobileCurrentApp(ctx, "chat-a", args));
    expect(payload(first).current).toEqual({ package_name: "com.example", activity: ".HomeActivity" });
    expect(ctx.contextStore.get("chat-a")?.mobileDeviceId).toBe(device.id);
    expect(args.device).toBe(device.id);
    const omitted = {};
    const second = await runMobileToolOperation(ctx, "chat-a", "mobile.current_app", omitted, () => handleMobileCurrentApp(ctx, "chat-a", omitted));
    expect(payload(second).ok).toBe(true);
    expect(ensure).toHaveBeenCalledTimes(2);
  });

  it("serializes different routes and aliases of one physical device, and never calls a mutation when preflight fails", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));
    const device: AndroidDevice = {
      id: "android:QA_LOCK", name: "qa-lock", platform: "android", type: "device", state: "device", backend: "android_adb",
      adb_serial: "192.168.1.3:37000", transport_id: 18, connection: "lan", transports: [],
    };
    vi.spyOn(androidDevices, "registeredId").mockImplementation(async input => input === "qa-lock" ? device.id : undefined);
    vi.spyOn(androidDevices, "resolve").mockResolvedValue(device);
    const ensure = vi.spyOn(androidDevices, "ensure").mockResolvedValue(device);
    const order: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const start = new Promise<void>(resolve => { started = resolve; });
    const first = runMobileToolOperation(ctx, "chat-a", "mobile.tap", { device: "qa-lock" }, async () => {
      order.push("first-start"); started(); await gate; order.push("first-end"); return { ok: true };
    });
    await start;
    const second = runMobileToolOperation(ctx, "chat-b", "mobile.tap", { device: "100.70.1.3:37000" }, async () => {
      order.push("second"); return { ok: true };
    });
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
    ensure.mockRejectedValueOnce(new AndroidConnectionError("MOBILE_ANDROID_OFFLINE", "offline", device));
    const mutate = vi.fn(async () => ({ ok: true }));
    const failed = await runMobileToolOperation(ctx, "chat-a", "mobile.tap", { device: "qa-lock" }, mutate);
    expect(failed).toMatchObject({ isError: true, structuredContent: { error: { code: "MOBILE_ANDROID_OFFLINE" }, action_applied: false, retry_action: false } });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("rejects a snapshot ref when the selected ADB transport changes", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));
    const device: AndroidDevice = {
      id: "android:QA_REF", name: "qa-ref", platform: "android", type: "device", state: "device", backend: "android_adb",
      adb_serial: "192.168.1.4:37000", transport_id: 21, connection: "lan", transports: [],
    };
    const agent = join(cliRoot, "agent-device");
    writeFileSync(agent, '#!/bin/sh\nprintf \'{"success":true,"data":{"nodes":[{"ref":"e1","label":"OK","rect":{"x":1,"y":2,"width":3,"height":4}}]}}\\n\'\n', { mode: 0o755 });
    process.env.LOCAL_DEV_MCP_AGENT_DEVICE_BIN = agent;
    vi.spyOn(androidDevices, "registeredId").mockResolvedValue(device.id);
    vi.spyOn(androidDevices, "ensure").mockResolvedValueOnce(device).mockResolvedValue({ ...device, adb_serial: "100.70.1.4:37000", transport_id: 22, connection: "tailnet" });
    const args = { device: device.id };
    const result = await runMobileToolOperation(ctx, "chat-a", "mobile.snapshot", args, () => handleMobileSnapshot(ctx, "chat-a", args));
    expect(payload(result).ok).toBe(true);
    const mutate = vi.fn(async () => ({ ok: true }));
    const failed = await runMobileToolOperation(ctx, "chat-a", "mobile.tap_element", { device: device.id, target: "@e1", snapshot_id: payload(result).snapshot_id }, mutate);
    expect(failed).toMatchObject({ isError: true, structuredContent: { error: { code: "STALE_SNAPSHOT" } } });
    expect(mutate).not.toHaveBeenCalled();
  });

  it("validates mobile action inputs before resolving devices", async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), "local-dev-mcp-mobile-"));
    const ctx = createContext(createProject(tmpRoot));

    const invalidUrl = await handleMobileOpenUrl(ctx, "chat-a", { url: "file:///etc/passwd" });
    expect(payload(invalidUrl).error.code).toBe("INVALID_URL");

    const invalidTap = await handleMobileTap(ctx, "chat-a", { x: undefined, y: 12 });
    expect(payload(invalidTap).error.code).toBe("INVALID_COORDINATES");

    const missingText = await handleMobileType(ctx, "chat-a", {});
    expect(payload(missingText).error.code).toBe("MISSING_TEXT");

    const missingElement = await handleMobileTapElement(ctx, "chat-a", {});
    expect(payload(missingElement).error.code).toBe("MISSING_TARGET");

    const missingApp = await handleMobileLaunchApp(ctx, "chat-a", {});
    expect(payload(missingApp).error.code).toBe("MISSING_APP");

    const missingStopApp = await handleMobileStopApp(ctx, "chat-a", {});
    expect(payload(missingStopApp).error.code).toBe("MISSING_APP");

    const missingRestartApp = await handleMobileRestartApp(ctx, "chat-a", {});
    expect(payload(missingRestartApp).error.code).toBe("MISSING_APP");

    const invalidSwipe = await handleMobileSwipe(ctx, "chat-a", { x1: 1, y1: 2, x2: undefined, y2: 4 });
    expect(payload(invalidSwipe).error.code).toBe("INVALID_COORDINATES");

    const invalidPress = await handleMobilePress(ctx, "chat-a", { key: undefined });
    expect(payload(invalidPress).error.code).toBe("INVALID_KEY");

    const missingWaitTarget = await handleMobileWait(ctx, "chat-a", {});
    expect(payload(missingWaitTarget).error.code).toBe("MISSING_TARGET");
  });
});
