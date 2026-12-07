import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { bumpShellUsage, mergeShellUsage, summarizeShellUsage, type ShellObservation, type ShellUsage } from "./shell-usage.js";
import type { ClientToolProfile } from "../mcp/tool-definitions.js";

export type ToolUsageCounter = {
  calls: number;
  failures: number;
  total_duration_ms: number;
  max_duration_ms: number;
  last_called_at: string;
  partial_failures?: number;
  batch_items_total?: number;
  batch_items_failed?: number;
  batch_item_error_codes?: Record<string, number>;
  measurements?: {
    started_at: string;
    calls: number;
    response_bytes: number;
    max_response_bytes: number;
    request_bytes?: number;
    structured_response_bytes?: number;
    text_response_bytes?: number;
    duration_buckets_ms: Record<string, number>;
    error_codes: Record<string, number>;
  };
};

export type ProjectUsageCounter = {
  calls: number;
  failures: number;
  tools: Record<string, number>;
};

type WindowCounter = {
  calls: number;
  failures: number;
  total_duration_ms: number;
  response_bytes: number;
  request_bytes: number;
  structured_response_bytes: number;
  text_response_bytes: number;
  error_codes: Record<string, number>;
  partial_failures?: number;
  batch_items_total?: number;
  batch_items_failed?: number;
  batch_item_error_codes?: Record<string, number>;
  shell_usage?: ShellUsage;
  projection?: { calls: number; before_bytes: number; after_bytes: number };
};

type ProfileUsageBucket = {
  totals: WindowCounter;
  tools: Record<string, WindowCounter>;
  catalog_calls: number;
  catalog_bytes: number;
};

type DailyUsageBucket = {
  totals: WindowCounter;
  tools: Record<string, WindowCounter>;
  projects: Record<string, { totals: WindowCounter; tools: Record<string, WindowCounter> }>;
  profiles?: Partial<Record<ClientToolProfile, ProfileUsageBucket>>;
};

export type ToolUsageSnapshot = {
  version: 1;
  period_started_at: string;
  updated_at: string;
  runtime?: { run_id: string; started_at: string; build_id: string | null };
  totals: ToolUsageCounter;
  tools: Record<string, ToolUsageCounter>;
  projects: Record<string, ProjectUsageCounter>;
  daily?: Record<string, DailyUsageBucket>;
  ratios: {
    shell_run_share: number;
  };
};

type PersistedToolUsage = Omit<ToolUsageSnapshot, "ratios"> & { ratios?: ToolUsageSnapshot["ratios"] };

function emptyCounter(now: string): ToolUsageCounter {
  return { calls: 0, failures: 0, total_duration_ms: 0, max_duration_ms: 0, last_called_at: now };
}

function normalizeDuration(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function shellRunShare(calls: number, shellCalls: number): number {
  if (calls <= 0) return 0;
  return Number((shellCalls / calls).toFixed(6));
}

function emptyWindowCounter(): WindowCounter {
  return { calls: 0, failures: 0, total_duration_ms: 0, response_bytes: 0, request_bytes: 0, structured_response_bytes: 0, text_response_bytes: 0, error_codes: {} };
}

type BatchItems = { total: number; failed: number; error_codes?: Record<string, number> };

function bumpBatchItems(counter: { partial_failures?: number; batch_items_total?: number; batch_items_failed?: number; batch_item_error_codes?: Record<string, number> }, items?: BatchItems): void {
  if (!items || items.total <= 0) return;
  counter.batch_items_total = (counter.batch_items_total ?? 0) + items.total;
  counter.batch_items_failed = (counter.batch_items_failed ?? 0) + items.failed;
  for (const [code, count] of Object.entries(items.error_codes ?? {})) {
    const codes = counter.batch_item_error_codes ??= {};
    codes[code] = (codes[code] ?? 0) + count;
  }
  if (items.failed > 0 && items.failed < items.total) counter.partial_failures = (counter.partial_failures ?? 0) + 1;
}

function bumpWindowCounter(counter: WindowCounter, input: { duration: number; failed: boolean; response_bytes?: number; request_bytes?: number; structured_response_bytes?: number; text_response_bytes?: number; error_code?: string; batch_items?: BatchItems }): void {
  counter.calls++;
  if (input.failed) counter.failures++;
  counter.total_duration_ms += input.duration;
  counter.response_bytes += normalizeDuration(input.response_bytes ?? 0);
  counter.request_bytes += normalizeDuration(input.request_bytes ?? 0);
  counter.structured_response_bytes += normalizeDuration(input.structured_response_bytes ?? 0);
  counter.text_response_bytes += normalizeDuration(input.text_response_bytes ?? 0);
  if (input.error_code) counter.error_codes[input.error_code] = (counter.error_codes[input.error_code] ?? 0) + 1;
  bumpBatchItems(counter, input.batch_items);
}

function mergeWindowCounter(target: WindowCounter, source: WindowCounter): void {
  target.calls += source.calls;
  target.failures += source.failures;
  target.total_duration_ms += source.total_duration_ms;
  target.response_bytes += source.response_bytes;
  target.request_bytes += source.request_bytes;
  target.structured_response_bytes += source.structured_response_bytes;
  target.text_response_bytes += source.text_response_bytes;
  for (const [code, count] of Object.entries(source.error_codes)) target.error_codes[code] = (target.error_codes[code] ?? 0) + count;
  target.partial_failures = (target.partial_failures ?? 0) + (source.partial_failures ?? 0);
  target.batch_items_total = (target.batch_items_total ?? 0) + (source.batch_items_total ?? 0);
  target.batch_items_failed = (target.batch_items_failed ?? 0) + (source.batch_items_failed ?? 0);
  if (source.projection) {
    const projection = target.projection ??= { calls: 0, before_bytes: 0, after_bytes: 0 };
    projection.calls += source.projection.calls;
    projection.before_bytes += source.projection.before_bytes;
    projection.after_bytes += source.projection.after_bytes;
  }
  if (source.shell_usage) mergeShellUsage(target.shell_usage ??= { measured_calls: 0, dimensions: {} }, source.shell_usage);
  for (const [code, count] of Object.entries(source.batch_item_error_codes ?? {})) {
    const codes = target.batch_item_error_codes ??= {};
    codes[code] = (codes[code] ?? 0) + count;
  }
}

function windowToolSummary(name: string, counter: WindowCounter) {
  return {
    name,
    calls: counter.calls,
    failures: counter.failures,
    failure_rate: counter.calls ? Number((counter.failures / counter.calls).toFixed(4)) : 0,
    avg_duration_ms: counter.calls ? Math.round(counter.total_duration_ms / counter.calls) : 0,
    response_bytes: counter.response_bytes,
    avg_response_bytes: counter.calls ? Math.round(counter.response_bytes / counter.calls) : 0,
    request_bytes: counter.request_bytes,
    structured_response_bytes: counter.structured_response_bytes,
    text_response_bytes: counter.text_response_bytes,
    error_codes: counter.error_codes,
    ...(counter.projection ? { projection: counter.projection } : {}),
    ...(counter.shell_usage ? { shell_usage: summarizeShellUsage(counter.shell_usage) } : {}),
    ...(counter.batch_items_total ? {
      partial_failures: counter.partial_failures ?? 0,
      batch_items_total: counter.batch_items_total,
      batch_items_failed: counter.batch_items_failed ?? 0,
      batch_item_error_codes: counter.batch_item_error_codes ?? {},
    } : {}),
  };
}

export class ToolUsageMetrics {
  private readonly runtime = { run_id: randomUUID(), started_at: new Date().toISOString(), build_id: process.env.LOCAL_DEV_MCP_BUILD_ID?.trim() || null };
  private readonly path: string;
  private readonly flushEvery: number;
  private readonly flushIntervalMs: number;
  private data: PersistedToolUsage;
  private dirtyCalls = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(path: string, options: { flush_every?: number; flush_interval_ms?: number } = {}) {
    this.path = path;
    this.flushEvery = Math.max(1, options.flush_every ?? 100);
    this.flushIntervalMs = Math.max(100, options.flush_interval_ms ?? 30_000);
    mkdirSync(dirname(path), { recursive: true });
    this.data = this.load();
  }

  record(input: { tool: string; client_profile?: ClientToolProfile; projection?: { before_bytes: number; after_bytes: number }; project_id?: string; duration_ms: number; failed?: boolean; response_bytes?: number; request_bytes?: number; structured_response_bytes?: number; text_response_bytes?: number; error_code?: string; batch_items?: BatchItems; shell_observation?: ShellObservation }): void {
    const now = new Date().toISOString();
    const duration = normalizeDuration(input.duration_ms);
    const failed = input.failed === true;
    this.bump(this.data.totals, duration, failed, now);
    bumpBatchItems(this.data.totals, input.batch_items);

    const tool = this.data.tools[input.tool] ?? emptyCounter(now);
    this.bump(tool, duration, failed, now);
    bumpBatchItems(tool, input.batch_items);
    this.data.tools[input.tool] = tool;
    if (input.response_bytes !== undefined) {
      for (const counter of [this.data.totals, tool]) {
        const measures = counter.measurements ??= { started_at: now, calls: 0, response_bytes: 0, max_response_bytes: 0, request_bytes: 0, structured_response_bytes: 0, text_response_bytes: 0, duration_buckets_ms: {}, error_codes: {} };
        const bytes = normalizeDuration(input.response_bytes);
        measures.calls++;
        measures.response_bytes += bytes;
        measures.max_response_bytes = Math.max(measures.max_response_bytes, bytes);
        measures.request_bytes = (measures.request_bytes ?? 0) + normalizeDuration(input.request_bytes ?? 0);
        measures.structured_response_bytes = (measures.structured_response_bytes ?? 0) + normalizeDuration(input.structured_response_bytes ?? 0);
        measures.text_response_bytes = (measures.text_response_bytes ?? 0) + normalizeDuration(input.text_response_bytes ?? 0);
        const bucket = String([10, 50, 100, 500, 1000, 5000, 15000, 30000, 60000, 240000].find(bound => duration <= bound) ?? "over_240000");
        measures.duration_buckets_ms[bucket] = (measures.duration_buckets_ms[bucket] ?? 0) + 1;
        if (input.error_code) measures.error_codes[input.error_code] = (measures.error_codes[input.error_code] ?? 0) + 1;
      }
    }

    const projectId = input.project_id?.trim() || "(none)";
    const project = this.data.projects[projectId] ?? { calls: 0, failures: 0, tools: {} };
    project.calls += 1;
    if (failed) project.failures += 1;
    project.tools[input.tool] = (project.tools[input.tool] ?? 0) + 1;
    this.data.projects[projectId] = project;

    const day = now.slice(0, 10);
    const daily = this.data.daily ??= {};
    const bucket = daily[day] ??= { totals: emptyWindowCounter(), tools: {}, projects: {} };
    const windowInput = { duration, failed, response_bytes: input.response_bytes, request_bytes: input.request_bytes, structured_response_bytes: input.structured_response_bytes, text_response_bytes: input.text_response_bytes, error_code: input.error_code, batch_items: input.batch_items };
    bumpWindowCounter(bucket.totals, windowInput);
    const dailyTool = bucket.tools[input.tool] ??= emptyWindowCounter();
    bumpWindowCounter(dailyTool, windowInput);
    const dailyProject = bucket.projects[projectId] ??= { totals: emptyWindowCounter(), tools: {} };
    bumpWindowCounter(dailyProject.totals, windowInput);
    const dailyProjectTool = dailyProject.tools[input.tool] ??= emptyWindowCounter();
    bumpWindowCounter(dailyProjectTool, windowInput);
    if (input.client_profile) {
      const profile = this.profileBucket(bucket, input.client_profile);
      for (const counter of [profile.totals, profile.tools[input.tool] ??= emptyWindowCounter()]) {
        bumpWindowCounter(counter, windowInput);
        if (input.projection) {
          const projection = counter.projection ??= { calls: 0, before_bytes: 0, after_bytes: 0 };
          projection.calls++;
          projection.before_bytes += normalizeDuration(input.projection.before_bytes);
          projection.after_bytes += normalizeDuration(input.projection.after_bytes);
        }
      }
    }
    if (input.shell_observation) {
      for (const counter of [dailyTool, dailyProjectTool]) {
        bumpShellUsage(counter.shell_usage ??= { measured_calls: 0, dimensions: {} }, input.shell_observation);
      }
    }
    const days = Object.keys(daily).sort();
    for (const stale of days.slice(0, Math.max(0, days.length - 31))) delete daily[stale];

    this.data.updated_at = now;
    this.dirtyCalls += 1;
    if (this.dirtyCalls >= this.flushEvery) this.flush();
    else this.scheduleFlush();
  }

  private profileBucket(bucket: DailyUsageBucket, profile: ClientToolProfile): ProfileUsageBucket {
    const profiles = bucket.profiles ??= {};
    return profiles[profile] ??= { totals: emptyWindowCounter(), tools: {}, catalog_calls: 0, catalog_bytes: 0 };
  }

  // Catalog reads are protocol requests, not tool executions; do not inflate tool counts.
  recordCatalog(profile: ClientToolProfile, bytes: number): void {
    const now = new Date().toISOString();
    const daily = this.data.daily ??= {};
    const bucket = daily[now.slice(0, 10)] ??= { totals: emptyWindowCounter(), tools: {}, projects: {} };
    const counter = this.profileBucket(bucket, profile);
    counter.catalog_calls++;
    counter.catalog_bytes += normalizeDuration(bytes);
    const days = Object.keys(daily).sort();
    for (const stale of days.slice(0, Math.max(0, days.length - 31))) delete daily[stale];
    this.data.updated_at = now;
    this.dirtyCalls++;
    if (this.dirtyCalls >= this.flushEvery) this.flush();
    else this.scheduleFlush();
  }

  snapshot(): ToolUsageSnapshot {
    const copy = JSON.parse(JSON.stringify(this.data)) as PersistedToolUsage;
    // Never expose per-job correlation keys, even in the full tool.usage response.
    for (const day of Object.values(copy.daily ?? {})) {
      for (const tools of [day.tools, ...Object.values(day.projects).map(project => project.tools)]) {
        for (const counter of Object.values(tools)) {
          if (counter.shell_usage) delete counter.shell_usage.job_polls;
        }
      }
    }
    return {
      ...copy,
      runtime: this.runtime,
      ratios: {
        shell_run_share: shellRunShare(copy.totals.calls, copy.tools["shell.run"]?.calls ?? 0),
      },
    };
  }

  view(options: { detail?: "summary" | "full"; project_id?: string; prefix?: string; limit?: number; recent_days?: number } = {}) {
    const snapshot = this.snapshot();
    const projectId = options.project_id?.trim();
    const project = projectId ? snapshot.projects[projectId] : undefined;
    const prefix = options.prefix?.trim() || "";
    const limit = Math.min(200, Math.max(1, options.limit ?? 30));
    const hasFilter = Boolean(projectId || prefix || options.recent_days !== undefined || options.limit !== undefined);
    if (options.detail === "full" && !hasFilter) return snapshot;
    if (options.recent_days !== undefined) {
      const recentDays = Math.min(31, Math.max(1, Math.floor(options.recent_days)));
      const today = new Date().toISOString().slice(0, 10);
      const cutoffDate = new Date(`${today}T00:00:00.000Z`);
      cutoffDate.setUTCDate(cutoffDate.getUTCDate() - recentDays + 1);
      const fromDay = cutoffDate.toISOString().slice(0, 10);
      const selectedDays = Object.keys(snapshot.daily ?? {}).filter(day => day >= fromDay && day <= today).sort();
      const totals = emptyWindowCounter();
      const toolCounters: Record<string, WindowCounter> = {};
      for (const day of selectedDays) {
        // Aggregate retained internal job hashes across days; only return summaries.
        const bucket = this.data.daily![day];
        const sourceTotals = projectId ? bucket.projects[projectId]?.totals : bucket.totals;
        if (sourceTotals) mergeWindowCounter(totals, sourceTotals);
        const sourceTools = projectId ? bucket.projects[projectId]?.tools ?? {} : bucket.tools;
        for (const [name, counter] of Object.entries(sourceTools)) {
          if (prefix && !name.startsWith(prefix)) continue;
          mergeWindowCounter(toolCounters[name] ??= emptyWindowCounter(), counter);
        }
      }
      const profiles: Partial<Record<ClientToolProfile, ProfileUsageBucket>> = {};
      if (!projectId) {
        for (const day of selectedDays) {
          for (const [name, source] of Object.entries(snapshot.daily![day].profiles ?? {}) as Array<[ClientToolProfile, ProfileUsageBucket]>) {
            const target = profiles[name] ??= { totals: emptyWindowCounter(), tools: {}, catalog_calls: 0, catalog_bytes: 0 };
            if (!prefix) {
              target.catalog_calls += source.catalog_calls;
              target.catalog_bytes += source.catalog_bytes;
            }
            for (const [tool, counter] of Object.entries(source.tools)) {
              if (prefix && !tool.startsWith(prefix)) continue;
              mergeWindowCounter(target.totals, counter);
            }
          }
        }
      }
      const names = Object.keys(toolCounters).sort((a, b) => toolCounters[b].calls - toolCounters[a].calls || a.localeCompare(b));
      return {
        version: snapshot.version,
        period_started_at: snapshot.period_started_at,
        updated_at: snapshot.updated_at,
        runtime: snapshot.runtime,
        detail: "summary" as const,
        window: { recent_days: recentDays, timezone: "UTC", from_day: fromDay, to_day: today, available_days: selectedDays },
        scope: projectId ? { project_id: projectId, found: Boolean(project) } : { project_id: null, found: true },
        filter: prefix ? { prefix } : null,
        totals: windowToolSummary("(total)", totals),
        ...(projectId ? {} : { profiles: Object.fromEntries(Object.entries(profiles).map(([name, counter]) => [name, {
          ...windowToolSummary(name, counter.totals),
          ...(prefix ? {} : { catalog_calls: counter.catalog_calls, catalog_bytes: counter.catalog_bytes }),
        }])) }),
        tools: names.slice(0, limit).map(name => windowToolSummary(name, toolCounters[name])),
        matching_tools: names.length,
        truncated: names.length > limit,
        ratios: { shell_run_share: shellRunShare(totals.calls, toolCounters["shell.run"]?.calls ?? 0) },
      };
    }
    const names = (projectId ? Object.keys(project?.tools ?? {}) : Object.keys(snapshot.tools))
      .filter((name) => !prefix || name.startsWith(prefix))
      .sort((a, b) => {
        const callsA = project ? project.tools[a] ?? 0 : snapshot.tools[a]?.calls ?? 0;
        const callsB = project ? project.tools[b] ?? 0 : snapshot.tools[b]?.calls ?? 0;
        return callsB - callsA || a.localeCompare(b);
      });
    const tools = names.slice(0, limit).map((name) => {
      if (project) return { name, calls: project.tools[name] ?? 0 };
      const counter = snapshot.tools[name];
      const measured = counter.measurements;
      return {
        name,
        calls: counter.calls,
        failures: counter.failures,
        failure_rate: counter.calls ? Number((counter.failures / counter.calls).toFixed(4)) : 0,
        avg_duration_ms: counter.calls ? Math.round(counter.total_duration_ms / counter.calls) : 0,
        response_bytes: measured?.response_bytes ?? 0,
        avg_response_bytes: measured?.calls ? Math.round(measured.response_bytes / measured.calls) : 0,
        request_bytes: measured?.request_bytes ?? 0,
        structured_response_bytes: measured?.structured_response_bytes ?? 0,
        text_response_bytes: measured?.text_response_bytes ?? 0,
        ...(counter.batch_items_total ? {
          partial_failures: counter.partial_failures ?? 0,
          batch_items_total: counter.batch_items_total,
          batch_items_failed: counter.batch_items_failed ?? 0,
          batch_item_error_codes: counter.batch_item_error_codes ?? {},
        } : {}),
      };
    });
    return {
      version: snapshot.version,
      period_started_at: snapshot.period_started_at,
      updated_at: snapshot.updated_at,
      runtime: snapshot.runtime,
      detail: "summary" as const,
      scope: projectId ? { project_id: projectId, found: Boolean(project) } : { project_id: null, found: true },
      filter: prefix ? { prefix } : null,
      totals: projectId ? { calls: project?.calls ?? 0, failures: project?.failures ?? 0 } : {
        calls: snapshot.totals.calls,
        failures: snapshot.totals.failures,
        measurements: snapshot.totals.measurements ? {
          started_at: snapshot.totals.measurements.started_at,
          calls: snapshot.totals.measurements.calls,
          response_bytes: snapshot.totals.measurements.response_bytes,
          request_bytes: snapshot.totals.measurements.request_bytes ?? 0,
          structured_response_bytes: snapshot.totals.measurements.structured_response_bytes ?? 0,
          text_response_bytes: snapshot.totals.measurements.text_response_bytes ?? 0,
        } : undefined,
      },
      tools,
      matching_tools: names.length,
      truncated: names.length > limit,
      ratios: { shell_run_share: projectId ? shellRunShare(project?.calls ?? 0, project?.tools["shell.run"] ?? 0) : snapshot.ratios.shell_run_share },
    };
  }

  flush(): void {
    if (this.dirtyCalls === 0) return;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const snapshot = { ...this.data, runtime: this.runtime, ratios: { shell_run_share: shellRunShare(this.data.totals.calls, this.data.tools["shell.run"]?.calls ?? 0) } };
    const tempPath = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    renameSync(tempPath, this.path);
    this.dirtyCalls = 0;
  }

  private bump(counter: ToolUsageCounter, duration: number, failed: boolean, now: string): void {
    counter.calls += 1;
    if (failed) counter.failures += 1;
    counter.total_duration_ms += duration;
    counter.max_duration_ms = Math.max(counter.max_duration_ms, duration);
    counter.last_called_at = now;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private load(): PersistedToolUsage {
    const now = new Date().toISOString();
    if (existsSync(this.path)) {
      try {
        const parsed = JSON.parse(readFileSync(this.path, "utf8")) as PersistedToolUsage;
        if (parsed.version === 1 && parsed.totals && parsed.tools && parsed.projects) {
          return {
            version: 1,
            period_started_at: parsed.period_started_at || now,
            updated_at: parsed.updated_at || now,
            totals: parsed.totals,
            tools: parsed.tools,
            projects: parsed.projects,
            daily: parsed.daily ?? {},
          };
        }
      } catch {
        // Start a new aggregate if the compact metrics file is missing or corrupt.
      }
    }
    return {
      version: 1,
      period_started_at: now,
      updated_at: now,
      totals: emptyCounter(now),
      tools: {},
      projects: {},
      daily: {},
    };
  }
}
