import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolUsageMetrics } from "../../src/metrics/tool-usage.js";
import { observeShellUsage } from "../../src/metrics/shell-usage.js";

let root = "";

afterEach(() => {
  vi.useRealTimers();
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("ToolUsageMetrics", () => {
  it("tracks authenticated client profiles, catalog traffic and projection savings separately", () => {
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const path = join(root, "metrics.json");
    const metrics = new ToolUsageMetrics(path, { flush_every: 1 });
    metrics.record({ tool: "git.diff", duration_ms: 3, response_bytes: 50 }); // historical unclassified
    metrics.recordCatalog("cloudflare", 75000);
    metrics.recordCatalog("cloudflare", 75000);
    metrics.record({ tool: "git.diff", client_profile: "cloudflare", duration_ms: 10, response_bytes: 500, projection: { before_bytes: 1000, after_bytes: 500 } });
    metrics.record({ tool: "shell.run", client_profile: "cloudflare", duration_ms: 20, response_bytes: 100, failed: true, error_code: "SHELL_EXIT_NONZERO" });
    metrics.record({ tool: "git.diff", client_profile: "chatgpt", duration_ms: 20, response_bytes: 1000 });
    const snapshot = metrics.snapshot();
    const daily = Object.values(snapshot.daily!)[0];
    expect(snapshot.totals.calls).toBe(4);
    expect(daily.profiles?.cloudflare).toMatchObject({ catalog_calls: 2, catalog_bytes: 150000, totals: { calls: 2, failures: 1, response_bytes: 600, projection: { calls: 1, before_bytes: 1000, after_bytes: 500 } } });
    const reloaded = new ToolUsageMetrics(path);
    expect(reloaded.view({ recent_days: 1 })).toMatchObject({ profiles: { cloudflare: { calls: 2, catalog_calls: 2, catalog_bytes: 150000 }, chatgpt: { calls: 1 } } });
    expect(reloaded.view({ recent_days: 1, prefix: "git." })).toMatchObject({ profiles: { cloudflare: { calls: 1, failures: 0, projection: { calls: 1, before_bytes: 1000, after_bytes: 500 } } } });
    expect(reloaded.view({ recent_days: 1, project_id: "missing" })).not.toHaveProperty("profiles");
  });
  it("separates newly measured byte and histogram samples from historical counts", () => {
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const metrics = new ToolUsageMetrics(join(root, "metrics.json"), { flush_every: 1 });
    metrics.record({ tool: "workspace.read", duration_ms: 20 });
    metrics.record({ tool: "workspace.read", duration_ms: 51, failed: true, response_bytes: 120, request_bytes: 18, structured_response_bytes: 45, text_response_bytes: 45, error_code: "READ_FAILED" });
    expect(metrics.snapshot().totals).toMatchObject({ calls: 2, measurements: { calls: 1, response_bytes: 120, max_response_bytes: 120, request_bytes: 18, structured_response_bytes: 45, text_response_bytes: 45, duration_buckets_ms: { "100": 1 }, error_codes: { READ_FAILED: 1 } } });
  });
  it("aggregates tool/project counts without recording arguments or output", () => {
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const path = join(root, "tool-usage.json");
    const metrics = new ToolUsageMetrics(path, { flush_every: 2, flush_interval_ms: 60_000 });

    metrics.record({ tool: "workspace.search", project_id: "alpha", duration_ms: 12.4 });
    metrics.record({ tool: "shell.run", project_id: "alpha", duration_ms: 40.2, failed: true });

    const snapshot = metrics.snapshot();
    expect(snapshot.totals).toMatchObject({ calls: 2, failures: 1, total_duration_ms: 52, max_duration_ms: 40 });
    expect(snapshot.tools["workspace.search"].calls).toBe(1);
    expect(snapshot.tools["shell.run"].failures).toBe(1);
    expect(snapshot.projects.alpha.tools).toEqual({ "workspace.search": 1, "shell.run": 1 });
    expect(snapshot.ratios.shell_run_share).toBe(0.5);

    const persisted = readFileSync(path, "utf8");
    expect(persisted).toContain('"workspace.search"');
    expect(persisted).not.toContain("query");
    expect(persisted).not.toContain("stdout");
  });

  it("returns a compact default view and supports project/prefix narrowing", () => {
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const metrics = new ToolUsageMetrics(join(root, "metrics.json"), { flush_every: 10 });
    metrics.record({ tool: "workspace.read", project_id: "alpha", duration_ms: 10, response_bytes: 100, request_bytes: 10, structured_response_bytes: 30, text_response_bytes: 30 });
    metrics.record({ tool: "workspace.search", project_id: "alpha", duration_ms: 20, response_bytes: 200, request_bytes: 20, structured_response_bytes: 60, text_response_bytes: 60 });
    metrics.record({ tool: "shell.run", project_id: "beta", duration_ms: 30, response_bytes: 50 });

    const summary = metrics.view({ prefix: "workspace.", limit: 1 }) as { detail: string; tools: Array<{ name: string }>; matching_tools: number; truncated: boolean };
    expect(summary.detail).toBe("summary");
    expect(summary.matching_tools).toBe(2);
    expect(summary.truncated).toBe(true);
    expect(summary.tools).toHaveLength(1);
    expect(summary.tools[0].name.startsWith("workspace.")).toBe(true);

    const project = metrics.view({ project_id: "alpha" }) as { totals: { calls: number }; tools: Array<{ name: string; calls: number }>; ratios: { shell_run_share: number } };
    expect(project.totals.calls).toBe(2);
    expect(project.tools).toEqual(expect.arrayContaining([{ name: "workspace.read", calls: 1 }, { name: "workspace.search", calls: 1 }]));
    expect(project.ratios.shell_run_share).toBe(0);

    const recent = metrics.view({ project_id: "alpha", recent_days: 7 }) as { window: { timezone: string; recent_days: number }; totals: { calls: number; response_bytes: number }; tools: Array<{ name: string; calls: number; response_bytes: number }> };
    expect(recent.window).toMatchObject({ timezone: "UTC", recent_days: 7 });
    expect(recent.totals).toMatchObject({ calls: 2, response_bytes: 300 });
    expect(recent.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "workspace.read", calls: 1, response_bytes: 100 }),
      expect.objectContaining({ name: "workspace.search", calls: 1, response_bytes: 200 }),
    ]));

    const missing = metrics.view({ project_id: "missing" }) as { scope: { found: boolean }; totals: { calls: number }; tools: unknown[] };
    expect(missing.scope.found).toBe(false);
    expect(missing.totals.calls).toBe(0);
    expect(missing.tools).toEqual([]);

    expect(metrics.view({ detail: "full" })).toHaveProperty("projects.alpha");
    const filteredFull = metrics.view({ detail: "full", project_id: "alpha", recent_days: 7 }) as { detail: string; scope: { project_id: string | null }; totals: { calls: number }; tools: Array<{ name: string }> };
    expect(filteredFull.detail).toBe("summary");
    expect(filteredFull.scope.project_id).toBe("alpha");
    expect(filteredFull.totals.calls).toBe(2);
    expect(filteredFull.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["workspace.read", "workspace.search"]));
  });

  it("tracks partial and all-item batch failures without inflating tool call totals", () => {
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const path = join(root, "metrics.json");
    const metrics = new ToolUsageMetrics(path, { flush_every: 1 });
    metrics.record({ tool: "workspace.batch", project_id: "alpha", duration_ms: 12, batch_items: { total: 3, failed: 1, error_codes: { READ_FAILED: 1 } } });
    metrics.record({ tool: "workspace.batch", project_id: "alpha", duration_ms: 20, failed: true, error_code: "BATCH_ALL_ITEMS_FAILED", batch_items: { total: 2, failed: 2, error_codes: { READ_FAILED: 1, BATCH_OUTPUT_LIMIT: 1 } } });

    expect(metrics.snapshot().tools["workspace.batch"]).toMatchObject({
      calls: 2, failures: 1, partial_failures: 1, batch_items_total: 5, batch_items_failed: 3,
      batch_item_error_codes: { READ_FAILED: 2, BATCH_OUTPUT_LIMIT: 1 },
    });
    expect(metrics.snapshot().totals.calls).toBe(2);
    const recent = metrics.view({ project_id: "alpha", prefix: "workspace.batch", recent_days: 7 }) as {
      totals: { calls: number; partial_failures: number; batch_items_total: number; batch_items_failed: number; batch_item_error_codes: Record<string, number> };
      tools: Array<{ calls: number; partial_failures: number; batch_items_total: number; batch_items_failed: number; batch_item_error_codes: Record<string, number> }>;
    };
    expect(recent.totals).toMatchObject({ calls: 2, partial_failures: 1, batch_items_total: 5, batch_items_failed: 3 });
    expect(recent.tools[0]).toMatchObject({ calls: 2, partial_failures: 1, batch_items_total: 5, batch_items_failed: 3, batch_item_error_codes: { READ_FAILED: 2, BATCH_OUTPUT_LIMIT: 1 } });
    expect(recent.totals.batch_item_error_codes).toEqual({ READ_FAILED: 2, BATCH_OUTPUT_LIMIT: 1 });
    expect(new ToolUsageMetrics(path).snapshot().tools["workspace.batch"]).toMatchObject({ batch_items_failed: 3, batch_item_error_codes: { READ_FAILED: 2, BATCH_OUTPUT_LIMIT: 1 } });
  });

  it("aggregates shell polling by job across UTC days and restarts without exposing job keys", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T23:59:00Z"));
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const path = join(root, "metrics.json");
    let metrics = new ToolUsageMetrics(path, { flush_every: 1 });
    const poll = (project_id: string, args: Record<string, unknown>, payload: unknown) =>
      metrics.record({ tool: "shell.status", project_id, duration_ms: 10, shell_observation: observeShellUsage("shell.status", args, payload) });
    const job = { job_id: "4d585ddb-a93a-4616-b8dc-10693fc7aad1", status: "running" };
    const another = { job_id: "f541d1ab-1181-4093-8b7a-0625bfb2811b", status: "failed" };
    metrics.record({ tool: "shell.status", project_id: "alpha", duration_ms: 10 }); // legacy, unmeasured
    poll("alpha", { job_id: job.job_id }, job);
    vi.setSystemTime(new Date("2026-12-02T00:01:00Z"));
    metrics = new ToolUsageMetrics(path, { flush_every: 1 });
    poll("alpha", { job_id: job.job_id, wait_ms: 30000, output: "none" }, job);
    poll("alpha", { job_id: job.job_id, cursor: "50:20", output: "tail", wait_ms: 500 }, { ...job, status: "succeeded" });
    poll("beta", { job_id: another.job_id }, another);
    poll("alpha", { job_id: "invalid-job" }, { error: { code: "JOB_NOT_FOUND" } });

    const alpha = metrics.view({ recent_days: 7, prefix: "shell.", project_id: "alpha" });
    expect(alpha).toMatchObject({ tools: [{ name: "shell.status", calls: 5, shell_usage: {
      measured_calls: 4, dimensions: { wait_ms: { "0": 2, "30000": 1, "1-999": 1 }, output: { all: 2, none: 1, tail: 1 }, cursor: { absent: 3, present: 1 }, outcome: { running: 2, succeeded: 1, tool_error: 1 } },
      job_polling: { distinct_jobs: 1, polls: 3, avg_polls_per_job: 3, max_polls_per_job: 3, jobs_by_poll_count: { "2-3": 1 } },
    } }] });
    expect(metrics.view({ recent_days: 7, prefix: "shell.status" })).toMatchObject({ tools: [{ shell_usage: { job_polling: { distinct_jobs: 2, polls: 4, avg_polls_per_job: 2, max_polls_per_job: 3, jobs_by_poll_count: { "1": 1, "2-3": 1 } } } }] });
    expect(metrics.view({ recent_days: 1, prefix: "shell.status" })).toMatchObject({ tools: [{ shell_usage: { job_polling: { distinct_jobs: 2, polls: 3, max_polls_per_job: 2 } } }] });
    expect(JSON.stringify(metrics.view({ detail: "full" }))).not.toContain("job_polls");
    expect(JSON.stringify(alpha)).not.toContain("job_polls");
    const persisted = readFileSync(path, "utf8");
    for (const value of [job.job_id, another.job_id, "invalid-job", "50:20"]) expect(persisted).not.toContain(value);
    vi.setSystemTime(new Date("2027-01-03T00:01:00Z"));
    expect(metrics.view({ recent_days: 31, prefix: "shell.status" })).toMatchObject({ tools: [] });
  });

  it("distinguishes command results, async starts, policy denials and MCP errors", () => {
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const metrics = new ToolUsageMetrics(join(root, "metrics.json"), { flush_every: 1 });
    const run = (args: Record<string, unknown>, payload: unknown, limited = false) =>
      metrics.record({ tool: "shell.run", duration_ms: 1, shell_observation: observeShellUsage("shell.run", args, payload, limited) });
    run({}, { exit_code: 0 });
    run({ async: false }, { exit_code: 2 }, true);
    run({}, { exit_code: null, timed_out: true });
    run({}, { exit_code: null });
    run({ async: true }, { async: true, job_id: "job" });
    run({ async: true }, { error: { code: "APPROVAL_REQUIRED" } });
    run({}, { status: "turn_paused" });
    run({ async: true }, { error: { code: "CREDENTIAL_UNAVAILABLE" } });
    run({}, undefined);
    expect(metrics.view({ recent_days: 7, prefix: "shell.run" })).toMatchObject({ tools: [{ shell_usage: {
      measured_calls: 9, dimensions: {
        mode: { sync: 6, async: 3 },
        outcome: { command_succeeded: 1, command_nonzero: 1, command_timeout: 1, command_no_exit: 1, async_started: 1, policy_blocked: 2, tool_error: 2 },
        response: { limited: 1 },
      },
    } }] });
  });

  it("loads and continues a previous aggregate", () => {
    root = mkdtempSync(join(tmpdir(), "local-dev-mcp-usage-"));
    const path = join(root, "tool-usage.json");
    const first = new ToolUsageMetrics(path, { flush_every: 1 });
    first.record({ tool: "git.inspect", project_id: "alpha", duration_ms: 10 });

    const second = new ToolUsageMetrics(path, { flush_every: 1 });
    second.record({ tool: "git.inspect", project_id: "alpha", duration_ms: 20 });

    expect(second.snapshot().tools["git.inspect"]).toMatchObject({ calls: 2, total_duration_ms: 30, max_duration_ms: 20 });
  });
});
