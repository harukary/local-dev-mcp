import type { ProjectConfig } from "../types.js";
import { sweepArtifacts } from "./store.js";

export function startArtifactMaintenance(projects: () => ProjectConfig[]): () => void {
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const result = await sweepArtifacts(projects());
      if (result.removed || result.failures) console.error("[Artifact maintenance]", result);
    } catch { console.error("[Artifact maintenance] Sweep failed."); }
    finally { running = false; }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, 60 * 60 * 1000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
