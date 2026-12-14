import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AndroidDeviceManager, androidPortCache, parseAdbDevices, parseAdbMdns } from "../../src/mcp/tools/mobile-android.js";

const SERIAL = "QA_SERIAL_123";
const ID = "android:" + SERIAL;
const LAN = "192.168.1.10:37001";
const TAIL = "100.70.1.10:37001";
const registry = async () => [{ serial: SERIAL, alias: "pixel-test", tailnet_host: "100.70.1.10", port: 37001 }];
type FakeRoute = { endpoint: string; serial: string; id: number; state?: string };

function fixture(initial: FakeRoute[] = [], mdns = "") {
  const routes = [...initial];
  const advertised = { value: mdns };
  const connectable = new Map<string, string>();
  let id = 100;
  const adb = vi.fn(async (args: string[]) => {
    if (args[0] === "devices") return "List of devices attached\n" + routes.map(r =>
      `${r.endpoint} ${r.state ?? "device"} model:Pixel_Test transport_id:${r.id}`).join("\n") + "\n";
    if (args[0] === "mdns") return advertised.value;
    if (args[0] === "-t" && args.slice(2).join(" ") === "shell getprop ro.serialno") {
      const r = routes.find(r => r.id === Number(args[1]));
      if (!r || (r.state && r.state !== "device")) throw new Error("offline");
      return r.serial + "\n";
    }
    if (args[0] === "connect") {
      const serial = connectable.get(args[1]);
      if (serial) routes.push({ endpoint: args[1], serial, id: id++ });
      // ADB can return exit 0 on failure.
      return serial ? "connected" : "failed to connect";
    }
    if (args[0] === "disconnect") {
      const i = routes.findIndex(r => r.endpoint === args[1]);
      if (i >= 0) routes.splice(i, 1);
      return "disconnected";
    }
    throw new Error("unexpected adb " + args.join(" "));
  });
  const fallback = vi.fn(async (_serial: string) => [] as { serial: string; endpoint: string; port: number }[]);
  const manager = new AndroidDeviceManager(adb, registry, fallback);
  return { routes, advertised, connectable, adb, manager, fallback };
}

describe("Android device identity and recovery", () => {
  it("parses only ADB TLS-connect advertisements, not pairing ports", () => {
    expect(parseAdbMdns(`List of discovered mdns services\nadb-${SERIAL}-abc\t_adb-tls-connect._tcp\t${LAN}\nadb-${SERIAL}-pair\t_adb-tls-pairing._tcp\t192.168.1.10:44444`))
      .toEqual([{ serial: SERIAL, endpoint: LAN, port: 37001 }]);
    expect(parseAdbDevices("List of devices attached\nemulator-5554 device model:sdk transport_id:4\n")[0]).toMatchObject({ emulator: true, transport_id: 4 });
  });

  it("deduplicates LAN, tailnet and USB by verified serial and prefers USB", async () => {
    const f = fixture([{ endpoint: LAN, serial: SERIAL, id: 1 }, { endpoint: TAIL, serial: SERIAL, id: 2 },
      { endpoint: SERIAL, serial: SERIAL, id: 3 }, { endpoint: "emulator-5554", serial: "", id: 4 }]);
    const devices = await f.manager.list();
    expect(devices).toHaveLength(2);
    expect(devices.find(d => d.id === ID)).toMatchObject({ alias: "pixel-test", state: "device", adb_serial: SERIAL, connection: "usb", transport_id: 3 });
    expect(devices.find(d => d.id === ID)?.transports).toHaveLength(3);
    expect(await f.manager.registeredId("pixel-test")).toBe(ID);
    expect((await f.manager.resolve(TAIL))?.id).toBe(ID);
    expect(f.adb.mock.calls.some(([a]) => a[0] === "connect")).toBe(false);
    f.routes.splice(2, 1);
    expect(await f.manager.ensure(ID)).toMatchObject({ adb_serial: LAN, connection: "lan" });
  });

  it("keeps same-model devices separate and refuses a reused endpoint", async () => {
    const f = fixture([{ endpoint: LAN, serial: SERIAL, id: 1 }, { endpoint: TAIL, serial: "OTHER_456", id: 2 }]);
    expect((await f.manager.list()).map(d => d.id).sort()).toEqual([ID, "android:OTHER_456"].sort());
    f.routes[0] = { endpoint: LAN, serial: "OTHER_456", id: 3 };
    await expect(f.manager.resolve(LAN)).rejects.toMatchObject({ code: "MOBILE_DEVICE_IDENTITY_CHANGED" });
  });

  it("keeps registered offline devices visible and reconnects to the new mDNS port", async () => {
    const f = fixture([{ endpoint: LAN, serial: SERIAL, id: 1 }]);
    await f.manager.list();
    f.routes.length = 0;
    const changed = "192.168.1.11:39999";
    f.advertised.value = `adb-${SERIAL}-new\t_adb-tls-connect._tcp\t${changed}`;
    f.connectable.set(changed, SERIAL);
    expect((await f.manager.list()).find(d => d.id === ID)).toMatchObject({ state: "discovered" });
    expect(f.adb.mock.calls.some(([a]) => a[0] === "connect")).toBe(false);
    expect(await f.manager.ensure(ID)).toMatchObject({ id: ID, adb_serial: changed, connection: "lan" });
    expect(f.adb.mock.calls.filter(([a]) => a[0] === "connect").map(([a]) => a[1])).toEqual([changed]);
  });

  it("falls back to the configured tailnet host with the current discovered port", async () => {
    const changed = "192.168.1.11:39999";
    const f = fixture([], `adb-${SERIAL}-abc\t_adb-tls-connect._tcp\t${changed}`);
    f.connectable.set("100.70.1.10:39999", SERIAL);
    expect(await f.manager.ensure(ID)).toMatchObject({ id: ID, adb_serial: "100.70.1.10:39999", connection: "tailnet" });
    expect(f.adb.mock.calls.filter(([a]) => a[0] === "connect").map(([a]) => a[1])).toEqual([changed, "100.70.1.10:39999"]);
  });

  it("uses bounded independent discovery only when the ADB route is unavailable", async () => {
    const f = fixture();
    f.fallback.mockResolvedValue([{ serial: SERIAL, endpoint: LAN, port: 37001 }]);
    f.connectable.set(LAN, SERIAL);
    expect(await f.manager.ensure(ID)).toMatchObject({ adb_serial: LAN });
    expect(f.fallback).toHaveBeenCalledWith(SERIAL);
  });

  it("does not probe alternate routes while a verified tailnet connection is healthy", async () => {
    const f = fixture([{ endpoint: TAIL, serial: SERIAL, id: 1 }], `adb-${SERIAL}-new\t_adb-tls-connect._tcp\t192.168.1.11:39999`);
    expect(await f.manager.ensure(ID)).toMatchObject({ adb_serial: TAIL, connection: "tailnet" });
    expect(f.fallback).not.toHaveBeenCalled();
    expect(f.adb.mock.calls.some(([a]) => a[0] === "connect" || a[0] === "disconnect")).toBe(false);
  });

  it("recovers via independent discovery even if the ADB advertisement is stale", async () => {
    const fresh = "192.168.1.11:39999";
    const f = fixture([], `adb-${SERIAL}-old\t_adb-tls-connect._tcp\t${LAN}`);
    f.fallback.mockResolvedValue([{ serial: SERIAL, endpoint: fresh, port: 39999 }]);
    f.connectable.set("100.70.1.10:39999", SERIAL);
    expect(await f.manager.ensure(ID)).toMatchObject({ adb_serial: "100.70.1.10:39999" });
    expect(f.fallback).toHaveBeenCalledWith(SERIAL);
    expect(f.adb.mock.calls.filter(([a]) => a[0] === "connect").map(([a]) => a[1]))
      .toEqual([LAN, TAIL, fresh, "100.70.1.10:39999"]);
  });

  it("persists the last verified port across manager restarts, not an advertised or foreign port", async () => {
    const root = await mkdtemp(join(tmpdir(), "local-dev-android-port-"));
    const previous = process.env.LOCAL_DEV_MCP_ANDROID_DEVICES_FILE;
    process.env.LOCAL_DEV_MCP_ANDROID_DEVICES_FILE = join(root, "android-devices.json");
    try {
      const rotated = "100.70.1.10:39999";
      const f = fixture([{ endpoint: rotated, serial: SERIAL, id: 1 }]);
      const first = new AndroidDeviceManager(f.adb, registry, f.fallback, androidPortCache);
      await first.ensure(ID);
      const [registration] = await registry();
      expect(await androidPortCache.read(registration)).toBe(39999);
      const dir = process.env.LOCAL_DEV_MCP_ANDROID_DEVICES_FILE + ".routes";
      const files = await readdir(dir);
      expect(files).toHaveLength(1);
      const file = join(dir, files[0]);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ serial: SERIAL, host: registration.tailnet_host, port: 39999 });
      const next = fixture();
      next.connectable.set(rotated, SERIAL);
      const restarted = new AndroidDeviceManager(next.adb, registry, next.fallback, androidPortCache);
      expect(await restarted.ensure(ID)).toMatchObject({ adb_serial: rotated, connection: "tailnet" });
      expect(next.adb.mock.calls.filter(([a]) => a[0] === "connect").map(([a]) => a[1])).toEqual([rotated]);
      const foreign = fixture([], `adb-${SERIAL}-foreign\t_adb-tls-connect._tcp\t192.168.1.99:40000`);
      foreign.connectable.set("192.168.1.99:40000", "OTHER_456");
      await expect(new AndroidDeviceManager(foreign.adb, registry, foreign.fallback, androidPortCache).ensure(ID))
        .rejects.toMatchObject({ code: "MOBILE_ANDROID_OFFLINE" });
      expect(await androidPortCache.read(registration)).toBe(39999);
      expect(await androidPortCache.read({ ...registration, tailnet_host: "changed.example.ts.net" })).toBeUndefined();
      await writeFile(file, "invalid json");
      expect(await androidPortCache.read(registration)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.LOCAL_DEV_MCP_ANDROID_DEVICES_FILE;
      else process.env.LOCAL_DEV_MCP_ANDROID_DEVICES_FILE = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reconnects a targeted offline transport without restarting the shared daemon", async () => {
    const f = fixture([{ endpoint: LAN, serial: SERIAL, id: 1, state: "offline" }], `adb-${SERIAL}-abc\t_adb-tls-connect._tcp\t${LAN}`);
    f.connectable.set(LAN, SERIAL);
    expect(await f.manager.ensure(ID)).toMatchObject({ adb_serial: LAN });
    expect(f.adb.mock.calls.filter(([a]) => ["disconnect", "connect"].includes(a[0])).map(([a]) => a)).toEqual([["disconnect", LAN], ["connect", LAN]]);
  });

  it("never uses a mismatched serial even when adb connect reports success", async () => {
    const f = fixture([], `adb-${SERIAL}-abc\t_adb-tls-connect._tcp\t${LAN}`);
    f.connectable.set(LAN, "OTHER_456");
    await expect(f.manager.ensure(ID)).rejects.toMatchObject({ code: "MOBILE_ANDROID_OFFLINE" });
    expect((await f.manager.list()).find(d => d.id === "android:OTHER_456")?.adb_serial).toBe(LAN);
  });

  it("does not retry an unauthorized target, pair, or kill the shared daemon", async () => {
    const f = fixture([{ endpoint: LAN, serial: SERIAL, id: 1, state: "unauthorized" }], `adb-${SERIAL}-abc\t_adb-tls-connect._tcp\t${LAN}`);
    await expect(f.manager.ensure(ID)).rejects.toMatchObject({ code: "MOBILE_ANDROID_UNAUTHORIZED" });
    expect(f.adb.mock.calls.some(([a]) => ["pair", "kill-server", "reconnect", "disconnect"].includes(a[0]) || (a[0] === "connect" && a[1] === LAN))).toBe(false);
  });
});
