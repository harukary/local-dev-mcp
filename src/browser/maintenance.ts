import { AgentBrowserSessions } from "./agent-sessions.js";

/** One inexpensive host sweep per minute. Never start a second pass while a
 * previous pass is closing tabs; the per-session locks also cover other MCP
 * processes and host CLI commands. The timer does not keep stdio alive. */
export function startBrowserMaintenance(runtime = new AgentBrowserSessions()): () => void {
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const result = await runtime.maintainIdleTabs();
      if (result.closedTabs || result.unownedClosed || result.adopted || result.suspended)
        console.info("[Browser maintenance] Tabs closed:", result.closedTabs, "unowned closed:", result.unownedClosed,
          "adopted:", result.adopted, "sessions retired:", result.suspended);
      if (result.failures) console.error("[Browser maintenance] Failed profile/session checks:", result.failures);
    } catch {
      console.error("[Browser maintenance] Idle tab sweep failed.");
    } finally { running = false; }
  };
  const timer = setInterval(() => { void tick(); }, 60_000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
