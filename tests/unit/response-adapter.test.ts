import { describe, expect, it } from "vitest";
import { createTwoFilesPatch } from "diff";
import { adaptMcpToolResult } from "../../src/mcp/response-adapter.js";
import { limitMcpToolResponse } from "../../src/mcp/server.js";

function canonical(data: Record<string, unknown>) {
  return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

const sampleRead = {
  project_id: "diary", path: "README.md", absolute_path: "/tmp/diary/README.md",
  start_line: 1, end_line: 3, total_lines: 3, has_more: false, truncated: false,
  next_start_line: null, next_start_column: 0,
  returned_bytes: 14, size_bytes: 14, sha256: "deadbeef",
  lines: [
    { line: 1, text: "# 日記" },
    { line: 2, text: "" },
    { line: 3, text: "  indented: 👋" },
  ],
};

describe("Claude MCP response adapter", () => {
  it("sends file text once, with exact lines and no duplicated JSON metadata", () => {
    const original = canonical(sampleRead);
    const result = adaptMcpToolResult("cloudflare", "workspace.read", { path: "README.md" }, original);
    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content![0].text).toBe(
      "README.md (lines 1-3 / 3)\n1 | # 日記\n2 | \n3 |   indented: 👋"
    );
    expect(result.content![0].text).not.toContain("sha256");
    expect(adaptMcpToolResult("chatgpt", "workspace.read", {}, original)).toBe(original);
  });

  it("preserves a Unicode long-line continuation at the exact UTF-16 column", () => {
    const incomplete = {
      ...sampleRead, total_lines: 8, end_line: 2, truncated: true, has_more: true,
      next_start_line: 2, next_start_column: 207,
      lines: [{ line: 2, text: "日本語🙂の途中" }],
    };
    const result = adaptMcpToolResult("cloudflare", "workspace.read", {}, canonical(incomplete));
    const text = result.content![0].text!;
    expect(text).toContain("2 | 日本語🙂の途中");
    expect(text).toContain("truncated");
    expect(text).toContain("next: start_line=2 start_column=207");
  });

  it("renders search context and pagination with real line numbers", () => {
    const data = {
      project_id: "diary", query: "needle", root: "src",
      matches: [{ path: "src/日本 語.ts", line: 7, text: "needle",
        before: ["before A", "before B"], after: ["after A", "after B"] }],
      truncated: true, max_results: 1, offset: 3, next_offset: 4,
      line_preview_max_bytes: 4096, context_preview_max_bytes: 2048,
    };
    const result = adaptMcpToolResult("cloudflare", "workspace.search", {}, canonical(data));
    expect(result.structuredContent).toBeUndefined();
    expect(result.content![0].text).toContain(
      "src/日本 語.ts\n  5 | before A\n  6 | before B\n  7 | needle\n  8 | after A\n  9 | after B"
    );
    expect(result.content![0].text).toContain("next_offset=4");
  });

  it("lists paths and types and identifies truncated directory listings", () => {
    const data = { project_id: "diary", root: "src",
      entries: [{ path: "src/日本 語.ts", type: "file", size: 2048 },
        { path: "src/assets", type: "directory" }],
      truncated: true, max_entries: 2 };
    const result = adaptMcpToolResult("cloudflare", "workspace.list", {}, canonical(data));
    expect(result.structuredContent).toBeUndefined();
    expect(result.content![0].text).toContain("src/日本 語.ts [file]");
    expect(result.content![0].text).toContain("src/assets [directory]");
    expect(result.content![0].text).toContain("truncated;");
    expect(result.content![0].text).not.toContain("2048");
  });

  it("keeps mixed batch results, indices, errors and the full-data escape hatch", () => {
    const data = { results: [
      { index: 0, tool: "workspace.read", result: sampleRead },
      { index: 1, tool: "workspace.search", result: {
        root: ".", matches: [], truncated: false, max_results: 10, offset: 0,
        next_offset: null } },
      { index: 2, tool: "workspace.list", result: {
        error: { code: "BATCH_OUTPUT_LIMIT", message: "Read this item separately." } } },
    ] };
    const compact = adaptMcpToolResult("cloudflare", "workspace.batch", {}, canonical(data));
    expect(compact.structuredContent).toBeUndefined();
    const text = compact.content![0].text!;
    expect(text.indexOf("#0 workspace.read")).toBeLessThan(text.indexOf("#1 workspace.search"));
    expect(text.indexOf("#1 workspace.search")).toBeLessThan(text.indexOf("#2 workspace.list"));
    expect(text).toContain("BATCH_OUTPUT_LIMIT");
    const full = canonical(data);
    expect(adaptMcpToolResult("cloudflare", "workspace.batch", { detail: "full" }, full)).toBe(full);
  });

  it("sends the complete Skill content with provenance, not a JSON preview", () => {
    const source = "---\nname: hello\n---\n\n# 日本語 Skill\n" + "x".repeat(12000);
    const data = { path: "/workspace/.agents/skills/hello/SKILL.md", scope: "project",
      origin: "project", name: "hello", description: "test", sha256: "digest",
      bytes: Buffer.byteLength(source), content: source };
    const result = adaptMcpToolResult("cloudflare", "skills.read", {}, canonical(data));
    expect(result.structuredContent).toBeUndefined();
    expect(result.content![0].text).toContain("Source: /workspace/.agents/skills/hello/SKILL.md");
    expect(result.content![0].text!.endsWith(source)).toBe(true);
  });

  it("includes a reusable work handle and complete agent instructions", () => {
    const data = {
      selected: true, changed: true, project_id: "diary", display_name: "Diary",
      project_root: "/work/diary", working_dir: ".", cwd: "/work/diary",
      sandbox_type: "host", context_id: "ctx_" + "a".repeat(43),
      agent_instructions: {
        path: "/work/diary/AGENTS.md", content: "Rule 1\n\nRule 2\n",
        truncated: false, sources: [{ scope: "global", path: "/home/AGENTS.md", truncated: false },
          { scope: "project", path: "/work/diary/AGENTS.md", truncated: false }],
      },
    };
    const result = adaptMcpToolResult("cloudflare", "project.select", {}, canonical(data));
    expect(result.structuredContent).toBeUndefined();
    expect(result.content![0].text).toContain(data.context_id);
    expect(result.content![0].text).toContain("Rule 1\n\nRule 2\n");
    expect(result.content![0].text).toContain("project: /work/diary/AGENTS.md");
  });

  it("passes through errors, unknown shapes and media unchanged", () => {
    const error = { ...canonical({ error: { code: "CONTEXT_NOT_FOUND", message: "missing" } }), isError: true };
    expect(adaptMcpToolResult("cloudflare", "workspace.read", {}, error)).toBe(error);
    const newShape = canonical({ ...sampleRead, unexpected: "must not disappear" });
    expect(adaptMcpToolResult("cloudflare", "workspace.read", {}, newShape)).toBe(newShape);
    const media = { ...canonical(sampleRead), content: [{ type: "image", data: "data", mimeType: "image/png" }] };
    expect(adaptMcpToolResult("cloudflare", "workspace.read", {}, media)).toBe(media);
  });

  it("preserves Shell output and exit metadata without echoing the original command", () => {
    const stdout = '  日本語 "quoted"\\path\n\nlast\n';
    const stderr = "warning\n";
    const data = { project_id: "p", cwd: "/tmp/p", command: "make", exit_code: 2, timed_out: false, stdout, stderr, stdout_truncated: false, stderr_truncated: true, redactions: [] };
    const original = { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    const result = adaptMcpToolResult("cloudflare", "shell.run", { command: "make" }, original);
    const text = result.content![0].text!;
    const header = JSON.parse(text.split("\n\n", 1)[0]);
    expect(header).toMatchObject({ exit_code: 2, stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: Buffer.byteLength(stderr), stderr_truncated: true });
    expect(header.command).toBeUndefined();
    expect(text.endsWith("stdout:\n" + stdout + "\n\nstderr:\n" + stderr)).toBe(true);
    expect(adaptMcpToolResult("chatgpt", "shell.run", {}, original)).toBe(original);
    expect(adaptMcpToolResult("muse", "shell.run", {}, original)).toBe(original);
    const redacted = { content: [{ type: "text", text: JSON.stringify({ ...data, command: "redacted" }, null, 2) }] };
    expect(adaptMcpToolResult("cloudflare", "shell.run", { command: "make" }, redacted).content![0].text).toContain("redacted");
  });

  it("preserves exact Git patches, browser snapshot pagination, and shell job cursors", () => {
    const cases = [
      ["git.diff", { diff: 'diff --git a/a b/a\n+"日本語"\n', truncated: true }, "diff"],
      ["git.show", { output: "commit abc\n+line\n", mode: "patch", truncated: false }, "output"],
      ["browser.snapshot", { snapshot: "- button: Hello\n- link: World\n", next_offset: 10, truncated: true }, "snapshot"],
      ["shell.status", { job_id: "job", status: "failed", exit_code: 1, cursor: "7:0", has_more: true, stdout_delta: "output\n", stderr_delta: "" }, "stdout_delta"],
      ["workspace.patch", { applied: true, diff: "+new\n", files: [{ path: "a", after_sha256: "abc" }], truncated: false }, "diff"],
    ] as const;
    for (const [name, data, field] of cases) {
      const original = canonical(data);
      const projected = adaptMcpToolResult("cloudflare", name, {}, original);
      expect(projected.structuredContent).toBeUndefined();
      const text = projected.content![0].text!;
      const header = JSON.parse(text.split("\n\n", 1)[0]);
      const raw = (data as Record<string, unknown>)[field] as string;
      expect(header[field + "_bytes"]).toBe(Buffer.byteLength(raw));
      expect(text).toContain(field + ":\n" + raw);
      for (const [key, value] of Object.entries(data)) {
        if (key !== field && key !== "stderr_delta") expect(header[key]).toEqual(value);
      }
      expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(Buffer.byteLength(JSON.stringify(original)));
      expect(adaptMcpToolResult("chatgpt", name, {}, original)).toBe(original);
    }
  });

  it("summarizes only complete successful replacement or exactly matching unified patches", () => {
    const before = "one\ntwo\n";
    const after = "one\nnew\nextra\n";
    const diff = createTwoFilesPatch("a/a.txt", "b/a.txt", before, after);
    const metadata = { applied: true, dry_run: false, changed_files: ["a.txt"],
      files: [{ path: "a.txt", before_sha256: "old", after_sha256: "new", changed: true, mode: "replacement" }],
      conflicts: [], truncated: false, diff };
    const replacement = { patches: [{ path: "a.txt", replacement: after }] };
    const result = adaptMcpToolResult("cloudflare", "workspace.patch", replacement, canonical(metadata));
    const summary = JSON.parse(result.content![0].text!);
    expect(summary).toMatchObject({ applied: true, diff_included: false, changed_files: ["a.txt"],
      files: [{ before_sha256: "old", after_sha256: "new", added_lines: 2, removed_lines: 1 }] });
    expect(summary.diff).toBeUndefined();
    expect(adaptMcpToolResult("cloudflare", "workspace.patch", { ...replacement, include_diff: true }, canonical(metadata)).content![0].text).toContain(diff);
    expect(adaptMcpToolResult("cloudflare", "workspace.patch", { ...replacement, dry_run: true }, canonical({ ...metadata, dry_run: true, applied: false })).content![0].text).toContain(diff);
    expect(adaptMcpToolResult("cloudflare", "workspace.patch", replacement, canonical({ ...metadata, truncated: true })).content![0].text).toContain(diff);
    expect(adaptMcpToolResult("cloudflare", "workspace.patch", { patches: [{ path: "a.txt", old_text: "two", new_text: "new" }] }, canonical(metadata)).content![0].text).toContain(diff);
    const unified = canonical({ ...metadata, files: [{ ...metadata.files[0], mode: "unified_diff" }] });
    const exact = adaptMcpToolResult("cloudflare", "workspace.patch", { patches: [{ unified_diff: diff }] }, unified);
    expect(JSON.parse(exact.content![0].text!).diff_included).toBe(false);
    const adjusted = adaptMcpToolResult("cloudflare", "workspace.patch", { patches: [{ unified_diff: diff.replace("@@ -1,2 +1,3 @@", "@@ -2,2 +2,3 @@") }] }, unified);
    expect(adjusted.content![0].text).toContain(diff);
    const mixed = { patches: [...replacement.patches, { path: "a.txt", old_text: "one", new_text: "first" }] };
    expect(adaptMcpToolResult("cloudflare", "workspace.patch", mixed, canonical(metadata)).content![0].text).toContain(diff);
    const error = { ...canonical({ applied: false, partial: true, changed_files: ["a.txt"], error: { code: "PATCH_FAILED" } }), isError: true };
    expect(adaptMcpToolResult("cloudflare", "workspace.patch", replacement, error)).toBe(error);
    const original = canonical(metadata);
    const chatgpt = adaptMcpToolResult("chatgpt", "workspace.patch", replacement, original);
    expect(chatgpt.structuredContent).toEqual(summary);
    expect(JSON.parse(chatgpt.content![0].text!)).toEqual(summary);
    expect(adaptMcpToolResult("chatgpt", "workspace.patch", { ...replacement, include_diff: true }, original)).toBe(original);
    expect(adaptMcpToolResult("chatgpt", "workspace.patch", mixed, original)).toBe(original);
    expect(adaptMcpToolResult("chatgpt", "workspace.patch", replacement, error)).toBe(error);
    expect(adaptMcpToolResult("muse", "workspace.patch", replacement, original)).toBe(original);
  });

  it("preserves shell timeout errors, partial output and redactions while dropping only identical echoes", () => {
    const command = "script " + "x".repeat(1000);
    const data = { command, timed_out: true, exit_code: null, stdout: "partial", stderr: "warning", redactions: [], error: { code: "COMMAND_TIMEOUT", message: "timed out" } };
    const original = { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], isError: true };
    const projected = adaptMcpToolResult("cloudflare", "shell.run", { command }, original);
    const { command: _echo, ...expected } = data;
    expect(projected.isError).toBe(true);
    expect(JSON.parse(projected.content![0].text!)).toEqual(expected);
    expect(adaptMcpToolResult("cloudflare", "shell.run", { command: "other" }, original)).toBe(original);
    const chatgpt = adaptMcpToolResult("chatgpt", "shell.run", { command }, original);
    expect(chatgpt.isError).toBe(true);
    expect(JSON.parse(chatgpt.content![0].text!)).toEqual(expected);
    expect(adaptMcpToolResult("muse", "shell.run", { command }, original)).toBe(original);
  });

  it("keeps the ChatGPT Shell JSON contract for sync, nonzero exit, and async receipts", () => {
    const command = "printf " + "x".repeat(1000);
    const cases = [
      { command, exit_code: 0, timed_out: false, stdout: "ok\n", stderr: "", redactions: [] },
      { command, exit_code: 2, timed_out: false, stdout: "partial", stderr: "warning", redactions: ["stdout"] },
      { command, async: true, status: "running", job_id: "job-1", pid: 42, long_running: true },
    ];
    for (const data of cases) {
      const original = { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      const result = adaptMcpToolResult("chatgpt", "shell.run", { command }, original);
      const { command: _echo, ...expected } = data;
      expect(JSON.parse(result.content![0].text!)).toEqual(expected);
      expect(result.structuredContent).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(Buffer.byteLength(JSON.stringify(original)));
      expect(adaptMcpToolResult("chatgpt", "shell.run", { command: "different" }, original)).toBe(original);
    }
    const approval = { content: [{ type: "text", text: JSON.stringify({ error: { code: "APPROVAL_REQUIRED", command, approval_request_id: "a" } }) }], isError: true };
    expect(adaptMcpToolResult("chatgpt", "shell.run", { command }, approval)).toBe(approval);
    const unknown = { content: [{ type: "text", text: JSON.stringify({ command, status: "other" }) }] };
    expect(adaptMcpToolResult("chatgpt", "shell.run", { command }, unknown)).toBe(unknown);
  });

  it("preserves every git.inspect file field in compact rows and prioritizes diff stat", () => {
    const files = Array.from({ length: 50 }, (_, i) => ({ status: i % 2 ? " M" : "??", path: `file ${i}\t\n日本語.txt`, staged: false, unstaged: true }));
    const data = { head: "abc", staged_fingerprint: "sha", staged_paths: [], files, recent_commits: [], diff_stat: "50 files changed" };
    const original = canonical(data);
    const result = adaptMcpToolResult("cloudflare", "git.inspect", {}, original);
    const text = result.content![0].text!;
    const decoded = JSON.parse(text);
    expect(decoded.file_columns).toEqual(["status", "path", "staged", "unstaged"]);
    expect(decoded.files.map((row: unknown[]) => Object.fromEntries(decoded.file_columns.map((key: string, i: number) => [key, row[i]])))).toEqual(files);
    expect(decoded.staged_fingerprint).toBe("sha");
    expect(decoded.diff_stat).toBe(data.diff_stat);
    expect(adaptMcpToolResult("chatgpt", "git.inspect", {}, original)).toBe(original);
    expect(text.indexOf('"diff_stat"')).toBeLessThan(text.indexOf('"files"'));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(Buffer.byteLength(JSON.stringify(original)));
  });

  it("does not remove extra text or media, unknown results, or required structured output", () => {
    const data = { diff: "line\n", truncated: false };
    const extra = { ...canonical(data), content: [{ type: "text", text: "additional evidence" }] };
    expect(adaptMcpToolResult("cloudflare", "git.diff", {}, extra)).toBe(extra);
    const media = { ...canonical(data), content: [{ type: "image", data: "data", mimeType: "image/png" }] };
    expect(adaptMcpToolResult("cloudflare", "git.diff", {}, media)).toBe(media);
    const error = { ...canonical({ error: { code: "GIT_DIFF_FAILED" } }), isError: true };
    expect(adaptMcpToolResult("cloudflare", "git.diff", {}, error)).toBe(error);
    const outputSchemaResult = canonical({ path: "a", data: "base64" });
    expect(adaptMcpToolResult("cloudflare", "artifact.read", {}, outputSchemaResult)).toBe(outputSchemaResult);
  });

  it("applies the safety limit to projected bytes rather than redundant canonical JSON", () => {
    const original = canonical(sampleRead);
    const projected = adaptMcpToolResult("cloudflare", "workspace.read", {}, original);
    const size = Buffer.byteLength(JSON.stringify(projected));
    expect(Buffer.byteLength(JSON.stringify(original))).toBeGreaterThan(size);
    expect(limitMcpToolResponse(projected, size + 1).limited).toBe(false);
    expect(limitMcpToolResponse(original, size + 1).limited).toBe(true);
  });
});
