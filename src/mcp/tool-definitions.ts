import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { isToolFeatureEnabled } from "../features.js";
import { buildDevToolDefinitions } from "./dev-tool-definitions.js";
import { buildBrowserToolDefinitions } from "./browser-tool-definitions.js";
import { buildComputerToolDefinitions } from "./computer-tool-definitions.js";
import { buildMobileToolDefinitions } from "./mobile-tool-definitions.js";
import { buildTodoToolDefinitions } from "./todo-tool-definitions.js";
import { buildFeedbackToolDefinitions } from "./feedback-tool-definitions.js";
import { buildRepoActionToolDefinitions } from "./repo-action-tool-definitions.js";

export const TOOL_SCHEMA_VERSION = "2026-12-21.1";
export const CLOUDFLARE_TOOL_SCHEMA_VERSION = "2026-12-21.1";
export const MUSE_TOOL_SCHEMA_VERSION = "2026-12-21.1";
export type ClientToolProfile = "chatgpt" | "cloudflare" | "muse";

// External clients opt into each tool explicitly. Adding a handler to ChatGPT
// must never publish it through Cloudflare Access or Muse by accident.
const EXTERNAL_SHARED_TOOLS = new Set([
  "project.list", "skills.list", "skills.read",
  "todo.projects", "todo.list", "todo.get", "todo.create", "todo.update",
  "todo.decompose", "todo.set_completed", "todo.move", "todo.delete",
  "workspace.batch", "project.inspect", "workspace.read", "workspace.list",
  "workspace.search", "workspace.patch",
  "git.inspect", "git.status", "git.log", "git.show", "git.diff", "git.commit", "git.push",
  "repo.action.list", "repo.action.read", "repo.action.write",
  "browser.interact", "browser.status", "browser.start",
  "browser.stop", "browser.tabs", "browser.tab.open", "browser.tab.use",
  "browser.tab.close", "browser.dom", "browser.snapshot", "browser.click",
  "browser.type", "browser.wait", "browser.eval", "browser.press",
  "browser.reload", "browser.back", "browser.forward", "browser.screenshot", "browser.open",
  "browser.batch", "browser.recover",
  "computer.status", "computer.list_apps", "computer.list_windows", "computer.get_window_state",
  "computer.screenshot", "computer.activate_window", "computer.launch_app", "computer.click",
  "computer.drag", "computer.scroll", "computer.type", "computer.press_key", "computer.hotkey",
  "mobile.status", "mobile.list_devices", "mobile.screenshot", "mobile.snapshot",
  "mobile.current_app", "mobile.logs", "mobile.stop_app", "mobile.restart_app",
  "mobile.boot", "mobile.launch_app", "mobile.open_url", "mobile.tap",
  "mobile.tap_element", "mobile.type", "mobile.swipe", "mobile.press",
  "mobile.wait", "mobile.batch",
  "shell.run", "shell.status", "shell.cancel",
  "image.read", "artifact.read", "tool.usage", "tool.schema",
  "feedback.report", "feedback.list", "feedback.update",
]);
const CLOUDFLARE_ADDITIONAL_TOOLS = new Set([
  "project.select", "project.current", "project.reload",
]);
const MUSE_ADDITIONAL_TOOLS = new Set(["project.open"]);

export function isClientToolEnabled(profile: ClientToolProfile, name: string): boolean {
  if (!isToolFeatureEnabled(name)) return false;
  if (profile === "chatgpt") return name !== "project.open";
  return EXTERNAL_SHARED_TOOLS.has(name) ||
    (profile === "cloudflare" ? CLOUDFLARE_ADDITIONAL_TOOLS.has(name) : MUSE_ADDITIONAL_TOOLS.has(name));
}

export function isCloudflareToolEnabled(name: string): boolean {
  return isClientToolEnabled("cloudflare", name);
}

const CLOUDFLARE_CONTEXT_FREE_TOOLS = new Set([
  "project.list", "project.select", "project.reload", "skills.read",
  "tool.usage", "tool.schema", "todo.projects", "todo.list", "todo.get",
  "feedback.report", "feedback.list", "feedback.update",
]);

export function isCloudflareContextRequired(name: string): boolean {
  return isCloudflareToolEnabled(name) && !CLOUDFLARE_CONTEXT_FREE_TOOLS.has(name);
}

const EXPLICIT_PROJECT_SCOPE_TOOLS = new Set([
  "skills.list",
  "project.inspect",
  "workspace.batch",
  "workspace.read",
  "workspace.list",
  "workspace.search",
  "workspace.patch",
  "git.inspect",
  "git.status",
  "git.log",
  "git.show",
  "git.diff",
  "git.commit",
  "git.push",
  "repo.action.list",
  "repo.action.read",
  "repo.action.write",
  "shell.run",
  "image.read",
  "artifact.link",
  "artifact.read",
  "artifact.receive",
  "computer.status", "computer.list_apps", "computer.list_windows", "computer.get_window_state",
  "computer.screenshot", "computer.activate_window", "computer.launch_app", "computer.click",
  "computer.drag", "computer.scroll", "computer.type", "computer.press_key", "computer.hotkey",
  "mobile.screenshot",
  "mobile.snapshot",
  "mobile.current_app",
  "mobile.logs",
  "mobile.stop_app",
  "mobile.restart_app",
  "mobile.boot",
  "mobile.launch_app",
  "mobile.open_url",
  "mobile.tap",
  "mobile.tap_element",
  "mobile.type",
  "mobile.swipe",
  "mobile.press",
  "mobile.wait",
  "mobile.batch",
]);

export function supportsExplicitProjectScope(name: string): boolean {
  return EXPLICIT_PROJECT_SCOPE_TOOLS.has(name) || name.startsWith("browser.");
}

export function isMuseToolEnabled(name: string): boolean {
  return isClientToolEnabled("muse", name);
}

export function isMuseProjectScopedTool(name: string): boolean {
  return supportsExplicitProjectScope(name) || name.startsWith("browser.") ||
    name.startsWith("computer.") || name.startsWith("mobile.") || name === "shell.status" || name === "shell.cancel";
}

function addExplicitProjectScope<T extends { name: string; inputSchema: Record<string, any> }>(tool: T): T {
  if (!supportsExplicitProjectScope(tool.name)) return tool;
  const properties = tool.inputSchema.properties ?? {};
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...properties,
        project_id: {
          type: "string",
          description: "Optional explicit project scope for this call. ChatGPT Scheduled Tasks must pass project_id on every project-scoped call instead of relying on project.select.",
        },
        working_dir: {
          type: "string",
          description: "Optional project-relative working directory used with project_id. Must resolve inside the project root.",
        },
      },
    },
  };
}

type ToolDraft = { name: string; description: string; inputSchema: Record<string, any>; outputSchema?: Record<string, any>; annotations?: Record<string, any>; _meta?: Record<string, unknown> };

// Only presentation text changes. Keep every schema constraint, annotation and tool
// name intact; the authenticated dispatcher still validates the original contract.
const CLOUDFLARE_DESCRIPTIONS: Record<string, string> = {
  "skills.list": "List skills by name/description, scope and path. Read relevant skills only; detail=full adds metadata.",
  "shell.run": "Run builds, tests, deploys or unsupported commands. Prefer typed workspace/git/browser/mobile/computer tools and workspace.patch for edits. Use async=true for uncertain or >30s commands; poll shell.status with wait_ms=30000 and output=none. Reuse cursors for output; avoid sleep/ps polling.",
  "shell.status": "Poll a managed job. Use wait_ms=30000, output=none for completion; reuse cursor for new output.",
  "image.read": "Inspect inline project images. Default preview; metadata returns no image. If too large, create a smaller preview. Use artifact.read only for needed bytes. Temporary paths expire.",
  "artifact.read": "Embed a scoped project file as base64 (up to 6 MiB). Avoid for model-only image or text inspection; use image.read or workspace.read.",
  "mobile.screenshot": "Inspect device screenshots inline. Saved paths expire after 24h; preserve needed files.",
  "computer.get_window_state": "Read window tree, snapshot_id and screenshot. element_token=snapshot_id:row requires fresh state. Do not inspect passwords, OTPs or secrets. Images expire after 24h; preserve needed files.",
  "computer.screenshot": "Capture a window-local image using verified pid/window_id. May contain private data. Saved path expires after 24h; preserve needed files.",
  "git.commit": "Commit only the reviewed staged snapshot. Requires expected_head and expected_staged_fingerprint from git.status/inspect. Rejects stale or changed state; never stages, amends or bypasses hooks.",
  "git.push": "Push current HEAD to its configured upstream, verifying remote HEAD. Requires expected_head; rejects behind/diverged or detached state. Never force-pushes or deletes refs.",
  "workspace.batch": "Group 2+ independent reads/searches/listings (1-20), with a shared budget. Compact by default; detail=full preserves original results. Oversized reads may be retried with smaller paginated limits.",
  "workspace.patch": "Edit files with a unique old_text/new_text match, full replacement, or complete unified diff. Prefer over shell edits. Successful redundant diffs may be summarized; include_diff=true keeps the diff. Previews and targeted edits retain it.",
  "git.inspect": "Inspect branch, status, staged fingerprint, recent commits, worktrees and diff stat. Compact file rows use the stated file_columns.",
  "git.diff": "Return bounded Git diff for a project file or directory; optionally staged or stat.",
};
const CLOUDFLARE_PROPERTY_DESCRIPTIONS: Record<string, string> = {
  "Optional post-action UI condition. When supplied and observe is omitted, the wait result replaces the default screenshot; set observe=after to capture one too.": "Wait after action; replaces default screenshot unless observe=after.",
  "Optional post-action condition. When supplied and observe is omitted, the condition result replaces the default screenshot; set observe=after to capture one too.": "Wait after action; replaces default screenshot unless observe=after.",
  "Visible text, or an agent-device snapshot ref/selector on backends that support them; physical iPhone roamrunctl supports visible text only.": "Text/ref/selector; physical iPhone supports text only.",
  "Default none: return a compact action result. Choose snapshot or after only when the next decision needs a new UI tree or screenshot. Saved screenshots expire after 24 hours; preserve files needed later.": "Default none. Use snapshot/after only when needed.",
  "Optional iframe selector.": "Iframe selector.",
};
function compactCloudflareSchema(schema: Record<string, any>): Record<string, any> {
  // Recurse only through JSON Schema nodes, not arbitrary enum or const values.
  const result = { ...schema };
  if (typeof result.description === "string") {
    result.description = CLOUDFLARE_PROPERTY_DESCRIPTIONS[result.description] ?? result.description;
  }
  if (result.properties) result.properties = Object.fromEntries(
    Object.entries(result.properties).map(([name, child]) => [name, compactCloudflareSchema(child as Record<string, any>)]),
  );
  if (result.items && !Array.isArray(result.items)) result.items = compactCloudflareSchema(result.items);
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    if (Array.isArray(result[key])) result[key] = result[key].map(compactCloudflareSchema);
  }
  return result;
}

export function buildToolDefinitions(profile: ClientToolProfile = "chatgpt"): Tool[] {
  const tools: ToolDraft[] = [
    {
      name: "project.list",
      description: "List available local development projects.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "project.select",
      description:
        "Select the current project and optional project-relative working directory for all project-scoped tools in an interactive chat context. The result also returns agent_instructions composed from the global $CODEX_HOME/AGENTS.md followed by the applicable project/worktree AGENTS.md when present; apply both, with the later project/worktree instructions taking precedence when they conflict. Use working_dir for a git worktree (for example .worktree/feature-x) instead of wrapping typed tools in cd or pnpm worktree:run. The selection persists; call this again only when switching project or working directory. Do not use project.select in stateless Scheduled Tasks; pass project_id and optional working_dir on every project-scoped call instead.",
      inputSchema: {
        type: "object",
        properties: {
          project_id: {
            type: "string",
            description: "Project identifier from project.list",
          },
          working_dir: {
            type: "string",
            description: "Optional project-relative working directory. Must resolve to a real directory inside the selected project root; use this for git worktrees.",
          },
        },
        required: ["project_id"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: "project.current",
      description: "Return the currently selected project for this chat context.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "project.reload",
      description: "Reload the project registry from the configured projects.yaml without restarting the process.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "skills.list",
      description:
        "List readable Codex skill files for ChatGPT. The default summary keeps name, description, path, scope, and origin; use detail=full only when extra metadata is needed. Optional query/scope filters reduce output for follow-up discovery.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Optional project cwd/path inside a registered project. Defaults to the selected project cwd, or the server cwd.",
          },
          query: {
            type: "string",
            description: "Optional case-insensitive filter over skill name and description.",
          },
          scope: {
            type: "string",
            enum: ["project", "user", "system"],
            description: "Optional scope filter.",
          },
          detail: {
            type: "string",
            enum: ["summary", "full"],
            description: "Summary is the compact default; full includes relative_path and enabled.",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "skills.read",
      description:
        "Read SKILL.md or a text reference belonging to a Skill inside a registered project or CODEX_HOME/skills. Results include scope and origin.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute non-symlink SKILL.md or text reference path beneath an allowed Skill root. Prefer paths returned by skills.list or referenced by that Skill.",
          },
          max_bytes: {
            type: "integer",
            description: "Maximum bytes to read. Defaults to 524288.",
            minimum: 1,
            maximum: 1048576,
          },
        },
        required: ["path"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ...buildTodoToolDefinitions(),
    ...buildDevToolDefinitions(),
    ...buildRepoActionToolDefinitions(),
    ...buildBrowserToolDefinitions(),
    ...buildComputerToolDefinitions(),
    ...buildMobileToolDefinitions(),
    {
      name: "shell.run",
      description:
        "Fallback escape hatch for operations not covered by typed tools. Prefer workspace.*, git.*, browser.*, computer.*, mobile.*, and todo.* when they support the task. Use git.inspect/status/diff/log/show for read-only Git inspection, git.commit for committing the verified staged snapshot, and git.push for publishing the verified current HEAD. Reserve shell.run for Git writes not covered by typed tools or unsupported compound operations. For file edits, prefer workspace.patch over Python/Node/Ruby heredocs or text-replacement scripts. If work is in a git worktree, select it once with project.select working_dir in interactive chats, or pass project_id + working_dir directly in stateless Scheduled Tasks. Use shell.run for builds, tests, deploys, installs, custom scripts, or unsupported operations. For any command likely to exceed about 30 seconds, use async=true. For normal completion polling call shell.status with wait_ms=30000 and output=none; when output matters, reuse cursor. Do not create repeated sleep + ps polling commands.",
      inputSchema: {
        type: "object",
        properties: {
          command: {
            type: "string",
            description: "Shell command executed via bash -lc in the selected project sandbox.",
          },
          timeout_seconds: {
            type: "integer",
            description:
              "Command timeout in seconds (default: project default, max: project max). Synchronous runs above 240 seconds are rejected to leave margin below the plugin request deadline; use async=true instead. For long async jobs, omit this field so the job runs until completion or cancellation.",
            minimum: 1,
            maximum: 300,
          },
          purpose: {
            type: "string",
            description: "Short explanation of why this command is being run.",
          },
          credential_scope: {
            type: "string",
            enum: ["bitwarden"],
            description:
              "Inject the Bitwarden Secrets Manager access token from macOS Keychain into this command only. Separate approval is required by default. A host-authorized project with credential_approval_mode=project_policy follows its ordinary shell risk policy instead; Muse still cannot use credentialed shell commands. Prefer host-pinned credentialed read Repository Actions or deployment actions where applicable. The token is redacted from command output.",
          },
          async: {
            type: "boolean",
            description:
              "Run as a managed background job and return job_id and pid immediately. MUST be true for commands that may exceed about 30 seconds or whose duration is uncertain. Omit timeout_seconds for long-running work, then poll shell.status with the returned job_id.",
          },
          long_running: {
            type: "boolean",
            description: "For async jobs only. Explicitly disable the timeout even when timeout_seconds is supplied.",
          },
        },
        required: ["command"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    {
      name: "shell.status",
      description: "Return background-job status and optional bounded output. For normal completion polling, use wait_ms=30000 and output=none so one call long-polls instead of repeatedly checking. If output matters, reuse the returned cursor so later polls receive only new stdout/stderr; increase max_bytes only when needed.",
      inputSchema: {
        type: "object",
        properties: {
          max_bytes: { type: "integer", minimum: 4, maximum: 262144, description: "Combined output byte budget; defaults to 16384. Continue with cursor when has_more is true." },
          output: { type: "string", enum: ["all", "none", "tail"], description: "all returns bounded cursor output (default); none returns status only and is preferred for completion polling; tail returns retained output tail." },
          job_id: {
            type: "string",
            description: "The job ID returned by shell.run with async=true.",
          },
          cursor: {
            type: "string",
            description: "Opaque output cursor returned by the previous shell.status call. Omit on the first call.",
          },
          wait_ms: {
            type: "integer",
            minimum: 0,
            maximum: 30000,
            description: "Wait up to this many milliseconds for new output or a status change before returning.",
          },
        },
        required: ["job_id"],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "shell.cancel",
      description: "Cancel a running background job.",
      inputSchema: {
        type: "object",
        properties: {
          job_id: {
            type: "string",
            description: "The managed job ID to cancel.",
          },
          pid: {
            type: "integer",
            minimum: 1,
            description: "PID returned by shell.run. Only PIDs belonging to active managed jobs can be canceled.",
          },
        },
        anyOf: [{ required: ["job_id"] }, { required: ["pid"] }],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    {
      name: "shell.approve",
      description:
        "Approve and immediately execute a pending shell command request. Use the approval_request_id from a previous APPROVAL_REQUIRED response.",
      inputSchema: {
        type: "object",
        properties: {
          approval_request_id: {
            type: "string",
            description: "The approval request ID to approve and execute.",
          },
        },
        required: ["approval_request_id"],
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "shell.reject",
      description: "Reject a pending shell command request.",
      inputSchema: {
        type: "object",
        properties: {
          approval_request_id: {
            type: "string",
            description: "The approval request ID to reject.",
          },
        },
        required: ["approval_request_id"],
      },
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    {
      name: "shell.pending",
      description: "List all pending approval requests.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "image.read",
      description:
        "Preferred first path for model-only inspection of an image in the selected project. Use this directly whenever the model needs to view, understand, compare, or verify an image and the user did not ask to receive the file. The default preview mode keeps normal images lightweight by downscaling when needed. Do not materialize preemptively: first try image.read. If preview generation is unavailable or the client cannot expose inline ImageContent reliably, artifact.link/resource materialization is a fallback only when the file fits the tunnel-safe materialization limit; use purpose=preview for model-only inspection. Temporary artifact paths expire; preserve files needed for future work. If IMAGE_TOO_LARGE is returned, create or request a smaller local preview instead of sending the oversized original through the Secure Tunnel. Returns inline MCP ImageContent plus metadata and does not create a user-visible chat attachment. If the user asks to receive, send, show, display, or attach the image in chat, call artifact.link with the same path when it fits the tunnel-safe limit; use artifact.read only as a compatibility fallback when an embedded resource is explicitly needed. Path must stay inside the project root.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Project-relative image path, or an absolute path inside the selected project root.",
          },
          mode: {
            type: "string",
            enum: ["preview", "full", "metadata"],
            description: "Inline image return mode. preview is the default and downscales large images to avoid oversized tool results.",
          },
          max_preview_edge: {
            type: "number",
            minimum: 240,
            maximum: 2000,
            description: "Maximum width or height for preview mode. Defaults to 900.",
          },
        },
        required: ["path"],
      },
      // Intentionally omit outputSchema here. As observed with the current ChatGPT
      // connector bridge, declaring outputSchema causes image.read to be normalized
      // to structuredContent only, dropping MCP ImageContent from the model-facing
      // tool result. Image-bearing tools such as mobile.screenshot work through the
      // untyped CallToolResult path and preserve content_items, including images.
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "artifact.link",
      description:
        "User-facing file delivery: return a local project file as an MCP resource_link without embedding file bytes in the tool result. Use this when the user asks to receive, download, send, show, display, or attach a generated file or screenshot in chat. Resource materialization is limited to 6 MiB raw file size so the later resources/read response remains below the Secure Tunnel payload limit. For model-only project-image inspection, call image.read first instead of materializing preemptively. artifact.link/resource materialization is a fallback for preview_unavailable or client-side inline-image transport failures only when the file fits that limit; use purpose=preview for model-only inspection. Default delivery preserves temporary files in shared/. The files in .local-dev-mcp/artifacts/tmp/ expire; move or copy needed files to persistent project paths. For model-only text inspection use workspace.read. The client can fetch the original later through resources/read when needed, keeping large base64 payloads out of normal tool-call history.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path, or an absolute path inside the selected project root." },
          purpose: { type: "string", enum: ["delivery", "preview"], description: "Default delivery: preserve temporary artifacts for later user retrieval. Use preview for model-only inspection; the source still expires." },
        },
        required: ["path"],
      },
      outputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string" },
          path: { type: "string" },
          filename: { type: "string" },
          mime_type: { type: "string" },
          size_bytes: { type: "number" },
          temporary: { type: "boolean" },
          expires_at: { type: ["string", "null"] },
          transport: { type: "string" },
          uri: { type: "string" },
        },
        required: ["project_id", "path", "filename", "mime_type", "size_bytes", "transport", "uri", "temporary", "expires_at"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "artifact.read",
      description:
        "Compatibility fallback that embeds a local project file directly in the MCP tool result as base64. Do not use this for model-only image inspection; call image.read directly. Avoid this for normal send/show/display/attach requests because embedded bytes remain in tool-call history; prefer artifact.link. Use only when the client cannot consume resource links or an embedded resource is explicitly required. Limited to 6 MiB raw file size per call so base64 plus MCP framing stays below the Secure Tunnel response limit.",
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "Project-relative file path, or an absolute path inside the selected project root." },
          max_bytes: { type: "integer", description: "Maximum raw file size to embed. Defaults to and is capped at 6291456 bytes (6 MiB) to stay below the Secure Tunnel response limit after base64 encoding.", minimum: 1, maximum: 6291456 },
        },
        required: ["path"],
      },
      outputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string" },
          path: { type: "string" },
          filename: { type: "string" },
          mime_type: { type: "string" },
          size_bytes: { type: "number" },
          sha256: { type: "string" },
          transport: { type: "string" },
          encoding: { type: "string" },
          uri: { type: "string" },
          temporary: { type: "boolean" },
          expires_at: { type: ["string", "null"] },
        },
        required: ["project_id", "path", "filename", "mime_type", "size_bytes", "sha256", "transport", "encoding", "uri", "temporary", "expires_at"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "artifact.receive",
      description:
        "Receive a user-attached ChatGPT file into the selected project in one MCP call. ChatGPT supplies the top-level file input through openai/fileParams as a temporary authorized file reference. Do not ask the user to provide download_url or file_id manually. The server streams the file, validates redirects and destination paths, computes SHA-256, and never logs the temporary download URL. Default uploads expire after 7 days. Specify a persistent destination for files needed in future work, or move/copy them before expiration.",
      _meta: {
        "openai/fileParams": ["file"],
      },
      inputSchema: {
        type: "object",
        properties: {
          file: {
            type: "object",
            properties: {
              download_url: { type: "string", format: "uri" },
              file_id: { type: "string" },
              mime_type: { type: "string" },
              file_name: { type: "string" },
            },
            required: ["download_url", "file_id"],
            additionalProperties: false,
          },
          destination: {
            type: "string",
            description: "Optional project-relative destination. If omitted, a unique temporary file is created under .local-dev-mcp/artifacts/tmp/uploads/ (expires after 7 days). Specify a persistent project path for files needed later. Existing files are never overwritten.",
          },
          max_bytes: {
            type: "integer",
            description: "Optional receive limit for this call. Defaults to LOCAL_DEV_MCP_ARTIFACT_RECEIVE_MAX_BYTES or 536870912 bytes (512 MiB), capped at 512 MiB.",
            minimum: 1,
            maximum: 536870912,
          },
        },
        required: ["file"],
      },
      outputSchema: {
        type: "object",
        properties: {
          project_id: { type: "string" },
          path: { type: "string" },
          filename: { type: "string" },
          file_id: { type: "string" },
          mime_type: { type: "string" },
          size_bytes: { type: "number" },
          sha256: { type: "string" },
          source: { type: "string" },
          temporary: { type: "boolean" },
          expires_at: { type: ["string", "null"] },
        },
        required: ["project_id", "path", "filename", "file_id", "mime_type", "size_bytes", "sha256", "source", "temporary", "expires_at"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    {
      name: "tool.usage",
      description: "Return aggregated MCP tool usage metrics without recording tool arguments or outputs. Defaults to a compact top-30 lifetime summary. project_id, prefix, recent_days, or limit always produce a bounded filtered summary even when detail=full is also supplied; unfiltered detail=full returns the complete aggregate.",
      inputSchema: { type: "object", properties: {
        detail: { type: "string", enum: ["summary", "full"], description: "Compact summary is the default. Unfiltered full returns the complete aggregate; any filter keeps the response bounded." },
        project_id: { type: "string", description: "Optional project filter. Supplying it keeps the response in bounded summary form." },
        prefix: { type: "string", description: "Optional tool-name prefix filter, e.g. workspace. or mobile. Supplying it keeps the response bounded." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum returned tools. Defaults to 30 and keeps the response bounded." },
        recent_days: { type: "integer", minimum: 1, maximum: 31, description: "Aggregate only the most recent UTC calendar days, including today. Daily buckets are retained for up to 31 days." },
      }, additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "tool.schema",
      description: "Return the current runtime tool schema and schema version for debugging ChatGPT tool cache.",
      inputSchema: { type: "object", properties: {
        prefix: { type: "string", description: "Filter tools by name prefix, such as browser. or workspace.read." },
        detail: { type: "string", enum: ["summary", "full"], description: "Summary returns names and descriptions; full includes input schemas (default)." },
      } },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ...buildFeedbackToolDefinitions(),
  ];
  const enabledTools = tools.filter(tool => isToolFeatureEnabled(tool.name));
  const base = enabledTools.map(addExplicitProjectScope);
  if (profile === "chatgpt") return base.map(tool => tool.name !== "workspace.patch" ? tool : {
    ...tool,
    description: tool.description + " Successful redundant diffs may be summarized with paths, hashes and line counts. Use include_diff=true for the usual diff; previews and targeted edits retain it.",
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties,
        include_diff: { type: "boolean", description: "Keep the returned diff even for redundant successful edits." },
      },
    },
  }) as Tool[];
  if (profile === "muse") {
    const scoped = base.filter((tool) => isMuseToolEnabled(tool.name)).map((tool) => {
      if (!isMuseProjectScopedTool(tool.name)) return tool;
      const requiresBrowserHandle = tool.name.startsWith("browser.") && tool.name !== "browser.start";
      return {
        ...tool,
        description: tool.description + " Muse: project_id is required for every call; working_dir is optional. No persistent selected project." +
          (requiresBrowserHandle ? " Pass the browser_context_id returned by browser.start from the same workflow and scope." : ""),
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            project_id: { type: "string", description: "Required registered project ID." },
            working_dir: { type: "string", description: "Optional project-relative directory or worktree." },
          },
          required: [...new Set([...(tool.inputSchema.required ?? []), "project_id", ...(requiresBrowserHandle ? ["browser_context_id"] : [])])],
        },
      };
    });
    return [...scoped, {
      name: "project.open",
      description: "Read project instructions and working-directory information without selecting global state. Supply project_id to each subsequent project tool call.",
      inputSchema: { type: "object", properties: {
        project_id: { type: "string", description: "Registered project ID." },
        working_dir: { type: "string", description: "Optional project-relative worktree directory." },
      }, required: ["project_id"], additionalProperties: false },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }] as Tool[];
  }
  // Cloudflare Access owns its scope through context_id, not the ChatGPT Scheduled Task
  // project_id / working_dir arguments. Start from the unmodified definitions.
  const cloudflareTools = enabledTools.filter((tool) => isCloudflareToolEnabled(tool.name)).map((tool) => {
    if (tool.name === "project.select") {
      return {
        ...tool,
        description: "Select a project/worktree and read instructions. Save context_id for scoped calls. Omit it to change scope; reuse it only to reread instructions in the same scope.",
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            context_id: { type: "string", description: "Optional work context ID for resuming the same project and working directory; omit to start a different scope." },
          },
        },
      };
    }
    if (tool.name === "feedback.report") {
      return {
        ...tool,
        inputSchema: {
          ...tool.inputSchema,
          properties: {
            ...tool.inputSchema.properties,
            context_id: { type: "string", description: "Optional selected Cloudflare Access work context. If supplied, derive the feedback project from this context." },
          },
        },
      };
    }
    if (!isCloudflareContextRequired(tool.name)) return tool;
    return {
      ...tool,
      description: CLOUDFLARE_DESCRIPTIONS[tool.name] ?? tool.description,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema.properties,
          ...(tool.name === "workspace.patch" ? { include_diff: { type: "boolean", description: "Keep the returned diff even for redundant successful edits." } } : {}),
          context_id: { type: "string", description: "ID from project.select." },
        },
        required: [...(tool.inputSchema.required ?? []), "context_id"],
      },
    };
  });
  return cloudflareTools.map(tool => ({ ...tool, description: CLOUDFLARE_DESCRIPTIONS[tool.name] ?? tool.description, inputSchema: compactCloudflareSchema(tool.inputSchema) })) as Tool[];
}

export function buildToolSchemaSnapshot(options: { prefix?: string; detail?: "summary" | "full" } = {}, profile: ClientToolProfile = "chatgpt") {
  const tools = buildToolDefinitions(profile).filter(tool => !options.prefix || tool.name.startsWith(options.prefix));
  return {
    schema_version: profile === "cloudflare" ? CLOUDFLARE_TOOL_SCHEMA_VERSION : profile === "muse" ? MUSE_TOOL_SCHEMA_VERSION : TOOL_SCHEMA_VERSION,
    generated_at: new Date().toISOString(),
    tools: options.detail === "summary" ? tools.map(tool => ({ name: tool.name, description: tool.description })) : tools,
  };
}
