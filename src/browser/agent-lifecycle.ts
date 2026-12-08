import { AgentBrowserSessions } from "./agent-sessions.js";
import { agentBrowserHome } from "./agent-state.js";

export function browserIdleTimeoutMs(env = process.env) {
  const minutes = Number(env.LOCAL_DEV_MCP_BROWSER_IDLE_TIMEOUT_MINUTES ?? "30");
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 1440) throw new Error("Browser idle timeout must be greater than 0 and at most 1440 minutes.");
  return minutes * 60_000;
}

export function createBrowserLifecycleService(runtime = new AgentBrowserSessions(agentBrowserHome()), idleMs = browserIdleTimeoutMs()) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: ReturnType<AgentBrowserSessions["sweep"]> | undefined;
  const sweep = () => {
    if (pending) return pending;
    pending = runtime.sweep(Date.now() - idleMs).finally(() => { pending = undefined; });
    return pending;
  };
  const stopTimer = () => { if (timer) clearInterval(timer); timer = undefined; };
  return {
    async start() {
      const first = await sweep();
      if (first.failed) console.error("[BrowserLifecycle] startup sweep", first);
      timer = setInterval(() => { void sweep().catch(() => console.error("[BrowserLifecycle] idle sweep failed")); }, Math.min(idleMs, 60_000));
      timer.unref?.();
    },
    stopTimer,
    async beginDrain() { stopTimer(); await pending?.catch(() => undefined); },
    // Native daemons and profile leases survive a server restart. Do not
    // interrupt another process's browser work during MCP restart.
    async drain() { stopTimer(); await pending?.catch(() => undefined); return { preserved: "managed sessions" }; },
  };
}
