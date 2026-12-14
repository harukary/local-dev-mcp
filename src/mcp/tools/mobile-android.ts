import { execFile } from "node:child_process";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { requestSignal } from "../request-context.js";

const exec = promisify(execFile);
type Registration = { serial: string; alias: string; tailnet_host?: string; port?: number };
type Transport = { endpoint: string; state: string; name: string; transport_id?: number; emulator: boolean };
type MdnsService = { serial: string; endpoint: string; port: number };
type Adb = (args: string[], timeout?: number) => Promise<string>;
type PortCache = {
  read(registration: Registration): Promise<number | undefined>;
  write(registration: Registration, port: number): Promise<void>;
};
type Route = "usb" | "lan" | "tailnet" | "emulator";

export type AndroidDevice = {
  id: string;
  name: string;
  alias?: string;
  serial?: string;
  platform: "android";
  type: "device" | "emulator";
  backend: "android_adb";
  state: string;
  adb_serial?: string;
  transport_id?: number;
  connection?: Route;
  transports: Array<{ endpoint: string; state: string; connection: Route }>;
  recovery?: { status: "busy" | "failed"; code?: string };
};

const validSerial = (s: string) => /^[A-Za-z0-9._-]{1,128}$/.test(s);
const endpointPort = (s: string) => {
  const m = /^(?:\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9._-]+):(\d{1,5})$/.exec(s);
  const p = m ? Number(m[1]) : 0;
  return p > 0 && p <= 65535 && !s.startsWith("-") ? p : undefined;
};
const endpointHost = (s: string) => s.slice(0, s.lastIndexOf(":"));
const validHost = (s: string) => /^(?:\[[0-9a-fA-F:%._-]+\]|[A-Za-z0-9._-]+)$/.test(s) && !s.startsWith("-");
const stableId = (serial: string) => "android:" + serial;

export async function resolveAdbPath(): Promise<string | null> {
  for (const root of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library", "Android", "sdk")]) {
    if (!root) continue;
    const path = join(root, "platform-tools", "adb");
    try { await access(path); return path; } catch { /* next SDK */ }
  }
  try {
    const { stdout } = await exec("bash", ["-lc", "command -v adb"], { timeout: 3000, signal: requestSignal() });
    return stdout.trim() || null;
  } catch { return null; }
}

export function androidRegistryPath() {
  return process.env.LOCAL_DEV_MCP_ANDROID_DEVICES_FILE || join(homedir(), ".local-dev-mcp", "android-devices.json");
}

// The registry remains operator-owned. Persist only the port of a verified
// physical device for its explicitly registered tailnet host. A cache is a
// connection hint, never an authorization or identity assertion.
function portCachePath(registration: Registration) {
  const dir = androidRegistryPath() + ".routes";
  return { dir, path: join(dir, createHash("sha256").update(registration.serial).digest("hex") + ".json") };
}

export const androidPortCache: PortCache = {
  async read(registration) {
    try {
      const value = JSON.parse(await readFile(portCachePath(registration).path, "utf8"));
      if (value.serial === registration.serial && value.host === registration.tailnet_host &&
          Number.isInteger(value.port) && value.port > 0 && value.port <= 65535) return value.port;
    } catch { /* absent or corrupt cache is not a connection failure */ }
    return undefined;
  },
  async write(registration, port) {
    if (!registration.tailnet_host || await this.read(registration) === port) return;
    const { dir, path } = portCachePath(registration);
    const temporary = path + "." + randomUUID();
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify({ serial: registration.serial, host: registration.tailnet_host, port }) + "\n", { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(() => undefined); }
  },
};

export async function readAndroidRegistry(): Promise<Registration[]> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(androidRegistryPath(), "utf8")); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Cannot read Android device registry: " + androidRegistryPath(), { cause: err });
  }
  if (!Array.isArray(raw)) throw new Error("Android device registry must be an array.");
  const aliases = new Set<string>(), serials = new Set<string>();
  for (const r of raw) {
    if (!r || typeof r.serial !== "string" || !validSerial(r.serial) ||
      typeof r.alias !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(r.alias) ||
      (r.tailnet_host !== undefined && (typeof r.tailnet_host !== "string" || !validHost(r.tailnet_host))) ||
      (r.port !== undefined && (!r.tailnet_host || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535)) ||
      serials.has(r.serial) || aliases.has(r.alias)) {
      throw new Error("Invalid or duplicate Android device registration (serial, alias, optional tailnet_host/port).");
    }
    serials.add(r.serial); aliases.add(r.alias);
  }
  return raw as Registration[];
}

export function parseAdbDevices(output: string): Transport[] {
  return output.split(/\r?\n/).flatMap(line => {
    const [endpoint, state, ...rest] = line.trim().split(/\s+/);
    if (!endpoint || !state || !["device", "offline", "unauthorized", "recovery", "sideload", "bootloader", "no"].includes(state)) return [];
    if (!validSerial(endpoint) && !endpointPort(endpoint) && !/^adb-[A-Za-z0-9._-]+$/.test(endpoint)) return [];
    const transport = rest.find(p => /^transport_id:\d+$/.test(p));
    return [{ endpoint, state: state === "no" ? "unauthorized" : state, name: rest.find(p => p.startsWith("model:"))?.slice(6) || endpoint,
      transport_id: transport ? Number(transport.split(":")[1]) : undefined, emulator: endpoint.startsWith("emulator-") }];
  });
}

function serviceSerial(name: string): string | undefined {
  const serial = /^adb-(.+)-[A-Za-z0-9]+$/.exec(name)?.[1];
  return serial && validSerial(serial) ? serial : undefined;
}

export function parseAdbMdns(output: string): MdnsService[] {
  return output.split(/\r?\n/).flatMap(line => {
    const [name, type, endpoint] = line.trim().split(/\s+/);
    const serial = serviceSerial(name ?? "");
    const port = endpoint && endpointPort(endpoint);
    return serial && type === "_adb-tls-connect._tcp" && port ? [{ serial, endpoint, port }] : [];
  });
}

// macOS Bonjour is an independent, bounded fallback when adb's mDNS view is empty.
async function bonjour(serial: string): Promise<MdnsService[]> {
  if (process.platform !== "darwin") return [];
  const observe = async (args: string[]) => {
    try { return (await exec("dns-sd", args, { timeout: 1600, signal: requestSignal(), maxBuffer: 128 * 1024 })).stdout; }
    catch (err) { requestSignal()?.throwIfAborted(); return String((err as { stdout?: string }).stdout ?? ""); }
  };
  const browsing = await observe(["-B", "_adb-tls-connect._tcp", "local."]);
  const names = [...new Set(browsing.split(/\r?\n/).flatMap(line => {
    const name = /\s(adb-[A-Za-z0-9._-]+)\s*$/.exec(line)?.[1];
    return name && /\bAdd\b/.test(line) && serviceSerial(name) === serial ? [name] : [];
  }))].slice(0, 2);
  const services: MdnsService[] = [];
  for (const name of names) {
    const resolution = await observe(["-L", name, "_adb-tls-connect._tcp", "local."]);
    const match = /can be reached at ([A-Za-z0-9._-]+):(\d+)/.exec(resolution);
    if (!match) continue;
    const addresses = await observe(["-G", "v4", match[1]]);
    const ip = addresses.split(/\r?\n/).flatMap(line => {
      const m = /\bAdd\b.*\s(\d{1,3}(?:\.\d{1,3}){3})\s+\d+\s*$/.exec(line);
      return m ? [m[1]] : [];
    })[0];
    const endpoint = (ip ?? match[1].replace(/\.$/, "")) + ":" + match[2];
    const port = endpointPort(endpoint);
    if (port) services.push({ serial, endpoint, port });
  }
  return services;
}

function connection(t: Transport, registration?: Registration): Route {
  if (t.emulator) return "emulator";
  if (!endpointPort(t.endpoint) && !t.endpoint.startsWith("adb-")) return "usb";
  const host = endpointHost(t.endpoint);
  return host === registration?.tailnet_host || /\.ts\.net\.?$/i.test(host) ||
    /^100\.(?:6[4-9]|[78]\d|9\d|1[01]\d|12[0-7])\./.test(host) ? "tailnet" : "lan";
}

const priority = (route: Route) => ({ usb: 0, emulator: 0, lan: 1, tailnet: 2 })[route];
const selector = (t: Transport) => t.transport_id === undefined ? ["-s", t.endpoint] : ["-t", String(t.transport_id)];

type Group = { serial?: string; id: string; name: string; registration?: Registration; routes: Transport[]; ready: Transport[]; services: MdnsService[]; emulator: boolean };
type Inventory = { groups: Group[]; byEndpoint: Map<string, Group> };

export class AndroidConnectionError extends Error {
  constructor(readonly code: string, message: string, readonly device?: AndroidDevice) { super(message); }
}

// No background daemon, network scan, automatic pairing or global adb restart.
export class AndroidDeviceManager {
  private readonly known = new Map<string, { name: string; endpoints: Set<string>; port?: number }>();
  constructor(private readonly adb: Adb, private readonly registry = readAndroidRegistry, private readonly fallback = bonjour,
    private readonly portCache?: PortCache) {}

  private async remember(device: AndroidDevice, registration?: Registration): Promise<AndroidDevice> {
    const port = device.adb_serial && endpointPort(device.adb_serial);
    if (registration?.tailnet_host && port) await this.portCache?.write(registration, port).catch(() => undefined);
    return device;
  }

  private async identify(t: Transport): Promise<string | undefined> {
    if (t.emulator || t.state !== "device") return undefined;
    try {
      const serial = (await this.adb([...selector(t), "shell", "getprop", "ro.serialno"], 2500)).trim();
      return validSerial(serial) && serial !== "unknown" ? serial : undefined;
    } catch { requestSignal()?.throwIfAborted(); return undefined; }
  }

  private async inventory(extra: MdnsService[] = []): Promise<Inventory> {
    const [output, mdns, registrations] = await Promise.all([
      this.adb(["devices", "-l"], 5000),
      this.adb(["mdns", "services"], 2500).catch(() => ""),
      this.registry(),
    ]);
    requestSignal()?.throwIfAborted();
    const routes = parseAdbDevices(output), services = [...parseAdbMdns(mdns), ...extra];
    const groups = new Map<string, Group>(), byEndpoint = new Map<string, Group>();
    const add = (serial: string, name = serial) => {
      const id = stableId(serial);
      let g = groups.get(id);
      if (!g) {
        const registration = registrations.find(r => r.serial === serial);
        g = { id, serial, name: registration?.alias ?? name, registration, routes: [], ready: [], services: services.filter(s => s.serial === serial), emulator: false };
        groups.set(id, g);
      }
      return g;
    };
    for (const r of registrations) add(r.serial, r.alias);
    for (const [serial, k] of this.known) add(serial, k.name);
    for (const s of services) add(s.serial);
    const identities = await Promise.all(routes.map(t => this.identify(t)));
    for (const [i, t] of routes.entries()) {
      const serial = identities[i];
      if (serial) {
        const k = this.known.get(serial) ?? { name: t.name, endpoints: new Set<string>(), port: undefined };
        k.endpoints.add(t.endpoint);
        k.name = t.name;
        k.port = endpointPort(t.endpoint) ?? k.port;
        this.known.set(serial, k);
        const g = add(serial, t.name);
        if (!g.registration) g.name = t.name;
        g.routes.push(t); g.ready.push(t); byEndpoint.set(t.endpoint, g);
      }
    }
    for (const [i, t] of routes.entries()) {
      if (identities[i]) continue;
      // Only an unambiguous known/advertised association may describe an offline route.
      // A ready but unverified endpoint cannot be used for a physical action.
      const candidates = [...groups.values()].filter(g => g.serial && (
        t.endpoint === g.serial || this.known.get(g.serial)?.endpoints.has(t.endpoint) ||
        g.services.some(s => s.endpoint === t.endpoint) ||
        (g.registration?.tailnet_host !== undefined && endpointHost(t.endpoint) === g.registration.tailnet_host)
      ));
      const g = !t.emulator && candidates.length === 1 ? candidates[0] : {
        id: t.endpoint, name: t.name, routes: [], ready: [], services: [], emulator: t.emulator,
      } as Group;
      if (!groups.has(g.id)) groups.set(g.id, g);
      g.routes.push(t.state === "device" && !t.emulator ? { ...t, state: "unverified" } : t);
      if (t.emulator && t.state === "device") g.ready.push(t);
      byEndpoint.set(t.endpoint, g);
    }
    return { groups: [...groups.values()], byEndpoint };
  }

  private describe(g: Group): AndroidDevice {
    const best = [...g.ready].sort((a, b) => priority(connection(a, g.registration)) - priority(connection(b, g.registration)) || a.endpoint.localeCompare(b.endpoint))[0];
    const state = best ? "device" : g.routes.some(t => t.state === "unauthorized") ? "unauthorized" :
      g.routes.some(t => t.state === "unverified") ? "unverified" : g.services.length ? "discovered" : "offline";
    const transports = g.routes.map(t => ({ endpoint: t.endpoint, state: t.state, connection: connection(t, g.registration) }));
    for (const service of g.services) {
      if (!transports.some(t => t.endpoint === service.endpoint)) transports.push({ endpoint: service.endpoint, state: "discovered", connection: "lan" });
    }
    return { id: g.id, name: g.name, ...(g.registration ? { alias: g.registration.alias } : {}), ...(g.serial ? { serial: g.serial } : {}),
      platform: "android", type: g.emulator ? "emulator" : "device", backend: "android_adb", state,
      ...(best ? { adb_serial: best.endpoint, transport_id: best.transport_id, connection: connection(best, g.registration) } : {}),
      transports };
  }

  async list(): Promise<AndroidDevice[]> { return (await this.inventory()).groups.map(g => this.describe(g)); }

  // Stable selectors do not require scanning every backend before taking the device lock.
  async registeredId(input: string): Promise<string | undefined> {
    if (input.startsWith("android:") && validSerial(input.slice(8))) return input;
    const registrations = await this.registry();
    const match = registrations.find(r => r.alias === input || r.serial === input);
    return match ? stableId(match.serial) : undefined;
  }

  private async find(input: string, inv: Inventory): Promise<Group | undefined> {
    const exact = inv.groups.filter(g => g.id === input || g.registration?.alias === input || g.serial === input);
    if (exact.length > 1) throw new AndroidConnectionError("MOBILE_DEVICE_AMBIGUOUS", "Multiple Android devices match. Use android:<serial>.");
    if (exact.length === 1) return exact[0];
    const historical = inv.groups.filter(g => g.serial && this.known.get(g.serial)?.endpoints.has(input));
    const current = inv.byEndpoint.get(input);
    if (historical.length > 1 || (historical.length === 1 && current && current.id !== historical[0].id)) {
      throw new AndroidConnectionError("MOBILE_DEVICE_IDENTITY_CHANGED", "ADB endpoint was reused by another device. Select a stable android:<serial> ID.");
    }
    return historical[0] ?? current;
  }

  async resolve(input: string): Promise<AndroidDevice | undefined> {
    const inv = await this.inventory();
    const g = await this.find(input, inv);
    return g ? this.describe(g) : undefined;
  }

  async ensure(id: string): Promise<AndroidDevice> {
    let inv = await this.inventory(), g = await this.find(id, inv);
    if (!g && id.startsWith("android:") && validSerial(id.slice(8))) {
      const serial = id.slice(8);
      g = { id, serial, name: serial, routes: [], ready: [], services: [], emulator: false };
    }
    if (!g) throw new AndroidConnectionError("MOBILE_DEVICE_NOT_FOUND", "Android device not found. List devices and select its stable ID.");
    let device = this.describe(g);
    const registration = g.registration;
    // A healthy, verified route is already sufficient, including Tailscale.
    if (device.adb_serial) return this.remember(device, registration);
    if (!g.serial) throw new AndroidConnectionError("MOBILE_ANDROID_UNAVAILABLE", "ADB transport is not verified. Authorize debugging or reconnect the device.", device);
    const serial = g.serial;
    const attempted = new Set<string>();
    let services = g.services;
    const tail = (port?: number) => registration?.tailnet_host && port ? [registration.tailnet_host + ":" + port] : [];
    const advertised = (items: MdnsService[]) => items.filter(s => s.serial === serial).slice(0, 2)
      .flatMap(s => [s.endpoint, ...tail(s.port)]);

    async function tryRoutes(manager: AndroidDeviceManager, candidates: string[]): Promise<boolean> {
      for (const endpoint of candidates) {
        requestSignal()?.throwIfAborted();
        if (!endpointPort(endpoint) || attempted.has(endpoint) || attempted.size >= 6) continue;
        attempted.add(endpoint);
        const existing = inv.byEndpoint.get(endpoint);
        const route = existing?.routes.find(t => t.endpoint === endpoint);
        // Do not disrupt another device, a live route or an authorization prompt.
        if ((existing && existing.id !== stableId(serial)) || route?.state === "unauthorized" || route?.state === "device" || route?.state === "unverified") continue;
        try {
          if (route?.state === "offline") await manager.adb(["disconnect", endpoint], 2500);
          await manager.adb(["connect", endpoint], 4000);
        } catch { requestSignal()?.throwIfAborted(); }
        // adb connect can exit zero on failure. Verify the physical serial again.
        inv = await manager.inventory(services);
        g = inv.groups.find(item => item.id === stableId(serial)) ?? g;
        device = manager.describe(g!);
        if (device.adb_serial) return true;
      }
      return false;
    }

    if (await tryRoutes(this, advertised(services))) return this.remember(device, registration);
    // A non-empty but stale ADB mDNS response must not suppress independent discovery.
    const fresh = (await this.fallback(serial)).filter(s => s.serial === serial);
    services = [...fresh, ...services];
    if (await tryRoutes(this, advertised(fresh))) return this.remember(device, registration);
    const cachedPort = registration?.tailnet_host ? await this.portCache?.read(registration).catch(() => undefined) : undefined;
    const known = this.known.get(serial);
    if (await tryRoutes(this, [
      ...tail(known?.port), ...tail(cachedPort), ...tail(registration?.port),
      ...[...(known?.endpoints ?? [])].reverse(),
    ])) return this.remember(device, registration);

    throw new AndroidConnectionError(device.state === "unauthorized" ? "MOBILE_ANDROID_UNAUTHORIZED" : "MOBILE_ANDROID_OFFLINE",
      device.state === "unauthorized" ? "Android debugging authorization is required on the selected device." :
        "Targeted Android reconnection failed. Verify wireless debugging, current connection port, Wi-Fi/Tailscale and existing pairing. Retry a screenshot using the stable device ID after restoring connectivity; ADB daemon was not restarted.", device);
  }
}

const adbRunner: Adb = async (args, timeout = 5000) => {
  const adb = await resolveAdbPath();
  if (!adb) throw new Error("ADB is not installed or configured.");
  return (await exec(adb, args, { timeout, signal: requestSignal(), maxBuffer: 2 * 1024 * 1024 })).stdout;
};
export const androidDevices = new AndroidDeviceManager(adbRunner, readAndroidRegistry, bonjour, androidPortCache);
