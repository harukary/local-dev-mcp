import { parsePatch } from "diff";
import type { ClientToolProfile } from "./tool-definitions.js";
import { structuredTextFallback } from "./output.js";

// Project and tool execution own the canonical result. This adapter only changes
// the representation of reviewed client-specific responses.
type RecordValue = Record<string, unknown>;
type Result = {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
};

function record(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as RecordValue : undefined;
}

function knownFields(value: RecordValue, names: readonly string[]): boolean {
  return Object.keys(value).every((name) => names.includes(name));
}

function textOnly(text: string): Result {
  return { content: [{ type: "text", text }] };
}

const READ_FIELDS = [
  "project_id", "path", "absolute_path", "start_line", "end_line",
  "total_lines", "has_more", "truncated", "next_start_line",
  "next_start_column", "returned_bytes", "size_bytes", "sha256", "lines",
] as const;

function readText(data: RecordValue): string | undefined {
  if (!knownFields(data, READ_FIELDS) || typeof data.path !== "string" ||
      typeof data.start_line !== "number" || typeof data.end_line !== "number" ||
      !Array.isArray(data.lines) || typeof data.has_more !== "boolean" ||
      typeof data.truncated !== "boolean") return undefined;
  if (data.total_lines !== null && typeof data.total_lines !== "number") return undefined;
  const lines: string[] = [];
  for (const value of data.lines) {
    const line = record(value);
    if (!line || !knownFields(line, ["line", "text"]) ||
        typeof line.line !== "number" || typeof line.text !== "string") return undefined;
    lines.push(String(line.line) + " | " + line.text);
  }
  const count = typeof data.total_lines === "number" ? String(data.total_lines) : "?";
  const header = data.path + " (lines " + data.start_line + "-" + data.end_line +
    " / " + count + (data.truncated ? "; truncated" : "") + ")";
  const parts = [header, ...lines];
  if (data.has_more) {
    if (typeof data.next_start_line !== "number" ||
        typeof data.next_start_column !== "number") return undefined;
    parts.push("next: start_line=" + data.next_start_line + " start_column=" + data.next_start_column);
  }
  return parts.join("\n");
}

const SEARCH_FIELDS = [
  "project_id", "query", "root", "matches", "truncated", "max_results",
  "offset", "next_offset", "line_preview_max_bytes", "context_preview_max_bytes",
] as const;

function searchText(data: RecordValue): string | undefined {
  if (!knownFields(data, SEARCH_FIELDS) || typeof data.root !== "string" ||
      !Array.isArray(data.matches) || typeof data.truncated !== "boolean") return undefined;
  const output = [String(data.matches.length) + " matches under " + data.root];
  let previousPath: string | undefined;
  for (const raw of data.matches) {
    const item = record(raw);
    if (!item || !knownFields(item, ["path", "line", "text", "before", "after"]) ||
        typeof item.path !== "string" || typeof item.line !== "number" ||
        typeof item.text !== "string") return undefined;
    const before = item.before === undefined ? [] : item.before;
    const after = item.after === undefined ? [] : item.after;
    if (!Array.isArray(before) || !Array.isArray(after) ||
        !before.every((x) => typeof x === "string") ||
        !after.every((x) => typeof x === "string")) return undefined;
    if (item.path !== previousPath) {
      output.push(item.path);
      previousPath = item.path;
    }
    before.forEach((text, index) => {
      output.push("  " + ((item.line as number) - before.length + index) + " | " + text);
    });
    output.push("  " + item.line + " | " + item.text);
    after.forEach((text, index) => {
      output.push("  " + ((item.line as number) + index + 1) + " | " + text);
    });
  }
  if (data.truncated) {
    output.push("truncated");
    if (typeof data.next_offset === "number") output.push("next_offset=" + data.next_offset);
  }
  return output.join("\n");
}

const LIST_FIELDS = ["project_id", "root", "entries", "truncated", "max_entries"] as const;

function listText(data: RecordValue): string | undefined {
  if (!knownFields(data, LIST_FIELDS) || typeof data.root !== "string" ||
      !Array.isArray(data.entries) || typeof data.truncated !== "boolean") return undefined;
  const lines = [data.root + " (" + data.entries.length + " entries)"];
  for (const value of data.entries) {
    const entry = record(value);
    if (!entry || !knownFields(entry, ["path", "type", "size"]) ||
        typeof entry.path !== "string" || typeof entry.type !== "string") return undefined;
    lines.push(entry.path + " [" + entry.type + "]");
  }
  if (data.truncated) lines.push("truncated; narrow the listing or increase max_entries");
  return lines.join("\n");
}

const SKILL_FIELDS = ["path", "scope", "origin", "name", "description", "sha256", "bytes", "content"] as const;

function skillText(data: RecordValue): string | undefined {
  if (!knownFields(data, SKILL_FIELDS) || typeof data.path !== "string" ||
      typeof data.content !== "string" || typeof data.scope !== "string" ||
      typeof data.origin !== "string" || typeof data.name !== "string") return undefined;
  return "Skill: " + data.name + "\nSource: " + data.path +
    "\nScope: " + data.scope + " (origin: " + data.origin + ")\n\n" + data.content;
}

const SELECT_FIELDS = [
  "selected", "changed", "project_id", "display_name", "project_root",
  "working_dir", "cwd", "sandbox_type", "agent_instructions", "context_id",
] as const;

function selectedText(data: RecordValue): string | undefined {
  if (!knownFields(data, SELECT_FIELDS) || data.selected !== true ||
      typeof data.context_id !== "string" || typeof data.project_id !== "string" ||
      typeof data.working_dir !== "string" || typeof data.cwd !== "string" ||
      typeof data.project_root !== "string" || typeof data.sandbox_type !== "string" ||
      typeof data.changed !== "boolean") return undefined;
  const lines = [
    "Selected: " + data.project_id,
    "Working directory: " + data.working_dir,
    "Project root: " + data.project_root,
    "CWD: " + data.cwd,
    "Sandbox: " + data.sandbox_type,
    "Changed: " + data.changed,
    "Context ID: " + data.context_id,
  ];
  if (data.agent_instructions === null) return [...lines, "", "Agent instructions: none"].join("\n");
  const agent = record(data.agent_instructions);
  if (!agent || !knownFields(agent, ["path", "content", "truncated", "sources"]) ||
      typeof agent.content !== "string" || !Array.isArray(agent.sources) ||
      typeof agent.truncated !== "boolean") return undefined;
  const sources: string[] = [];
  for (const value of agent.sources) {
    const source = record(value);
    if (!source || !knownFields(source, ["scope", "path", "truncated"]) ||
        typeof source.scope !== "string" || typeof source.path !== "string" ||
        typeof source.truncated !== "boolean") return undefined;
    sources.push(source.scope + ": " + source.path + (source.truncated ? " [truncated]" : ""));
  }
  lines.push("", "Agent instructions from:", ...sources, "", agent.content);
  if (agent.truncated) lines.push("[Agent instructions truncated at source]");
  return lines.join("\n");
}

function museProjectText(data: RecordValue): string | undefined {
  if (!knownFields(data, [
    "project_id", "display_name", "project_root", "working_dir", "cwd", "sandbox_type", "agent_instructions",
  ]) || typeof data.project_id !== "string" || typeof data.working_dir !== "string" ||
    typeof data.cwd !== "string") return undefined;
  const lines = [
    "Project: " + data.project_id,
    "Working directory: " + data.working_dir,
    "CWD: " + data.cwd,
  ];
  if (data.agent_instructions === null) return [...lines, "", "Agent instructions: none"].join("\n");
  const agent = record(data.agent_instructions);
  if (!agent || !knownFields(agent, ["path", "content", "truncated", "sources"]) ||
      typeof agent.content !== "string" || !Array.isArray(agent.sources) ||
      typeof agent.truncated !== "boolean") return undefined;
  const sources: string[] = [];
  for (const item of agent.sources) {
    const source = record(item);
    if (!source || !knownFields(source, ["scope", "path", "truncated"]) ||
        typeof source.scope !== "string" || typeof source.path !== "string" ||
        typeof source.truncated !== "boolean") return undefined;
    sources.push(source.scope + ": " + source.path + (source.truncated ? " [truncated]" : ""));
  }
  lines.push("", "Agent instructions from:", ...sources, "", agent.content);
  if (agent.truncated) lines.push("[Agent instructions truncated at source]");
  return lines.join("\n");
}

function batchText(data: RecordValue): string | undefined {
  if (!knownFields(data, ["results"]) || !Array.isArray(data.results)) return undefined;
  const parts: string[] = [];
  for (const raw of data.results) {
    const item = record(raw);
    if (!item || !knownFields(item, ["index", "tool", "result"]) ||
        typeof item.index !== "number" || typeof item.tool !== "string") return undefined;
    const result = record(item.result);
    if (!result) return undefined;
    const error = record(result.error);
    const payload = error ? JSON.stringify({ error: result.error })
      : item.tool === "workspace.read" ? readText(result)
      : item.tool === "workspace.search" ? searchText(result)
      : item.tool === "workspace.list" ? listText(result)
      : undefined;
    if (payload === undefined) {
      // Unknown child result: preserve all fields rather than losing information.
      parts.push("#" + item.index + " " + item.tool + "\n" + JSON.stringify(result));
    } else {
      parts.push("#" + item.index + " " + item.tool + "\n" + payload);
    }
  }
  return parts.length ? parts.join("\n\n") : "No batch results";
}

// Explicit text-only tools without an outputSchema. Keep all metadata in a
// compact JSON header and emit large text fields verbatim, exactly once.
const RAW_TEXT_FIELDS: Record<string, readonly string[]> = {
  "shell.run": ["stdout", "stderr"],
  "shell.status": ["stdout", "stderr", "stdout_delta", "stderr_delta"],
  "git.diff": ["diff"],
  "git.show": ["output"],
  "workspace.patch": ["diff"],
  "browser.snapshot": ["snapshot"],
  "browser.dom": ["text", "html"],
};
const SINGLE_JSON_TOOLS = new Set([
  "git.inspect", "git.status", "git.log", "git.commit", "git.push",
  "browser.tabs", "browser.status", "project.inspect", "skills.list",
]);

// Only omit diffs when the successful operation echoed caller-supplied edits.
// Mixed/targeted edits, adjusted unified hunks, previews and incomplete diffs
// keep the original evidence. Compare parsed hunks including positions and lines.
function patchSummary(args: RecordValue, data: RecordValue): RecordValue | undefined {
  if (args.include_diff === true || args.dry_run === true ||
      data.applied !== true || data.dry_run !== false || data.truncated !== false ||
      typeof data.diff !== "string" || !Array.isArray(args.patches) || !args.patches.length ||
      !Array.isArray(data.files) || !Array.isArray(data.conflicts) || data.conflicts.length ||
      !Array.isArray(data.changed_files) || Object.hasOwn(data, "diff_included")) return undefined;
  const patches = args.patches.map(record);
  const replacements = patches.every(p => p && typeof p.replacement === "string");
  const unified = patches.every(p => p && typeof p.unified_diff === "string");
  if (!replacements && !unified) return undefined;
  try {
    const actual = data.diff ? parsePatch(data.diff) : [];
    if (actual.length !== data.files.length) return undefined;
    if (unified) {
      const requested = patches.flatMap(p => parsePatch(p!.unified_diff as string));
      const signature = (p: typeof actual[number]) => JSON.stringify([p.oldFileName, p.newFileName, p.hunks]);
      if (requested.length !== actual.length ||
          requested.some((p, i) => signature(p) !== signature(actual[i]))) return undefined;
    }
    const files = data.files.map((value, index) => {
      const file = record(value);
      if (!file || typeof file.path !== "string" || file.mode !== (replacements ? "replacement" : "unified_diff") ||
          Object.hasOwn(file, "added_lines") || Object.hasOwn(file, "removed_lines")) throw new Error("Unrecognized patch result");
      const part = actual[index];
      if (![part.oldFileName, part.newFileName].includes("a/" + file.path) &&
          ![part.oldFileName, part.newFileName].includes("b/" + file.path)) throw new Error("Patch path mismatch");
      const lines = part.hunks.flatMap(h => h.lines);
      return { ...file, added_lines: lines.filter(line => line.startsWith("+")).length,
        removed_lines: lines.filter(line => line.startsWith("-")).length };
    });
    const { diff: _diff, ...metadata } = data;
    return { ...metadata, files, diff_included: false };
  } catch {
    return undefined;
  }
}

// Lossless JSON rows: keep flags explicit and place the diff stat before the
// potentially long file list. Preserve unfamiliar shapes without projection.
function compactGitInspect(data: RecordValue): string {
  const { files, ...metadata } = data;
  if (!Array.isArray(files) || Object.hasOwn(data, "file_columns")) return JSON.stringify(data);
  const rows = files.map(record);
  if (rows.some(row => !row || !knownFields(row, ["status", "path", "staged", "unstaged"]) ||
      typeof row.status !== "string" || typeof row.path !== "string" ||
      typeof row.staged !== "boolean" || typeof row.unstaged !== "boolean")) return JSON.stringify(data);
  return JSON.stringify({ ...metadata, file_columns: ["status", "path", "staged", "unstaged"],
    files: rows.map(row => [row!.status, row!.path, row!.staged, row!.unstaged]) });
}

// Keep the JSON Shell contract, including exit status, job state and any
// timeout error. Only remove an exact command echo; never alter approval
// requests, redacted commands, partial output or the isError flag.
function compactShellEcho(args: RecordValue, result: Result): Result {
  if (result.structuredContent !== undefined || result.content?.length !== 1 ||
      typeof result.content[0].text !== "string" || typeof args.command !== "string") return result;
  try {
    const data = record(JSON.parse(result.content[0].text));
    if (!data || data.command !== args.command) return result;
    const completed = !result.isError && !Object.hasOwn(data, "error") &&
      data.timed_out === false && (typeof data.exit_code === "number" || data.exit_code === null) &&
      typeof data.stdout === "string" && typeof data.stderr === "string";
    const started = !result.isError && !Object.hasOwn(data, "error") &&
      data.async === true && data.status === "running" && typeof data.job_id === "string";
    const timeout = result.isError === true && data.timed_out === true &&
      record(data.error)?.code === "COMMAND_TIMEOUT";
    if (!completed && !started && !timeout) return result;
    delete data.command;
    const projected = { ...result, content: [{ ...result.content[0], text: JSON.stringify(data) }] };
    return Buffer.byteLength(JSON.stringify(projected)) < Buffer.byteLength(JSON.stringify(result)) ? projected : result;
  } catch { return result; }
}

// ChatGPT keeps structuredContent for Code Mode and the standard bounded
// JSON fallback. The same conservative receipt rules as Cloudflare apply.
function compactStructuredPatch(args: RecordValue, result: Result): Result {
  if (result.isError || result.content?.length !== 1 ||
      typeof result.content[0].text !== "string") return result;
  const data = record(result.structuredContent);
  if (!data || Object.hasOwn(data, "error") ||
      ![JSON.stringify(data), JSON.stringify(data, null, 2), structuredTextFallback(data)].includes(result.content[0].text)) return result;
  const summary = patchSummary(args, data);
  if (!summary) return result;
  const projected = { ...result, structuredContent: summary,
    content: [{ ...result.content[0], text: structuredTextFallback(summary) }] };
  return Buffer.byteLength(JSON.stringify(projected)) < Buffer.byteLength(JSON.stringify(result)) ? projected : result;
}

function cloudflareText(name: string, args: RecordValue, result: Result): string | undefined {
  const fields = RAW_TEXT_FIELDS[name];
  if (!fields && !SINGLE_JSON_TOOLS.has(name)) return undefined;
  if (result.content?.length !== 1 || typeof result.content[0].text !== "string") return undefined;
  const originalText = result.content[0].text;
  let data = record(result.structuredContent);
  if (data) {
    // Do not discard extra content when it is not a known serialization of data.
    if (![JSON.stringify(data), JSON.stringify(data, null, 2), structuredTextFallback(data)].includes(originalText)) return undefined;
  } else if (name === "shell.run" && result.structuredContent === undefined) {
    try { data = record(JSON.parse(originalText)); } catch { return undefined; }
  }
  if (!data || "error" in data) return undefined;
  if (name === "git.inspect") return compactGitInspect(data);
  if (!fields) return JSON.stringify(data);
  if (name === "workspace.patch") {
    const summary = patchSummary(args, data);
    if (summary) return JSON.stringify(summary);
  }

  const metadata = { ...data };
  // Echoing the exact command adds no information; keep a changed/redacted command.
  if (name === "shell.run" && typeof args.command === "string" && metadata.command === args.command) delete metadata.command;
  const output: string[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(metadata, field)) continue;
    const value = metadata[field];
    if (typeof value !== "string") continue;
    if (Object.hasOwn(metadata, field + "_bytes")) return undefined;
    delete metadata[field];
    // Keep even empty output fields explicit in the header.
    metadata[field + "_bytes"] = Buffer.byteLength(value);
    if (value) output.push(field + ":\n" + value);
  }
  return [JSON.stringify(metadata), ...output].join("\n\n");
}

/**
 * Presentation-only projection after authorization and tool execution.
 * Unknown shapes, failures, and binary/media results always pass through.
 */
export function adaptMcpToolResult(
  profile: ClientToolProfile, name: string,
  args: Record<string, unknown>, result: Result
): Result {
  if (!Array.isArray(result.content) ||
      result.content.some((item) => item.type !== "text")) return result;
  if (!knownFields(result as RecordValue, ["structuredContent", "content", "isError"])) return result;
  if (profile === "chatgpt") {
    if (name === "workspace.patch") return compactStructuredPatch(args, result);
    if (name === "shell.run") return compactShellEcho(args, result);
    return result;
  }
  if (result.isError) return profile === "cloudflare" && name === "shell.run" ? compactShellEcho(args, result) : result;
  if (profile === "cloudflare") {
    const compact = cloudflareText(name, args, result);
    if (compact !== undefined) {
      const projected = textOnly(compact);
      // Never make an already compact result bigger on the wire.
      if (Buffer.byteLength(JSON.stringify(projected)) < Buffer.byteLength(JSON.stringify(result))) return projected;
    }
  }
  const data = record(result.structuredContent);
  if (!data || "error" in data) return result;

  const formatted = name === "workspace.read" ? readText(data)
    : name === "workspace.search" ? searchText(data)
    : name === "workspace.list" ? listText(data)
    : name === "skills.read" ? skillText(data)
    : name === "project.select" && profile === "cloudflare" ? selectedText(data)
    : name === "project.open" && profile === "muse" ? museProjectText(data)
    : name === "workspace.batch" && args.detail !== "full" ? batchText(data)
    : undefined;
  return formatted === undefined ? result : textOnly(formatted);
}
