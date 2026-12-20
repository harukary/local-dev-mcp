import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { writeFile } from "node:fs/promises";
import { ARTIFACT_TMP, reserveScreenshot } from "../../artifacts/store.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AppContext } from "../server.js";
import type { ProjectConfig } from "../../types.js";
import { applyWorkingDirectory } from "../../project/working-directory.js";
import { handleImageRead } from "./image-read.js";
import { observeAfterAction } from "../observation.js";
import { structuredTextFallback } from "../output.js";
import { validateToolInput } from "../input-validation.js";
import { requestSignal } from "../request-context.js";
import { androidDevices, AndroidConnectionError, resolveAdbPath, type AndroidDevice } from "./mobile-android.js";
import {
  AgentDeviceCommandError,
  agentAndroidSnapshot,
  agentAndroidTapTarget,
  agentAndroidWait,
  agentIosLaunchApp,
  agentIosOpenUrl,
  agentIosPress,
  agentIosScreenshot,
  agentIosSnapshot,
  agentIosSwipe,
  agentIosTap,
  agentIosTapTarget,
  agentIosType,
  agentIosWait,
  isAgentDeviceAvailable,
  type AgentDeviceNode,
} from "./mobile-agent-device.js";
import {
  isRoamrunctlAvailable,
  listRoamrunctlDevices,
  roamrunctlScreenshot,
  roamrunctlTap,
  roamrunctlSwipe,
  roamrunctlType,
  roamrunctlLaunch,
  roamrunctlPress,
  roamrunctlElements,
  roamrunctlWait,
} from "./mobile-roamrunctl.js";

const execFileBase = promisify(execFile);
const execFileAsync: typeof execFileBase = ((file: string, args: string[], options: Record<string, unknown> = {}) => execFileBase(file, args, { timeout: 30_000, signal: requestSignal(), ...options })) as typeof execFileBase;

type MobileDevice = AndroidDevice | {
  id: string;
  name: string;
  platform: "ios";
  type: "simulator" | "device";
  state?: string;
  backend?: "ios_simctl" | "ios_roamrunctl";
};

function androidSerial(device: AndroidDevice): string {
  if (!device.adb_serial) throw new AndroidConnectionError("MOBILE_ANDROID_OFFLINE", "Android transport is not connected.", device);
  return device.adb_serial;
}

function androidSelector(device: AndroidDevice): string[] {
  return device.transport_id !== undefined ? ["-t", String(device.transport_id)] : ["-s", androidSerial(device)];
}

function transportKey(device: MobileDevice): string {
  return device.platform === "android" ? `${device.adb_serial ?? ""}|${device.transport_id ?? ""}` : device.id;
}

type ImageContent = { type: "image"; data: string; mimeType: string };
type JsonResult = {
  structuredContent: unknown;
  content: [{ type: "text"; text: string }, ...ImageContent[]];
};

type MobileObserve = "none" | "after" | "snapshot";
type MobileWaitFor = { target: string; timeout_ms?: number };

function jsonResult(value: unknown, imageContent: ImageContent[] = []): JsonResult {
  return {
    structuredContent: value,
    content: [{ type: "text", text: structuredTextFallback(value) }, ...imageContent],
  };
}

function extractImageContent(result: { content: Array<{ type: string; data?: string; mimeType?: string }> }): ImageContent[] {
  const image = result.content.find(
    (item) => item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string"
  );
  return image ? [{ type: "image", data: image.data!, mimeType: image.mimeType! }] : [];
}

function jsonError(code: string, message: string, details?: unknown) {
  return {
    structuredContent: { error: { code, message, details } },
    content: [{ type: "text", text: JSON.stringify({ error: { code, message, details } }) }],
    isError: true,
  };
}

const MOBILE_MUTATION_ERRORS = new Set([
  "MOBILE_TAP_FAILED", "MOBILE_TAP_ELEMENT_FAILED", "MOBILE_TYPE_FAILED",
  "MOBILE_SWIPE_FAILED", "MOBILE_PRESS_FAILED", "MOBILE_LAUNCH_APP_FAILED",
  "MOBILE_OPEN_URL_FAILED", "MOBILE_RESTART_APP_FAILED", "MOBILE_STOP_APP_FAILED",
  "MOBILE_BATCH_STEP_FAILED",
]);

function mobileError(code: string, err: unknown, details?: unknown) {
  // A failed observation/action can leave cached element geometry unreliable.
  const failedDevice = (details as { device?: MobileDevice } | undefined)?.device;
  if (failedDevice?.id) mobileSnapshots.delete(failedDevice.id);
  const failure = err instanceof AgentDeviceCommandError
    ? jsonError(code, err.message, {
      ...((details && typeof details === "object") ? details : {}),
      backend: "agent-device",
      agent_code: err.code,
      hint: err.hint,
      agent_details: err.details,
    })
    : jsonError(code, err instanceof Error ? err.message : String(err), details);
  if (!MOBILE_MUTATION_ERRORS.has(code)) return failure;
  // A failed transport call does not prove whether the physical action occurred.
  return { ...jsonResult({ ...(failure.structuredContent as object), action_applied: null, action_complete: false, verified: false, retry_action: false }), isError: true };
}

function activeProjectId(ctx: AppContext, chatContextId: string): string | undefined {
  const store = ctx.contextStore as {
    getActiveProject?: (chatContextId: string, isAvailable: (projectId: string) => boolean) => string | undefined;
    getCurrentProject?: (chatContextId: string) => string | undefined;
    clearCurrentProject?: (chatContextId: string) => void;
  };
  const isAvailable = (projectId: string) => ctx.registry.has(projectId);
  return typeof store.getActiveProject === "function"
    ? store.getActiveProject(chatContextId, isAvailable)
    : store.getCurrentProject?.(chatContextId);
}

function getProject(ctx: AppContext, chatContextId: string): ProjectConfig | { error: ReturnType<typeof jsonError> } {
  const projectId = activeProjectId(ctx, chatContextId);
  if (!projectId) return { error: jsonError("PROJECT_NOT_SELECTED", "No project is selected for this chat. Call project.select first.", { available_projects: ctx.registry.getAll().map((p) => p.projectId) }) };
  const project = ctx.registry.get(projectId);
  if (!project) {
    ctx.contextStore.clearCurrentProject(chatContextId);
    return { error: jsonError("PROJECT_NOT_SELECTED", "The selected project is no longer available. Call project.select first.", { available_projects: ctx.registry.getAll().map((p) => p.projectId) }) };
  }
  return applyWorkingDirectory(project, ctx.contextStore.getWorkingDirectory?.(chatContextId));
}

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync("bash", ["-lc", `command -v ${JSON.stringify(command)} >/dev/null 2>&1`], { maxBuffer: 1024 * 1024 });
    return true;
  } catch {
    return false;
  }
}

async function captureArtifact<T extends object>(project: ProjectConfig, prefix: string, extension: string, capture: (path: string) => Promise<T>) {
  const artifact = await reserveScreenshot(project, "mobile", prefix, extension);
  try {
    const extra = await capture(artifact.stagingPath);
    await artifact.commit();
    return { absolutePath: artifact.absolutePath, relativePath: artifact.relativePath, ...extra };
  } finally { await artifact.discard(); }
}

async function listIosSimulators(): Promise<MobileDevice[]> {
  try {
    const { stdout } = await execFileAsync("xcrun", ["simctl", "list", "devices", "available", "--json"], { maxBuffer: 8 * 1024 * 1024 });
    const parsed = JSON.parse(stdout) as { devices?: Record<string, Array<{ udid: string; name: string; state: string; isAvailable?: boolean }>> };
    const devices: MobileDevice[] = [];
    for (const runtimeDevices of Object.values(parsed.devices ?? {})) {
      for (const device of runtimeDevices) {
        if (device.isAvailable === false) continue;
        devices.push({ id: device.udid, name: device.name, platform: "ios", type: "simulator", state: device.state, backend: "ios_simctl" });
      }
    }
    return devices;
  } catch (error) { throw new Error(`iOS simulator discovery failed: ${error instanceof Error ? error.message : String(error)}`); }
}

async function listIosPhysicalDevices(): Promise<MobileDevice[]> {
  // Saved pairing aliases are not live-connectivity assertions.
  return await listRoamrunctlDevices();
}

async function listAndroidDevices(recoverRegistered: boolean): Promise<MobileDevice[]> {
  const devices = await androidDevices.list();
  if (!recoverRegistered) return devices;
  return await Promise.all(devices.map(async device => {
    // Only operator-registered physical phones are proactively recovered.
    // Never compete with another chat's pinned operation or batch.
    if (!device.alias || device.adb_serial || device.state === "unauthorized") return device;
    if (mobileQueues.has(device.id)) return { ...device, recovery: { status: "busy" as const } };
    const current = Promise.resolve().then(() => androidDevices.ensure(device.id));
    mobileQueues.set(device.id, current);
    try {
      const recovered = await current;
      if (mobileSnapshots.get(device.id)?.transport !== transportKey(recovered)) mobileSnapshots.delete(device.id);
      return recovered;
    } catch (error) {
      requestSignal()?.throwIfAborted();
      mobileSnapshots.delete(device.id);
      const failure = error instanceof AndroidConnectionError ? error : undefined;
      return { ...(failure?.device ?? device), recovery: { status: "failed" as const, code: failure?.code ?? "MOBILE_DEVICE_DISCOVERY_FAILED" } };
    } finally {
      if (mobileQueues.get(device.id) === current) mobileQueues.delete(device.id);
    }
  }));
}

async function listDevices(recoverRegistered = false) {
  const sources = ["ios_simctl", "ios_roamrunctl", "android_adb"];
  const results = await Promise.allSettled([
    listIosSimulators(),
    listIosPhysicalDevices(),
    listAndroidDevices(recoverRegistered),
  ]);
  return {
    devices: results.flatMap(result => result.status === "fulfilled" ? result.value : []),
    discovery: results.map((result, index) => ({ backend: sources[index], ok: result.status === "fulfilled", ...(result.status === "rejected" ? { error: result.reason instanceof Error ? result.reason.message : String(result.reason) } : {}) })),
  };
}

const mobileQueues = new Map<string, Promise<unknown>>();
const pinnedDevice = new AsyncLocalStorage<MobileDevice>();
const mobileSnapshots = new Map<string, { id: string; chat: string; capturedAt: number; transport: string }>();
const MOBILE_READ_ACTIONS = new Set(["mobile.snapshot", "mobile.screenshot", "mobile.current_app", "mobile.logs", "mobile.wait"]);

export function compactMobileNode(node: AgentDeviceNode): Record<string, unknown> {
  const compact: Record<string, unknown> = {};
  for (const key of ["ref", "type", "label", "identifier", "index", "parentIndex", "depth"] as const) {
    if (node[key] !== undefined) compact[key] = node[key];
  }
  if (node.value !== undefined && node.value !== node.label && node.value !== node.identifier) compact.value = node.value;
  if (node.enabled === false) compact.enabled = false;
  if (node.hittable === false) compact.hittable = false;
  if (node.visibleToUser === false) compact.visibleToUser = false;
  if (node.selected === true) compact.selected = true;
  if (node.checked === true) compact.checked = true;
  const rect = node.rect;
  if (rect && [rect.x, rect.y, rect.width, rect.height].every((value) => typeof value === "number" && Number.isFinite(value))) {
    compact.rect = [rect.x, rect.y, rect.width, rect.height];
  }
  return compact;
}

async function selectMobileDevice(deviceIdOrName?: string): Promise<MobileDevice | null> {
  // Explicit iPhone IDs do not depend on Xcode or ADB.
  if (deviceIdOrName?.startsWith("roamrunctl:")) {
    return (await listRoamrunctlDevices()).find(device => device.id === deviceIdOrName) ?? null;
  }
  if (deviceIdOrName && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(deviceIdOrName)) {
    return (await listIosSimulators()).find(device => device.id === deviceIdOrName) ?? null;
  }
  // A raw ADB endpoint is resolved only through verified Android identity, not fuzzy matching.
  if (deviceIdOrName?.includes(":") || deviceIdOrName?.startsWith("emulator-")) {
    return (await androidDevices.resolve(deviceIdOrName)) ?? null;
  }
  const { devices } = await listDevices();
  if (!deviceIdOrName) {
    const ready = devices.filter(device => device.state === "Booted" || device.state === "device" || device.state === "Connected");
    if (ready.length > 1) throw new Error("Multiple mobile devices are ready. Specify device by exact ID.");
    return ready[0] ?? (devices.length === 1 ? devices[0] : null);
  }
  const exact = devices.filter(device => device.id === deviceIdOrName || device.name === deviceIdOrName ||
    (device.platform === "android" && (device.alias === deviceIdOrName || device.serial === deviceIdOrName)));
  if (exact.length === 1) return exact[0];
  const needle = deviceIdOrName.toLowerCase();
  const candidates = exact.length ? exact : devices.filter(device => device.platform === "ios" &&
    (device.id.toLowerCase().includes(needle) || device.name.toLowerCase().includes(needle)));
  if (candidates.length > 1) throw new Error("Mobile device name is ambiguous. Specify an exact device ID.");
  return candidates[0] ?? null;
}

async function resolveDevice(deviceIdOrName?: string): Promise<MobileDevice | null> {
  const pinned = pinnedDevice.getStore();
  if (pinned && (!deviceIdOrName || deviceIdOrName === pinned.id)) return pinned;
  const selected = await selectMobileDevice(deviceIdOrName);
  return selected?.platform === "android" ? await androidDevices.ensure(selected.id) : selected;
}

function checkMobileElementRef(chat: string, device: MobileDevice, target: string, snapshotId?: string) {
  if (!/^@?e\d+$/.test(target.trim())) return undefined;
  const snapshot = mobileSnapshots.get(device.id);
  if (snapshot && snapshot.chat === chat && snapshot.transport === transportKey(device) && Date.now() - snapshot.capturedAt <= 60_000 && (snapshotId === undefined || snapshotId === snapshot.id)) return undefined;
  return jsonError("STALE_SNAPSHOT", "Capture a new mobile.snapshot before using an element ref. Device actions, transport changes and other chats invalidate prior refs.");
}

function connectionFailure(err: unknown, requested?: string) {
  const code = err instanceof AndroidConnectionError ? err.code : "MOBILE_DEVICE_DISCOVERY_FAILED";
  const device = err instanceof AndroidConnectionError ? err.device : undefined;
  const next = code === "MOBILE_ANDROID_OFFLINE" ? "mobile.screenshot" : "mobile.list_devices";
  const failure = jsonError(code, err instanceof Error ? err.message : String(err), { requested, device, next_tool: next });
  const value = { ...failure.structuredContent, action_applied: false, action_complete: false, verified: false, retry_action: false };
  return { structuredContent: value, content: [{ type: "text", text: structuredTextFallback(value) }], isError: true };
}

export async function runMobileToolOperation<T>(ctx: AppContext, chat: string, name: string, args: Record<string, unknown>, operation: () => Promise<T>): Promise<T | ReturnType<typeof jsonError>> {
  if (name === "mobile.status" || name === "mobile.list_devices") return await operation();
  const requested = typeof args.device === "string" ? args.device : ctx.contextStore.get(chat)?.mobileDeviceId;
  let selected: MobileDevice | null = null;
  let id: string;
  try {
    // A legacy chat's saved IP/port is not a durable identity. Require a fresh explicit selection.
    if (args.device === undefined && requested && !requested.startsWith("android:") &&
        !requested.startsWith("roamrunctl:") && requested.includes(":")) {
      return connectionFailure(new AndroidConnectionError("MOBILE_DEVICE_RESELECT_REQUIRED", "The saved Android endpoint is not a stable device ID. Select android:<serial> or its registered alias."), requested);
    }
    const registered = requested && !requested.startsWith("roamrunctl:") && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requested)
      ? await androidDevices.registeredId(requested) : undefined;
    if (registered) id = registered;
    else {
      selected = await selectMobileDevice(requested);
      if (!selected) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No matching mobile device is available. List devices and select its stable ID.", { requested });
      id = selected.id;
    }
  } catch (err) { return connectionFailure(err, requested); }
  // Take the lock by physical identity before reconnecting. Never lock by IP/port.
  const previous = mobileQueues.get(id) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(async () => {
    requestSignal()?.throwIfAborted();
    let device: MobileDevice;
    try {
      device = !selected || selected.platform === "android" ? await androidDevices.ensure(id) : selected;
    } catch (err) {
      mobileSnapshots.delete(id);
      return connectionFailure(err, requested);
    }
    if (mobileSnapshots.get(id)?.transport !== transportKey(device)) mobileSnapshots.delete(id);
    if ((name === "mobile.tap_element" || name === "mobile.wait") && typeof args.target === "string") {
      const stale = checkMobileElementRef(chat, device, args.target, typeof args.snapshot_id === "string" ? args.snapshot_id : undefined);
      if (stale) return stale;
    }
    // Pin one verified route for the whole call/batch. Never replay an uncertain action.
    if (name !== "mobile.batch" && (!MOBILE_READ_ACTIONS.has(name) || name === "mobile.wait")) mobileSnapshots.delete(device.id);
    args.device = device.id;
    const context = ctx.contextStore.getOrCreate(chat);
    if (context.mobileDeviceId !== device.id) {
      context.mobileDeviceId = device.id;
      await ctx.contextStore.save();
    }
    return await pinnedDevice.run(device, operation);
  });
  mobileQueues.set(id, current);
  try { return await current; }
  finally { if (mobileQueues.get(id) === current) mobileQueues.delete(id); }
}

function isPhysicalIos(device: MobileDevice): boolean {
  return device.platform === "ios" && device.type === "device";
}

async function screenshotIosSimulator(project: ProjectConfig, device: MobileDevice) {
  return captureArtifact(project, "ios-shot", "png", async (path) => {
    await execFileAsync("xcrun", ["simctl", "io", device.id, "screenshot", path], { maxBuffer: 10 * 1024 * 1024 });
    return {};
  });
}

async function screenshotIosPhysical(project: ProjectConfig, device: MobileDevice, chat: string) {
  return captureArtifact(project, "ios-device-shot", "jpg", async (path) => {
    const capture = await roamrunctlScreenshot(device.id, chat);
    await writeFile(path, capture.bytes, { mode: 0o600, flag: "wx" });
    return { capture: { width: capture.width, height: capture.height, coordinate_space: "image-pixels" } };
  });
}

async function screenshotAndroid(project: ProjectConfig, device: AndroidDevice) {
  return captureArtifact(project, "android-shot", "png", async (path) => {
    const adb = await resolveAdbPath();
    if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
    const { stdout } = await execFileAsync(adb, [...androidSelector(device), "exec-out", "screencap", "-p"], {
      encoding: "buffer",
      maxBuffer: 20 * 1024 * 1024,
    } as Parameters<typeof execFile>[2]);
    await writeFile(path, stdout as Buffer, { mode: 0o600, flag: "wx" });
    return {};
  });
}

async function screenshotDevice(project: ProjectConfig, device: MobileDevice, chat: string) {
  if (device.platform === "android") return await screenshotAndroid(project, device);
  return isPhysicalIos(device)
    ? await screenshotIosPhysical(project, device, chat)
    : await screenshotIosSimulator(project, device);
}

export async function handleMobileStatus(ctx: AppContext, chatContextId: string) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const [xcrunAvailable, adbPath, agentDeviceAvailable, roamrunctlAvailable, discovery] = await Promise.all([
    commandExists("xcrun"),
    resolveAdbPath(),
    isAgentDeviceAvailable(),
    isRoamrunctlAvailable(),
    listDevices(true),
  ]);
  return jsonResult({
    project_id: project.projectId,
    backends: {
      ios_simctl: { available: xcrunAvailable },
      ios_physical_roamrunctl: {
        available: roamrunctlAvailable,
        saved_pairings: discovery.devices.filter((device) => device.backend === "ios_roamrunctl").length,
        connection_verified: false,
      },
      ios_simulator_agent_device: { available: agentDeviceAvailable },
      android_adb: { available: !!adbPath, path: adbPath },
      android_agent_device: { available: agentDeviceAvailable && !!adbPath, adb_path: adbPath },
    },
    ...discovery,
    artifact_dir: ARTIFACT_TMP + "/mobile",
  });
}

export async function handleMobileListDevices(ctx: AppContext, chatContextId: string) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  return jsonResult({ project_id: project.projectId, ...await listDevices(true) });
}

export async function handleMobileScreenshot(ctx: AppContext, chatContextId: string, args: { device?: string } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    const screenshot = await screenshotDevice(project, device, chatContextId);
    const imageResult = await handleImageRead(ctx, chatContextId, { path: screenshot.relativePath });
    const imageText = imageResult.content[0]?.type === "text" ? imageResult.content[0].text : "{}";
    const screenshotMetadata = JSON.parse(String(imageText || "{}"));
    const imageContent = extractImageContent(imageResult);
    return jsonResult({
      ok: true,
      project_id: project.projectId,
      action: "mobile.screenshot",
      device,
      screenshot: screenshotMetadata,
      ...("capture" in screenshot ? { capture: screenshot.capture } : {}),
      image_read: { path: screenshot.relativePath },
    }, imageContent);
  } catch (err) {
    return mobileError("MOBILE_SCREENSHOT_FAILED", err, { device });
  }
}

function validateUrlForMobile(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

async function screenshotPayload(ctx: AppContext, chatContextId: string, project: ProjectConfig, device: MobileDevice, action: string, extra: Record<string, unknown> = {}) {
  const screenshot = await screenshotDevice(project, device, chatContextId);
  const imageResult = await handleImageRead(ctx, chatContextId, { path: screenshot.relativePath });
  const imageText = imageResult.content[0]?.type === "text" ? imageResult.content[0].text : "{}";
  if (imageResult.isError) throw new Error(`Screenshot saved but image inspection failed: ${imageText}`);
  const screenshotMetadata = JSON.parse(String(imageText || "{}"));
  const imageContent = extractImageContent(imageResult);
  return jsonResult({
    ok: true,
    project_id: project.projectId,
    action,
    device,
    ...extra,
    screenshot: screenshotMetadata,
    image_read: { path: screenshot.relativePath },
  }, imageContent);
}

async function observeOrJson(ctx: AppContext, chatContextId: string, project: ProjectConfig, device: MobileDevice, action: string, observe: MobileObserve | undefined, payload: Record<string, unknown>, waitFor?: MobileWaitFor) {
  return await observeAfterAction(action, async () => {
    const waited = waitFor ? await handleMobileWait(ctx, chatContextId, { device: device.id, target: waitFor.target, timeout_ms: waitFor.timeout_ms }) : undefined;
    if (waited && "isError" in waited && waited.isError) return waited;
    const wait = waited && "structuredContent" in waited ? waited.structuredContent : undefined;
    const details = { ...payload, action_applied: true, action_complete: true, verified: !!waitFor, verification_deferred: !waitFor, ...(wait === undefined ? {} : { wait }) };
    if (observe === undefined || observe === "none") return jsonResult({ ok: true, project_id: project.projectId, action, device, ...details });
    if (observe === "snapshot") {
      const snapshot = await handleMobileSnapshot(ctx, chatContextId, { device: device.id, limit: 100 });
      if ("isError" in snapshot && snapshot.isError) return snapshot;
      const data = "structuredContent" in snapshot ? snapshot.structuredContent : {};
      return jsonResult({ ...(data && typeof data === "object" ? data : {}), ...details, action });
    }
    return await screenshotPayload(ctx, chatContextId, project, device, action, details);
  });
}

const VISUAL_TARGET_ERRORS = new Set(["ELEMENT_NOT_FOUND", "TARGET_NOT_FOUND", "NO_MATCH", "AMBIGUOUS_TARGET", "NOT_HITTABLE", "ELEMENT_NOT_HITTABLE", "STALE_ELEMENT"]);

async function mobileTargetError(ctx: AppContext, chat: string, project: ProjectConfig, device: MobileDevice, err: unknown, target: string) {
  const failure = mobileError("MOBILE_TAP_ELEMENT_FAILED", err, { device, target });
  const details = { ...(failure.structuredContent as object), action_applied: null, action_complete: false, verified: false, retry_action: false };
  const recovery: Record<string, unknown> = { next_tool: "mobile.screenshot", replay_action: false, next_step: "Inspect the current page before deciding whether a new tap is needed." };
  let images: ImageContent[] = [];
  if (err instanceof AgentDeviceCommandError && VISUAL_TARGET_ERRORS.has(err.code ?? "")) {
    // Only lookup/visibility failures get an extra capture. Never hide the original failure.
    try {
      const evidence = await screenshotPayload(ctx, chat, project, device, "mobile.error_observation");
      images = extractImageContent(evidence);
      if (images.length) {
        recovery.next_tool = null;
        recovery.screenshot = (evidence.structuredContent as { image_read?: unknown }).image_read;
      }
    } catch { /* The original UI error remains authoritative. */ }
  }
  return { ...jsonResult({ ...details, recovery }, images), isError: true };
}

export async function handleMobileBoot(ctx: AppContext, chatContextId: string, args: { device?: string } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No iOS simulator was found to boot.", { device: args.device });
  if (device.platform !== "ios" || device.type !== "simulator") return jsonError("MOBILE_BOOT_UNSUPPORTED", "mobile.boot supports iOS simulators only; physical devices are already running.", { device });
  try {
    if (device.state !== "Booted") {
      try {
        await execFileAsync("xcrun", ["simctl", "boot", device.id], { maxBuffer: 2 * 1024 * 1024 });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!message.includes("Unable to boot device in current state") && !message.includes("Booted")) throw err;
      }
    }
    try { await execFileAsync("open", ["-a", "Simulator"], { maxBuffer: 1024 * 1024 }); } catch { /* ignore */ }
    const refreshed = await selectMobileDevice(device.id);
    return jsonResult({ ok: true, project_id: project.projectId, action: "mobile.boot", device: refreshed ?? { ...device, state: "Booted" } });
  } catch (err) {
    return jsonError("MOBILE_BOOT_FAILED", err instanceof Error ? err.message : String(err), { device });
  }
}

export async function handleMobileOpenUrl(ctx: AppContext, chatContextId: string, args: { device?: string; url?: string; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const url = validateUrlForMobile(args.url ?? "");
  if (!url) return jsonError("INVALID_URL", "mobile.open_url requires a non-file URL.", { url: args.url });
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    if (isPhysicalIos(device)) {
      throw new Error("roamrunctl does not support mobile.open_url. Use app-specific navigation after observing the screen.");
    } else if (device.platform === "ios") {
      await execFileAsync("xcrun", ["simctl", "openurl", device.id, url], { maxBuffer: 2 * 1024 * 1024 });
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await execFileAsync(adb, [...androidSelector(device), "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url], { maxBuffer: 2 * 1024 * 1024 });
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 800));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.open_url", args.observe, { url }, args.wait_for);
  } catch (err) {
    return mobileError("MOBILE_OPEN_URL_FAILED", err, { device, url });
  }
}

export async function handleMobileTap(ctx: AppContext, chatContextId: string, args: { device?: string; x?: number; y?: number; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (typeof args.x !== "number" || typeof args.y !== "number") return jsonError("INVALID_COORDINATES", "mobile.tap requires numeric x and y coordinates.", { x: args.x, y: args.y });
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    if (isPhysicalIos(device)) {
      await roamrunctlTap(device.id, chatContextId, args.x, args.y);
    } else if (device.platform === "ios") {
      await agentIosTap(device.id, args.x, args.y);
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await execFileAsync(adb, [...androidSelector(device), "shell", "input", "tap", String(Math.round(args.x)), String(Math.round(args.y))], { maxBuffer: 2 * 1024 * 1024 });
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 400));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.tap", args.observe, { x: Math.round(args.x), y: Math.round(args.y) }, args.wait_for);
  } catch (err) {
    return mobileError("MOBILE_TAP_FAILED", err, { device, x: args.x, y: args.y });
  }
}

function androidInputText(text: string): string {
  return text.replace(/%/g, "%25").replace(/\s/g, "%s").replace(/'/g, "\\'").replace(/"/g, '\\"');
}

export async function handleMobileType(ctx: AppContext, chatContextId: string, args: { device?: string; text?: string; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (args.text === undefined) return jsonError("MISSING_TEXT", "mobile.type requires text.");
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    if (isPhysicalIos(device)) {
      await roamrunctlType(device.id, chatContextId, args.text);
    } else if (device.platform === "ios") {
      await agentIosType(device.id, args.text);
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await execFileAsync(adb, [...androidSelector(device), "shell", "input", "text", androidInputText(args.text)], { maxBuffer: 2 * 1024 * 1024 });
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 400));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.type", args.observe, { characters: [...args.text].length }, args.wait_for);
  } catch (err) {
    return mobileError("MOBILE_TYPE_FAILED", err, { device });
  }
}

function nodeMatchesQuery(node: AgentDeviceNode, query: string): boolean {
  const needle = query.toLowerCase();
  return [node.ref, node.type, node.label, node.identifier, node.value]
    .some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}

export async function handleMobileSnapshot(ctx: AppContext, chatContextId: string, args: { device?: string; query?: string; limit?: number } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    let nodes: AgentDeviceNode[];
    if (isPhysicalIos(device)) {
      nodes = (await roamrunctlElements(device.id)).map((label) => ({ type: "Text", label }));
    } else if (device.platform === "ios") {
      nodes = await agentIosSnapshot(device.id);
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      nodes = await agentAndroidSnapshot(androidSerial(device), adb);
    }
    const filtered = args.query ? nodes.filter((node) => nodeMatchesQuery(node, args.query!)) : nodes;
    const limit = Math.min(1000, Math.max(1, Math.round(args.limit ?? 250)));
    const snapshotId = randomUUID();
    if (mobileSnapshots.size >= 100) mobileSnapshots.delete(mobileSnapshots.keys().next().value!);
    mobileSnapshots.set(device.id, { id: snapshotId, chat: chatContextId, capturedAt: Date.now(), transport: transportKey(device) });
    return jsonResult({
      ok: true,
      project_id: project.projectId,
      action: "mobile.snapshot",
      snapshot_id: snapshotId,
      device,
      total_nodes: nodes.length,
      matched_nodes: filtered.length,
      query: args.query ?? null,
      truncated: filtered.length > limit,
      ...(isPhysicalIos(device) ? { positions_available: false, element_refs_available: false } : {}),
      nodes: filtered.slice(0, limit).map(compactMobileNode),
    });
  } catch (err) {
    return mobileError("MOBILE_SNAPSHOT_FAILED", err, { device });
  }
}

export async function handleMobileTapElement(ctx: AppContext, chatContextId: string, args: { device?: string; target?: string; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (!args.target?.trim()) return jsonError("MISSING_TARGET", "mobile.tap_element requires a snapshot ref, text, or selector target.");
  const target = args.target.trim();
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  if (isPhysicalIos(device)) {
    return jsonError("MOBILE_TAP_ELEMENT_UNSUPPORTED", "roamrunctl accessibility captions have no element positions or tappable refs. Use mobile.screenshot and mobile.tap with image-pixel coordinates.", { device, target });
  }
  try {
    if (device.platform === "ios") {
      await agentIosTapTarget(device.id, target);
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await agentAndroidTapTarget(androidSerial(device), adb, target, device.transport_id);
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 400));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.tap_element", args.observe, { target }, args.wait_for);
  } catch (err) {
    return await mobileTargetError(ctx, chatContextId, project, device, err, target);
  }
}

export async function handleMobileLaunchApp(ctx: AppContext, chatContextId: string, args: { device?: string; app?: string; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (!args.app?.trim()) return jsonError("MISSING_APP", "mobile.launch_app requires an app name, bundle ID, or Android package.");
  const app = args.app.trim();
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    if (isPhysicalIos(device)) {
      await roamrunctlLaunch(device.id, app);
    } else if (device.platform === "ios") {
      await agentIosLaunchApp(device.id, app);
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await execFileAsync(adb, [...androidSelector(device), "shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"], { maxBuffer: 2 * 1024 * 1024 });
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 800));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.launch_app", args.observe, { app }, args.wait_for);
  } catch (err) {
    return mobileError("MOBILE_LAUNCH_APP_FAILED", err, { device, app });
  }
}

export async function handleMobileSwipe(ctx: AppContext, chatContextId: string, args: { device?: string; x1?: number; y1?: number; x2?: number; y2?: number; duration_ms?: number; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const coords = [args.x1, args.y1, args.x2, args.y2];
  if (coords.some((value) => typeof value !== "number")) return jsonError("INVALID_COORDINATES", "mobile.swipe requires numeric x1, y1, x2, and y2.", { x1: args.x1, y1: args.y1, x2: args.x2, y2: args.y2 });
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  const duration = Math.max(0, Math.round(args.duration_ms ?? 500));
  try {
    if (isPhysicalIos(device)) {
      await roamrunctlSwipe(device.id, chatContextId, args.x1!, args.y1!, args.x2!, args.y2!, duration);
    } else if (device.platform === "ios") {
      await agentIosSwipe(device.id, args.x1!, args.y1!, args.x2!, args.y2!, duration);
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await execFileAsync(adb, [...androidSelector(device), "shell", "input", "swipe", String(Math.round(args.x1!)), String(Math.round(args.y1!)), String(Math.round(args.x2!)), String(Math.round(args.y2!)), String(duration)], { maxBuffer: 2 * 1024 * 1024 });
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 400));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.swipe", args.observe, { x1: args.x1, y1: args.y1, x2: args.x2, y2: args.y2, duration_ms: duration }, args.wait_for);
  } catch (err) {
    return mobileError("MOBILE_SWIPE_FAILED", err, { device });
  }
}

export async function handleMobilePress(ctx: AppContext, chatContextId: string, args: { device?: string; key?: "home" | "back"; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (args.key !== "home" && args.key !== "back") return jsonError("INVALID_KEY", "mobile.press supports key=home or key=back.", { key: args.key });
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    if (isPhysicalIos(device)) {
      if (args.key === "back") return jsonError("MOBILE_PRESS_UNSUPPORTED", "roamrunctl has no iOS Back button; observe the screen and tap its visible Back control.", { device });
      await roamrunctlPress(device.id);
    } else if (device.platform === "ios") {
      await agentIosPress(device.id, args.key);
    } else {
      const keyCode = args.key === "home" ? "KEYCODE_HOME" : "KEYCODE_BACK";
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await execFileAsync(adb, [...androidSelector(device), "shell", "input", "keyevent", keyCode], { maxBuffer: 2 * 1024 * 1024 });
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 400));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.press", args.observe, { key: args.key }, args.wait_for);
  } catch (err) {
    return mobileError("MOBILE_PRESS_FAILED", err, { device, key: args.key });
  }
}

export function parseAndroidCurrentApp(output: string): { package_name: string; activity: string } | null {
  const patterns = [
    /mCurrentFocus=.*?\s(?:u\d+\s+)?([A-Za-z0-9._]+)\/([A-Za-z0-9._$]+)/,
    /mResumedActivity:.*?\s(?:u\d+\s+)?([A-Za-z0-9._]+)\/([A-Za-z0-9._$]+)/,
    /mFocusedApp=.*?\s(?:u\d+\s+)?([A-Za-z0-9._]+)\/([A-Za-z0-9._$]+)/,
  ];
  for (const pattern of patterns) {
    const match = output.match(pattern);
    if (match?.[1] && match[2]) return { package_name: match[1], activity: match[2] };
  }
  return null;
}

export async function handleMobileCurrentApp(ctx: AppContext, chatContextId: string, args: { device?: string } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  if (device.platform !== "android") {
    return jsonError("MOBILE_CURRENT_APP_UNSUPPORTED", "mobile.current_app currently supports Android devices and emulators.", { device });
  }
  try {
    const adb = await resolveAdbPath();
    if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
    const { stdout } = await execFileAsync(adb, [...androidSelector(device), "shell", "dumpsys", "window"], { maxBuffer: 8 * 1024 * 1024 });
    const current = parseAndroidCurrentApp(String(stdout));
    return jsonResult({ ok: true, project_id: project.projectId, action: "mobile.current_app", device, current });
  } catch (err) {
    return mobileError("MOBILE_CURRENT_APP_FAILED", err, { device });
  }
}

export async function handleMobileLogs(
  ctx: AppContext,
  chatContextId: string,
  args: { device?: string; package?: string; query?: string; lines?: number } = {}
) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  if (device.platform !== "android") {
    return jsonError("MOBILE_LOGS_UNSUPPORTED", "mobile.logs currently supports Android devices and emulators.", { device });
  }
  const maxLines = Math.min(1000, Math.max(1, Math.round(args.lines ?? 200)));
  try {
    const adb = await resolveAdbPath();
    if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
    const logArgs = [...androidSelector(device), "logcat", "-d", "-v", "brief", "-t", String(Math.min(5000, Math.max(maxLines * 5, 500)))];
    let pid: string | undefined;
    if (args.package?.trim()) {
      const packageName = args.package.trim();
      const pidResult = await execFileAsync(adb, [...androidSelector(device), "shell", "pidof", packageName], { maxBuffer: 1024 * 1024 }).catch(() => ({ stdout: "" }));
      pid = String(pidResult.stdout).trim().split(/\s+/)[0] || undefined;
      if (pid) logArgs.push("--pid", pid);
    }
    const { stdout } = await execFileAsync(adb, logArgs, { maxBuffer: 8 * 1024 * 1024 });
    const query = args.query?.toLowerCase();
    const all = String(stdout).split(/\r?\n/).filter(Boolean);
    const filtered = query ? all.filter((line) => line.toLowerCase().includes(query)) : all;
    const selected = filtered.slice(-maxLines);
    return jsonResult({
      ok: true,
      project_id: project.projectId,
      action: "mobile.logs",
      device,
      package: args.package?.trim() || null,
      pid: pid ?? null,
      query: args.query ?? null,
      lines: selected,
      matched_lines: filtered.length,
      truncated: filtered.length > selected.length,
    });
  } catch (err) {
    return mobileError("MOBILE_LOGS_FAILED", err, { device, package: args.package, query: args.query });
  }
}

async function stopAppOnDevice(device: MobileDevice, app: string): Promise<void> {
  if (device.platform === "android") {
    const adb = await resolveAdbPath();
    if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
    await execFileAsync(adb, [...androidSelector(device), "shell", "am", "force-stop", app], { maxBuffer: 2 * 1024 * 1024 });
    return;
  }
  if (device.type === "simulator") {
    await execFileAsync("xcrun", ["simctl", "terminate", device.id, app], { maxBuffer: 2 * 1024 * 1024 }).catch(() => undefined);
    return;
  }
  throw new Error("Stopping apps on physical iOS devices is not supported by the current backend.");
}

export async function handleMobileStopApp(ctx: AppContext, chatContextId: string, args: { device?: string; app?: string } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (!args.app?.trim()) return jsonError("MISSING_APP", "mobile.stop_app requires a bundle ID or Android package name.");
  const app = args.app.trim();
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    await stopAppOnDevice(device, app);
    return jsonResult({ ok: true, project_id: project.projectId, action: "mobile.stop_app", device, app });
  } catch (err) {
    return mobileError("MOBILE_STOP_APP_FAILED", err, { device, app });
  }
}

export async function handleMobileRestartApp(ctx: AppContext, chatContextId: string, args: { device?: string; app?: string; observe?: MobileObserve; wait_for?: MobileWaitFor } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (!args.app?.trim()) return jsonError("MISSING_APP", "mobile.restart_app requires a bundle ID or Android package name.");
  const app = args.app.trim();
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  if (isPhysicalIos(device)) return jsonError("MOBILE_RESTART_APP_UNSUPPORTED", "mobile.restart_app does not currently support physical iOS devices.", { device, app });
  try {
    await stopAppOnDevice(device, app);
    if (device.platform === "android") {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await execFileAsync(adb, [...androidSelector(device), "shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"], { maxBuffer: 2 * 1024 * 1024 });
    } else {
      await execFileAsync("xcrun", ["simctl", "launch", device.id, app], { maxBuffer: 2 * 1024 * 1024 });
    }
    if (!args.wait_for && args.observe && args.observe !== "none") await new Promise((resolve) => setTimeout(resolve, 800));
    return await observeOrJson(ctx, chatContextId, project, device, "mobile.restart_app", args.observe, { app }, args.wait_for);
  } catch (err) {
    return mobileError("MOBILE_RESTART_APP_FAILED", err, { device, app });
  }
}

export async function handleMobileWait(ctx: AppContext, chatContextId: string, args: { device?: string; target?: string; timeout_ms?: number } = {}) {
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  if (!args.target?.trim()) return jsonError("MISSING_TARGET", "mobile.wait requires text, a snapshot ref, or selector target.");
  const target = args.target.trim();
  const timeoutMs = Math.min(60_000, Math.max(1, Math.round(args.timeout_ms ?? 10_000)));
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device or simulator was found.", { device: args.device });
  try {
    if (isPhysicalIos(device)) {
      await roamrunctlWait(device.id, target, timeoutMs);
    } else if (device.platform === "ios") {
      await agentIosWait(device.id, target, timeoutMs);
    } else {
      const adb = await resolveAdbPath();
      if (!adb) throw new Error("ADB is not available. Install Android platform-tools or set ANDROID_HOME/ANDROID_SDK_ROOT.");
      await agentAndroidWait(androidSerial(device), adb, target, timeoutMs);
    }
    return jsonResult({ ok: true, project_id: project.projectId, action: "mobile.wait", device, target, timeout_ms: timeoutMs });
  } catch (err) {
    return mobileError("MOBILE_WAIT_FAILED", err, { device, target, timeout_ms: timeoutMs });
  }
}

export type MobileBatchStep = {
  op: "tap" | "tap_element" | "type" | "swipe" | "press" | "launch_app" | "open_url" | "wait";
  args: Record<string, unknown>;
};

type MobileStepResult = {
  structuredContent: unknown;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
};

function batchStepData(result: MobileStepResult): Record<string, unknown> {
  const data = result.structuredContent;
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const { project_id: _projectId, device: _device, action: _action, ...details } = data as Record<string, unknown>;
  return details;
}

export async function handleMobileBatch(ctx: AppContext, chatContextId: string, args: { device?: string; steps?: MobileBatchStep[] } = {}) {
  // Validate all steps, not just the first one, before touching the device.
  const invalid = validateToolInput("mobile.batch", args);
  if (invalid) return jsonError("INVALID_BATCH", invalid);
  const steps = args.steps!;
  if (steps.slice(0, -1).some(step => step.args.observe && step.args.observe !== "none")) {
    return jsonError("INVALID_BATCH", "Only the final step may request a screenshot or snapshot. Stop and inspect before deciding later actions.");
  }
  const project = getProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const device = await resolveDevice(args.device);
  if (!device) return jsonError("MOBILE_DEVICE_NOT_FOUND", "No mobile device was found.", { device: args.device });

  if (isPhysicalIos(device)) {
    const requiresLook = steps.filter((step) => ["tap", "swipe", "type"].includes(step.op));
    const unsupported = steps.find((step) => ["tap_element", "open_url"].includes(step.op) || (step.op === "press" && step.args.key === "back"));
    if (unsupported || requiresLook.length > 1) return jsonError("INVALID_BATCH", "On roamrunctl, batch supports at most one tap/swipe/type per screenshot, and no tap_element, open_url or Back. Use mobile.screenshot between gestures.");
  }
  const results: Array<Record<string, unknown>> = [];
  const startedAt = Date.now();
  for (const [index, step] of steps.entries()) {
    if (index > 0 && Date.now() - startedAt >= 90_000) {
      return jsonResult({ ok: false, action: "mobile.batch", completed_steps: results.length, stopped_at: index, stop_reason: "time_budget", complete: false, results, replay_action: false });
    }
    let response: MobileStepResult;
    const stepArgs = { ...step.args, device: device.id };
    try {
      requestSignal()?.throwIfAborted();
      if (step.op === "tap_element") {
        const stale = checkMobileElementRef(chatContextId, device, String(step.args.target), typeof step.args.snapshot_id === "string" ? step.args.snapshot_id : undefined);
        if (stale) {
          response = stale;
        } else {
          mobileSnapshots.delete(device.id);
          response = await handleMobileTapElement(ctx, chatContextId, stepArgs);
        }
      } else {
        // All operations below can change the displayed page or invalidate snapshot refs.
        mobileSnapshots.delete(device.id);
        switch (step.op) {
          case "tap": response = await handleMobileTap(ctx, chatContextId, stepArgs); break;
          case "type": response = await handleMobileType(ctx, chatContextId, stepArgs); break;
          case "swipe": response = await handleMobileSwipe(ctx, chatContextId, stepArgs); break;
          case "press": response = await handleMobilePress(ctx, chatContextId, stepArgs); break;
          case "launch_app": response = await handleMobileLaunchApp(ctx, chatContextId, stepArgs); break;
          case "open_url": response = await handleMobileOpenUrl(ctx, chatContextId, stepArgs); break;
          case "wait": response = await handleMobileWait(ctx, chatContextId, stepArgs); break;
        }
      }
    } catch (err) {
      response = mobileError("MOBILE_BATCH_STEP_FAILED", err, { step_index: index, op: step.op });
    }
    const data = batchStepData(response);
    if (step.op === "wait" && !response.isError) Object.assign(data, { verified: true, verification_scope: "ui_target_present" });
    const images = response.content.filter((item) => item.type === "image" && item.data && item.mimeType);
    if (response.isError) {
      return {
        ...jsonResult({ ok: false, action: "mobile.batch", complete: false, completed_steps: results.length, stopped_at: index, stop_reason: "step_failed", failed_step: { op: step.op, ...data }, results, replay_action: false }, images as Array<{ type: "image"; data: string; mimeType: string }>),
        isError: true,
      };
    }
    results.push({ op: step.op, ...data });
    if (index === steps.length - 1) {
      return jsonResult({ ok: true, action: "mobile.batch", complete: true, completed_steps: results.length, results }, images as Array<{ type: "image"; data: string; mimeType: string }>);
    }
  }
  // The schema requires at least one step.
  return jsonError("INVALID_BATCH", "Batch requires at least one step.");
}
