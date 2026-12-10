import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";

const LOCK_PROTOCOL = "LOCAL_DEV_MCP_BROWSER_LOCK_V1 ";

/** An OS-owned loopback listener serializes a key across MCP and CLI processes.
 * Always use the same port: a slow or unrelated listener must never cause a
 * second lock for the same key. The OS releases the lock on process exit. */
export class BrowserLockBusyError extends Error {}

export class BrowserOperationCoordinator {
  constructor(private readonly root: string) {}

  async run<T>(key: string, operation: () => Promise<T>, wait = true): Promise<T> {
    const identity = createHash("sha256").update(`${this.root}\0${key}`).digest("hex");
    const port = browserOperationLockPort(identity, key.startsWith("session:"));
    const deadline = Date.now() + 60_000;
    for (;;) {
      const lock = await tryAcquirePort(port, identity);
      if (lock) {
        try { return await operation(); }
        finally { await new Promise<void>(resolve => lock.close(() => resolve())); }
      }
      if (!wait || Date.now() >= deadline) throw new BrowserLockBusyError("Browser operation lock is busy (port " + port + ").");
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

export function browserOperationLockPort(identity: string, session = false): number {
  // Session operations can acquire a profile lock. Separate the ranges so
  // a hash collision cannot deadlock that nested acquisition.
  const digest = createHash("sha256").update(identity).digest();
  return (session ? 30_000 : 20_000) + digest.readUInt32BE(0) % 10_000;
}

async function tryAcquirePort(port: number, identity: string): Promise<Server | undefined> {
  const lock = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(500, () => socket.destroy());
    socket.once("data", () => socket.end(`${LOCK_PROTOCOL}${identity}\n`));
  });
  return new Promise((resolve, reject) => {
    lock.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(undefined);
      else reject(error);
    });
    lock.once("listening", () => resolve(lock));
    lock.listen(port, "127.0.0.1");
  });
}
