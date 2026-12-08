import type { Tool } from "@modelcontextprotocol/sdk/types.js";

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WA = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
const WD = { ...WA, destructiveHint: true };
const str = { type: "string" };
const bool = { type: "boolean" };
const selector = { type: "string", minLength: 1, maxLength: 2048 };
const frame = str;
const wait = { selector, text: str, url_contains: str, title_contains: str, timeout_ms: { type: "integer", minimum: 1, maximum: 60000 } };
const observe = {
  observe: { type: "string", enum: ["none", "snapshot", "after"], description: "after=PNG" },
  wait_ms: { type: "integer", minimum: 0, maximum: 10000 },
  wait_for: { type: "object", properties: wait, additionalProperties: false },
};
const scoped = { selector, frame };
const context = { browser_context_id: { type: "string", pattern: "^b[a-f0-9]{32}$", description: "ID from browser.start." } };
const step = (action: string, properties: Record<string, object>, required: string[] = []) => ({
  type: "object", properties: { action: { const: action }, ...properties }, required: ["action", ...required], additionalProperties: false,
});
type BrowserTool = Tool & { description: string; annotations: typeof RO };
function tool(name: string, description: string, properties: Record<string, object> = {}, required: string[] = [], annotations = WA): BrowserTool {
  return { name: "browser." + name, description, inputSchema: { type: "object", properties: { ...context, ...properties }, required, additionalProperties: false }, annotations };
}

export function buildBrowserToolDefinitions(): BrowserTool[] {
  return [
    tool("status", "Inspect the owned agent-browser session and authorized profiles.", {}, [], RO),
    tool("start", "Start or resume a named profile or anonymous browser. Pass returned browser_context_id on subsequent calls; required for Muse, Scheduled Tasks and clients without a unique conversation.", { url: str, profile: { type: "string", description: "Named profile or anonymous. Defaults to existing selection or host default." } }),
    tool("stop", "Stop this session only. Preserve resumable tab URLs by default.", { preserve: bool }),
    tool("recover", "Verify and recover an uncertain owned session without replaying its last action."),
    tool("tabs", "List only tabs owned by this session.", {}, [], RO),
    tool("tab.open", "Create and select a new owned tab.", { url: str }),
    tool("tab.use", "Select an owned target.", { target_id: str }, ["target_id"]),
    tool("tab.close", "Close an owned target.", { target_id: str }, ["target_id"], WD),
    tool("snapshot", "Read a bounded accessibility snapshot with fresh @eN references. Use interactive=false for noninteractive content.", { ...scoped, interactive: bool, query: str, offset: { type: "integer", minimum: 0 }, max_bytes: { type: "integer", minimum: 1, maximum: 32768 } }, [], RO),
    tool("dom", "Read text or HTML from a unique element.", { ...scoped, mode: { type: "string", enum: ["text", "html", "both"] }, max_bytes: { type: "integer", minimum: 1, maximum: 65536 } }, [], RO),
    tool("click", "Click a fresh reference or unique CSS selector; defaults to snapshot.", { ...scoped, ...observe }, ["selector"]),
    tool("type", "Fill a fresh reference or unique CSS selector; defaults to no observation.", { ...scoped, text: str, submit: bool, ...observe }, ["selector", "text"]),
    tool("press", "Press a key, optionally after focusing a unique element.", { ...scoped, key: str, ...observe }, ["key"]),
    tool("interact", "Hover, select, check, uncheck, drag or upload project files by reference or unique CSS selector.", { ...scoped, action: { type: "string", enum: ["hover", "select", "check", "uncheck", "drag", "upload"] }, value: str, target_selector: str, files: { type: "array", items: str, maxItems: 20 }, ...observe }, ["action", "selector"]),
    tool("open", "Navigate to an HTTP(S) URL; defaults to snapshot.", { url: str, ...observe }, ["url"]),
    ...["reload", "back", "forward"].map(name => tool(name, "Navigate the owned active tab: " + name + ".", observe)),
    tool("wait", "Wait for all specified page conditions.", wait, [], RO),
    tool("eval", "Evaluate page JavaScript only when typed actions are insufficient. Requires unsafe=true.", { expression: str, unsafe: { const: true } }, ["expression", "unsafe"]),
    tool("screenshot", "Capture the owned active tab as PNG.", {}, [], RO),
    tool("batch", "Execute 1-32 typed steps sequentially under one session lock. Stop at first failure; never replay completed steps.", { steps: { type: "array", minItems: 1, maxItems: 32, items: { oneOf: [
      step("snapshot", { ...scoped, interactive: bool }),
      step("click", scoped, ["selector"]),
      step("type", { ...scoped, text: str, submit: bool }, ["selector", "text"]),
      step("press", { ...scoped, key: str }, ["key"]),
      step("open", { url: str }, ["url"]),
      step("wait", wait),
    ] } } }, ["steps"]),
  ];
}
