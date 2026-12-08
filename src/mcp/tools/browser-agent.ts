import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import type { AppContext } from "../server.js";
import type { ProjectConfig } from "../../types.js";
import { AgentBrowserError } from "../../browser/agent-browser.js";
import { AgentBrowserSessions, pageUrl, safeBrowserData, type Session } from "../../browser/agent-sessions.js";
import { allowedBrowserProfiles, requireAllowedBrowserProfile } from "../../browser/agent-browser-mode.js";
import { getActiveProject, jsonError, jsonResult, resolveProjectPath } from "./dev/common.js";
import { utf8Prefix } from "../output.js";
import { requestSignal } from "../request-context.js";
import { z } from "zod";

type Args = Record<string, unknown>;
type Output = ReturnType<typeof jsonResult>;
type Wait = { selector?: string; text?: string; url_contains?: string; title_contains?: string; timeout_ms?: number };

const handlePattern = /^b[a-f0-9]{32}$/;
const missing = (code: string, message: string): never => { throw new AgentBrowserError(code, message); };
const safeSelector = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim() || value.length > 2048 || value.startsWith("-") || value.includes("\0"))
    missing("BROWSER_SELECTOR_INVALID", "Use a fresh @ref or a valid CSS selector.");
  return value as string;
};
const optionalSelector = (value: unknown) => value === undefined ? undefined : safeSelector(value);
const inputText = (value: unknown): string => {
  if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > 65_536)
    missing("BROWSER_INPUT_INVALID", "Provide bounded literal text without NUL.");
  return value as string;
};
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const asNumber = (value: unknown, defaultValue: number, min: number, max: number) => typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : defaultValue;

function needsHandle(chat: string, client: string) {
  return client === "muse" || chat === "default" || chat.startsWith("chatgpt-user:") || chat === "chatgpt-scheduled-task:stateless";
}
function snapshotPage(value: string, query: string | undefined, offsetValue: unknown, bytesValue: unknown) {
  const lines = value.split("\n").filter(line => !query || line.toLowerCase().includes(query.toLowerCase()));
  const offset = asNumber(offsetValue, 0, 0, lines.length);
  const maxBytes = asNumber(bytesValue, 16_384, 1, 32_768);
  let count = offset, bytes = 0, clipped = false;
  const chosen: string[] = [];
  while (count < lines.length) {
    const line = lines[count];
    const extra = Buffer.byteLength(line) + (chosen.length ? 1 : 0);
    if (bytes + extra > maxBytes) {
      if (!chosen.length) { chosen.push(utf8Prefix(line, maxBytes)); count++; clipped = true; }
      break;
    }
    chosen.push(line); bytes += extra; count++;
  }
  return { snapshot: chosen.join("\n"), offset, total_lines: lines.length, next_offset: count < lines.length ? count : null, truncated: clipped || count < lines.length };
}
function errorData(error: unknown) {
  return error instanceof AgentBrowserError
    ? { code: error.code, message: error.message, action_applied: error.outcome === "unknown" ? "unknown" : false, retry_action: false }
    : { code: "BROWSER_FAILED", message: "Browser operation could not be verified. Inspect session status.", action_applied: "unknown", retry_action: false };
}
async function snapshot(session: Session, args: Args = {}) {
  const selector = optionalSelector(args.selector);
  const frame = optionalSelector(args.frame);
  const commands = ["snapshot", ...(args.interactive === false ? [] : ["-i"]), "-c", ...(selector ? ["-s", selector] : [])];
  const data = await session.page(commands, { frame });
  const value = String(safeBrowserData(data.snapshot ?? ""));
  const query = typeof args.query === "string" ? args.query : undefined;
  return { target_id: session.activeTarget, ...snapshotPage(value, query, args.offset, args.max_bytes) };
}
async function strictSelector(session: Session, value: unknown, frame?: string) {
  const selector = safeSelector(value);
  if (!/^@e\d+$/.test(selector)) {
    const result = await session.page(["get", "count", selector], { frame, selector });
    if (result.count !== 1) missing("BROWSER_SELECTOR_NOT_UNIQUE", "Selector does not identify exactly one element. Take a new snapshot and use a reference.");
  }
  return selector;
}
async function waitFor(session: Session, raw: unknown) {
  const args = (raw ?? {}) as Wait;
  if (!args.selector && !args.text && !args.url_contains && !args.title_contains)
    missing("WAIT_CONDITION_REQUIRED", "Specify at least one wait condition.");
  const timeout = asNumber(args.timeout_ms, 5000, 1, 60_000);
  const started = Date.now();
  const sel = optionalSelector(args.selector);
  // Do not substitute model strings into executable JavaScript; serialize
  // literal conditions only. Polling preserves exact substring semantics.
  const conditions = JSON.stringify({ text: args.text ?? "", url: args.url_contains ?? "", title: args.title_contains ?? "" });
  const expression = "(() => { const c = " + conditions + "; return (!c.text || (document.body?.innerText ?? '').includes(c.text)) && (!c.url || location.href.includes(c.url)) && (!c.title || document.title.includes(c.title)); })()";
  do {
    requestSignal()?.throwIfAborted();
    const visible = !sel || (await session.page(["is", "visible", sel], { selector: sel })).visible === true;
    const matched = !args.text && !args.url_contains && !args.title_contains
      || (await session.page(["eval", expression])).result === true;
    if (visible && matched) return { waited_ms: Date.now() - started };
    if (Date.now() - started >= timeout) break;
    await delay(Math.min(250, Math.max(0, timeout - (Date.now() - started))));
  } while (Date.now() - started < timeout);
  missing("BROWSER_WAIT_FAILED", "The requested browser condition did not become true.");
}
function imageResponse(data: Record<string, unknown>, image: Buffer) {
  const response = jsonResult(data);
  return { ...response, content: [...response.content, { type: "image" as const, mimeType: "image/png", data: image.toString("base64") }] };
}
async function observed(session: Session, base: Record<string, unknown>, args: Args, defaultMode: "snapshot" | "none" = "snapshot") {
  try {
    const waitMs = asNumber(args.wait_ms, 0, 0, 10_000);
    if (waitMs) await delay(waitMs);
    const waited = args.wait_for ? await waitFor(session, args.wait_for) : undefined;
    const result = { ...base, action_applied: true, ...(waited ? { wait: waited } : {}) };
    const observe = args.observe ?? (waited ? "none" : defaultMode);
    if (observe === "after") return imageResponse(result, await session.screenshot());
    if (observe === "snapshot") return jsonResult({ ...result, ...(await snapshot(session, { frame: args.frame })) });
    return jsonResult(result);
  } catch (error) {
    const issue = errorData(error);
    return jsonError(issue.code, issue.message, { action_applied: true, retry_action: false, observation_failed: true });
  }
}
const selectorSchema = z.string().min(1).max(2048);
const waitSchema = z.object({ action: z.literal("wait"), selector: selectorSchema.optional(), text: z.string().optional(), url_contains: z.string().optional(), title_contains: z.string().optional(), timeout_ms: z.number().int().min(1).max(60_000).optional() }).strict()
  .refine(s => Boolean(s.selector || s.text || s.url_contains || s.title_contains));
export const browserBatchSchema = z.array(z.union([
  z.object({ action: z.literal("snapshot"), selector: selectorSchema.optional(), frame: selectorSchema.optional(), interactive: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("click"), selector: selectorSchema, frame: selectorSchema.optional() }).strict(),
  z.object({ action: z.literal("type"), selector: selectorSchema, text: z.string().max(65536), frame: selectorSchema.optional(), submit: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("press"), key: z.string().min(1).max(100), selector: selectorSchema.optional(), frame: selectorSchema.optional() }).strict(),
  z.object({ action: z.literal("open"), url: z.string() }).strict(),
  waitSchema,
])).min(1).max(32);

function validateBatch(raw: unknown) {
  const parsed = browserBatchSchema.safeParse(raw);
  if (!parsed.success) missing("BROWSER_BATCH_INVALID", "Provide 1–32 valid typed browser steps. No raw commands, files, tab operations or eval.");
  const steps = parsed.data!;
  // Validate every literal before starting any step.
  for (const step of steps) {
    if ("selector" in step && step.selector) safeSelector(step.selector);
    if ("frame" in step && step.frame) safeSelector(step.frame);
    if (step.action === "type") inputText(step.text);
    if (step.action === "press") safeSelector(step.key);
    if (step.action === "open") pageUrl(step.url);
  }
  if (Buffer.byteLength(JSON.stringify(steps)) > 256 * 1024) missing("BROWSER_BATCH_INVALID", "Batch input exceeds 256 KiB.");
  return steps;
}

async function applyAction(session: Session, name: string, args: Args, project: ProjectConfig) {
  const frame = optionalSelector(args.frame);
  if (name === "browser.click") {
    const selector = await strictSelector(session, args.selector, frame);
    await session.page(["click", selector], { frame, selector, mutation: true });
  } else if (name === "browser.type") {
    const text = inputText(args.text);
    const selector = await strictSelector(session, args.selector, frame);
    await session.page(["fill", selector, "--", text], { frame, selector, mutation: true });
    if (args.submit === true) await session.page(["press", "Enter"], { frame, selector, mutation: true });
  } else if (name === "browser.press") {
    const key = safeSelector(args.key);
    if (args.selector !== undefined) {
      const selector = await strictSelector(session, args.selector, frame);
      await session.page(["focus", selector], { frame, selector });
    }
    await session.page(["press", key], { frame, selector: optionalSelector(args.selector), mutation: true });
  } else if (name === "browser.interact") {
    const selector = await strictSelector(session, args.selector, frame);
    const action = args.action;
    if (["hover", "check", "uncheck"].includes(String(action))) {
      await session.page([String(action), selector], { frame, selector, mutation: true });
    } else if (action === "select") {
      await session.page(["select", selector, "--", inputText(args.value)], { frame, selector, mutation: true });
    } else if (action === "drag") {
      const destination = await strictSelector(session, args.target_selector, frame);
      await session.page(["drag", selector, destination], { frame, selector, mutation: true });
    } else if (action === "upload") {
      if (!Array.isArray(args.files) || !args.files.length || args.files.length > 20) missing("MISSING_FILES", "Provide 1–20 authorized project files.");
      const files = (args.files as unknown[]).map(value => {
        if (typeof value !== "string") missing("BROWSER_FILE_INVALID", "Provide a project-relative file path.");
        const resolved = resolveProjectPath(project, value as string);
        if (!resolved.ok || !resolved.absolutePath) throw new AgentBrowserError(resolved.code ?? "BROWSER_FILE_INVALID", resolved.message ?? "File path unavailable.");
        const path = realpathSync(resolved.absolutePath);
        if (!statSync(path).isFile()) missing("BROWSER_FILE_INVALID", "Upload requires a regular file.");
        return path;
      });
      await session.page(["upload", selector, ...files], { frame, selector, mutation: true });
    } else missing("INVALID_ACTION", "Unsupported browser interaction.");
  } else if (["browser.reload", "browser.back", "browser.forward"].includes(name)) {
    await session.page([name.slice(8)], { mutation: true });
  } else missing("BROWSER_COMMAND_INVALID", "Unsupported browser command.");
}

export async function handleAgentBrowserTool(ctx: AppContext, chatContextId: string, name: string, args: Args) {
  const project = getActiveProject(ctx, chatContextId);
  if ("error" in project) return project.error;
  const client = ctx.clientProfile ?? "chatgpt";
  let handle: string | undefined;
  try {
    const allowed = allowedBrowserProfiles(client, project.projectId);
    if (args.browser_context_id !== undefined) {
      if (typeof args.browser_context_id !== "string" || !handlePattern.test(args.browser_context_id)) missing("BROWSER_CONTEXT_INVALID", "Use a server-issued browser_context_id.");
      handle = args.browser_context_id as string;
    }
    let createdHandle = false;
    if (needsHandle(chatContextId, client) && !handle) {
      if (name !== "browser.start") missing("BROWSER_CONTEXT_REQUIRED", "Call browser.start and pass its browser_context_id on subsequent calls.");
      handle = "b" + randomUUID().replaceAll("-", "");
      createdHandle = true;
    }
    const owner = { client, context: JSON.stringify([chatContextId, handle ?? null]), project: project.projectId, worktree: realpathSync(project.hostRoot) };
    const runtime = new AgentBrowserSessions();
    return await runtime.withSession(owner, async session => {
      if (handle && !createdHandle && !session.exists) missing("BROWSER_CONTEXT_NOT_FOUND", "The requested browser context is unavailable.");
      const base = { ok: true, project_id: project.projectId, session_id: session.id, ...(handle ? { browser_context_id: handle } : {}), backend: "agent-browser" };
      const chosen = (value: unknown) => {
        if (value !== undefined && typeof value !== "string") missing("BROWSER_PROFILE_INVALID", "Use a permitted profile name or anonymous.");
        const profile = value === "anonymous" ? null : value !== undefined ? value as string : session.profile !== undefined ? session.profile : allowed[0] ?? null;
        requireAllowedBrowserProfile(profile, allowed);
        return profile;
      };
      if (name === "browser.status") return jsonResult({ ...base, ...(await session.status()), allowed_profiles: allowed });
      if (name === "browser.stop") return jsonResult({ ...base, ...(await session.stop(args.preserve !== false)) });
      if (name === "browser.start") {
        const status = await session.start(chosen(args.profile), typeof args.url === "string" ? args.url : undefined);
        return jsonResult({ ...base, ...status });
      }
      if (session.profile !== undefined) requireAllowedBrowserProfile(session.profile, allowed);
      await session.touch();
      if (name === "browser.recover") return jsonResult({ ...base, ...(await session.recover()) });
      if (name === "browser.open") {
        const url = pageUrl(inputText(args.url));
        if (!session.isReady) await session.start(chosen(undefined), url);
        else await session.open(url);
        return observed(session, base, args);
      }
      if (name === "browser.tabs") return jsonResult({ ...base, active_target_id: session.activeTarget, tabs: await session.tabs() });
      if (name === "browser.tab.open") return jsonResult({ ...base, active_target_id: await session.newTab(typeof args.url === "string" ? args.url : undefined) });
      if (name === "browser.tab.use") return jsonResult({ ...base, active_target_id: await session.selectTab(inputText(args.target_id)) });
      if (name === "browser.tab.close") { await session.closeTab(inputText(args.target_id)); return jsonResult({ ...base, active_target_id: session.activeTarget }); }
      if (name === "browser.snapshot") return jsonResult({ ...base, ...(await snapshot(session, args)) });
      if (name === "browser.dom") {
        const frame = optionalSelector(args.frame);
        const selector = await strictSelector(session, args.selector ?? "body", frame);
        const limit = asNumber(args.max_bytes, 16_384, 1, 131_072);
        const fields: Record<string, unknown> = {};
        let truncated = false;
        for (const kind of args.mode === "both" ? ["text", "html"] : args.mode === "html" ? ["html"] : ["text"]) {
          const result = await session.page(["get", kind, selector], { frame, selector });
          const value = String(safeBrowserData(result[kind] ?? ""));
          fields[kind] = utf8Prefix(value, limit);
          truncated ||= Buffer.byteLength(value) > limit;
        }
        return jsonResult({ ...base, ...fields, truncated, target_id: session.activeTarget });
      }
      if (name === "browser.screenshot") {
        return imageResponse(base, await session.screenshot());
      }
      if (name === "browser.wait") return jsonResult({ ...base, ...(await waitFor(session, args)) });
      if (name === "browser.eval") {
        if (args.unsafe !== true) missing("UNSAFE_CONFIRMATION_REQUIRED", "browser.eval requires unsafe=true.");
        const expression = inputText(args.expression);
        if (expression.startsWith("-")) missing("BROWSER_INPUT_INVALID", "Invalid expression.");
        const result = await session.page(["eval", expression], { mutation: true });
        return jsonResult({ ...base, result: safeBrowserData(result.result) });
      }
      if (name === "browser.batch") {
        const steps = validateBatch(args.steps);
        const results: Record<string, unknown>[] = [];
        for (const [index, step] of steps.entries()) {
          try {
            requestSignal()?.throwIfAborted();
            let result: unknown;
            if (step.action === "snapshot") result = await snapshot(session, step);
            else if (step.action === "wait") result = await waitFor(session, step);
            else if (step.action === "open") { await session.open(step.url); result = { action_applied: true }; }
            else { await applyAction(session, "browser." + step.action, step, project); result = { action_applied: true }; }
            results.push({ index, ok: true, result });
          } catch (error) {
            results.push({ index, ok: false, ...errorData(error) });
            const payload = { ...base, ok: false, completed: index, failed_index: index, results };
            return { ...jsonResult(payload), isError: true };
          }
        }
        return jsonResult({ ...base, completed: results.length, results });
      }
      await applyAction(session, name, args, project);
      return observed(session, base, args, name === "browser.type" ? "none" : "snapshot");
    });
  } catch (error) {
    const issue = errorData(error);
    return jsonError(issue.code, issue.message, { action_applied: issue.action_applied, retry_action: false, ...(handle ? { browser_context_id: handle } : {}) });
  }
}
