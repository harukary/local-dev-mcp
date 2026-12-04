import { createHash } from "node:crypto";

export type ShellObservation = { dimensions: Record<string, string>; job_key?: string };
export type ShellUsage = {
  measured_calls: number;
  dimensions: Record<string, Record<string, number>>;
  job_polls?: Record<string, number>;
};

const jobStatuses = ["running", "succeeded", "failed", "canceled", "timeout", "interrupted", "unknown"];
const policyErrors = ["FORBIDDEN_COMMAND", "APPROVAL_REQUIRED", "APPROVAL_UNAVAILABLE"];

function waitBucket(value: unknown): string {
  if (value === undefined || value === 0) return "0";
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 30000) return "invalid";
  if (value < 1000) return "1-999";
  if (value < 5000) return "1000-4999";
  if (value < 15000) return "5000-14999";
  if (value < 30000) return "15000-29999";
  return "30000";
}

// Only fixed categories and hashes of server-issued random job IDs are retained.
export function observeShellUsage(tool: string, args: Record<string, unknown>, payload: unknown, responseLimited = false): ShellObservation | undefined {
  if (tool !== "shell.run" && tool !== "shell.status") return undefined;
  const result = payload as { job_id?: unknown; status?: unknown; async?: unknown; exit_code?: unknown; timed_out?: unknown; error?: { code?: string } } | null | undefined;
  const blocked = result?.status === "turn_paused" || policyErrors.includes(result?.error?.code ?? "");
  const dimensions: Record<string, string> = {};
  if (responseLimited) dimensions.response = "limited";
  if (tool === "shell.run") {
    dimensions.mode = args.async === true ? "async" : args.async === false || args.async === undefined ? "sync" : "invalid";
    dimensions.outcome = blocked ? "policy_blocked"
      : result?.async === true && typeof result.job_id === "string" ? "async_started"
      : result?.timed_out === true ? "command_timeout"
      : typeof result?.exit_code === "number" ? (result.exit_code === 0 ? "command_succeeded" : "command_nonzero")
      : result?.exit_code === null ? "command_no_exit"
      : "tool_error";
    return { dimensions };
  }
  dimensions.wait_ms = waitBucket(args.wait_ms);
  dimensions.output = args.output === undefined ? "all" : args.output === "all" || args.output === "none" || args.output === "tail" ? args.output : "invalid";
  dimensions.cursor = args.cursor === undefined ? "absent" : "present";
  const validJob = typeof result?.job_id === "string" && typeof result.status === "string" && jobStatuses.includes(result.status);
  dimensions.outcome = blocked ? "policy_blocked" : validJob ? String(result.status) : "tool_error";
  return {
    dimensions,
    ...(validJob && !blocked ? { job_key: createHash("sha256").update(String(result.job_id)).digest("hex") } : {}),
  };
}

export function bumpShellUsage(target: ShellUsage, observation: ShellObservation): void {
  target.measured_calls++;
  for (const [dimension, value] of Object.entries(observation.dimensions)) {
    const values = target.dimensions[dimension] ??= {};
    values[value] = (values[value] ?? 0) + 1;
  }
  if (observation.job_key) {
    const polls = target.job_polls ??= {};
    polls[observation.job_key] = (polls[observation.job_key] ?? 0) + 1;
  }
}

export function mergeShellUsage(target: ShellUsage, source: ShellUsage): void {
  target.measured_calls += source.measured_calls;
  for (const [dimension, counts] of Object.entries(source.dimensions)) {
    const values = target.dimensions[dimension] ??= {};
    for (const [value, count] of Object.entries(counts)) values[value] = (values[value] ?? 0) + count;
  }
  for (const [key, count] of Object.entries(source.job_polls ?? {})) {
    const polls = target.job_polls ??= {};
    polls[key] = (polls[key] ?? 0) + count;
  }
}

export function summarizeShellUsage(usage: ShellUsage) {
  const { job_polls, ...summary } = usage;
  const counts = Object.values(job_polls ?? {});
  if (!counts.length) return summary;
  const histogram: Record<string, number> = {};
  let total = 0, max = 0;
  for (const count of counts) {
    total += count;
    max = Math.max(max, count);
    const bucket = count === 1 ? "1" : count <= 3 ? "2-3" : count <= 7 ? "4-7" : count <= 15 ? "8-15" : "16+";
    histogram[bucket] = (histogram[bucket] ?? 0) + 1;
  }
  return { ...summary, job_polling: { distinct_jobs: counts.length, polls: total, avg_polls_per_job: Number((total / counts.length).toFixed(2)), max_polls_per_job: max, jobs_by_poll_count: histogram } };
}
