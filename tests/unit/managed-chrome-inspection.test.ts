import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, symlink, unlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { STABLE_CHROME } from "../../src/browser/agent-browser.js";
import { findProcess } from "../../src/browser/managed-profiles.js";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  return { ...original, execFile: Object.assign(() => { throw new Error("Use promisified execFile"); }, { [promisify.custom]: run }) };
});

describe.skipIf(process.platform === "win32")("managed Chrome ownership inspection", () => {
  let dir: string;
  let profile: Parameters<typeof findProcess>[0];
  const pid = 12345;
  const start = "Tue Dec  8 13:00:00 2026";
  const generation = "12345678-1234-4234-8234-123456789abc";
  let command: string;
  const ok = (stdout: string) => ({ stdout, stderr: "" });
  const response = (cmd: string, args: string[]) => {
    if (cmd === "/usr/bin/pgrep") return ok(pid + "\n67890\n");
    if (cmd !== "/bin/ps") throw new Error("Unexpected command");
    const target = Number(args[args.indexOf("-p") + 1]);
    if (args.includes("comm=")) return ok(STABLE_CHROME + "\n");
    return ok(process.getuid!() + " " + start + " " +
      (target === pid ? command : STABLE_CHROME + " --user-data-dir=/another-profile") + "\n");
  };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "local-dev-chrome-inspection-"));
    profile = { dir, file: join(dir, "profile.json"), state: { version: 1, id: "work", leases: [],
      launch: { generation, mode: "automation", requestedAt: Date.now(), process: { pid, start } } } };
    command = STABLE_CHROME + " --user-data-dir=" + dir + " --profile-directory=Default --no-first-run --no-default-browser-check --local-dev-browser-generation=" + generation + " --remote-debugging-address=127.0.0.1 --remote-debugging-port=0 about:blank";
    await symlink(hostname() + "-" + pid, join(dir, "SingletonLock"));
    run.mockReset().mockImplementation(async (cmd, args) => response(cmd, args));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("verifies the recorded owner with only two ps calls and no global scan", async () => {
    expect(await findProcess(profile)).toMatchObject({ singleton: pid, process: { pid, start } });
    expect(run.mock.calls.map(c => c[0])).toEqual(["/bin/ps", "/bin/ps"]);
    // Do not reuse a previous successful identity.
    run.mockClear();
    await findProcess(profile);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it("rejects a reused PID or mismatched command even with a matching singleton", async () => {
    profile.state.launch!.process!.start = "Mon Dec  7 13:00:00 2026";
    await expect(findProcess(profile)).rejects.toMatchObject({ code: "BROWSER_PROFILE_CONFLICT" });
    profile.state.launch!.process!.start = start;
    command += " --unexpected-flag";
    await expect(findProcess(profile)).rejects.toMatchObject({ code: "BROWSER_PROFILE_CONFLICT" });
  });
  it("uses full discovery when the recorded singleton is absent", async () => {
    await unlink(join(dir, "SingletonLock"));
    expect(await findProcess(profile)).toMatchObject({ process: { pid, start } });
    expect(run.mock.calls[0][0]).toBe("/usr/bin/pgrep");
  });
  it("retries one transient timeout using a longer budget", async () => {
    run.mockRejectedValueOnce({ killed: true, signal: "SIGTERM" });
    expect(await findProcess(profile)).toMatchObject({ process: { pid } });
    expect(run.mock.calls.map(c => [c[0], c[2].timeout])).toEqual([
      ["/bin/ps", 4000], ["/bin/ps", 10000], ["/bin/ps", 4000]
    ]);
  });
  it("reports the failing inspection without exposing raw command output or retrying hard failures", async () => {
    run.mockRejectedValueOnce({ code: "EACCES", stderr: "private raw process output" });
    await expect(findProcess(profile)).rejects.toMatchObject({
      code: "BROWSER_PROFILE_INSPECTION_FAILED", message: "Chrome ownership inspection failed (ps: command failed)."
    });
    expect(run).toHaveBeenCalledTimes(1);
    run.mockClear();
    run.mockRejectedValueOnce({ killed: true, signal: "SIGTERM" }).mockRejectedValueOnce({ killed: true, signal: "SIGTERM" });
    await expect(findProcess(profile)).rejects.toMatchObject({
      code: "BROWSER_PROFILE_INSPECTION_FAILED", message: "Chrome ownership inspection failed (ps: timed out)."
    });
    expect(run).toHaveBeenCalledTimes(2);
  });
});
