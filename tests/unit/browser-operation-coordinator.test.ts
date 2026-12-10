import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserLockBusyError, BrowserOperationCoordinator, browserOperationLockPort } from "../../src/browser/browser-operation-coordinator.js";

const roots: string[] = [];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function root() {
  const path = await mkdtemp(join(tmpdir(), "browser-operations-"));
  roots.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe("browser operation lock", () => {
  it("separates nested session and profile lock port ranges", () => {
    const identity = "a".repeat(64);
    expect(browserOperationLockPort(identity)).toBeLessThan(30_000);
    expect(browserOperationLockPort(identity, true)).toBeGreaterThanOrEqual(30_000);
  });
  it("serializes the same key across coordinator instances and survives a reset probe", async () => {
    const path = await root();
    const first = new BrowserOperationCoordinator(path);
    const second = new BrowserOperationCoordinator(path);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const held = first.run("profile", () => new Promise<void>(resolve => { release = resolve; entered(); }));
    await ready;
    let queued: Promise<void> | undefined;
    try {
      const port = browserOperationLockPort(createHash("sha256").update(path + "\0profile").digest("hex"));
      await new Promise<void>((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.once("error", reject);
        socket.once("connect", () => socket.resetAndDestroy());
        socket.once("close", () => resolve());
      });
      await expect(second.run("profile", async () => { throw Error("must not enter"); }, false)).rejects.toBeInstanceOf(BrowserLockBusyError);
      let secondEntered = false;
      queued = second.run("profile", async () => { secondEntered = true; });
      await pause(150);
      expect(secondEntered).toBe(false);
    } finally {
      release();
      await Promise.all([held, queued]);
    }
    await expect(first.run("profile", async () => "usable")).resolves.toBe("usable");
  });

  it("waits for a colliding local listener instead of acquiring a different lock", async () => {
    const path = await root();
    const port = browserOperationLockPort(createHash("sha256").update(path + "\0profile").digest("hex"));
    const unrelated = createServer(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      unrelated.once("error", reject);
      unrelated.listen(port, "127.0.0.1", resolve);
    });
    const coordinator = new BrowserOperationCoordinator(path);
    let entered = false;
    const waiting = coordinator.run("profile", async () => { entered = true; });
    try {
      await pause(150);
      expect(entered).toBe(false);
    } finally { await new Promise<void>(resolve => unrelated.close(() => resolve())); }
    await waiting;
    expect(entered).toBe(true);
  });
});
