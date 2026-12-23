import { describe, expect, it } from "vitest";
import {
  buildToolDefinitions, isClientToolEnabled, isCloudflareContextRequired,
  isMuseProjectScopedTool, supportsExplicitProjectScope,
} from "../../src/mcp/tool-definitions.js";

describe("authenticated client tool policy", () => {
  it("keeps the complete existing external tool surfaces but fails closed for new tool names", () => {
    const chatgpt = buildToolDefinitions("chatgpt").map((tool) => tool.name);
    const claude = buildToolDefinitions("cloudflare").map((tool) => tool.name);
    const muse = buildToolDefinitions("muse").map((tool) => tool.name);
    expect(chatgpt).toHaveLength(90);
    expect(claude).toHaveLength(85);
    expect(muse).toHaveLength(83);
    for (const names of [chatgpt, claude, muse]) expect(names).toEqual(expect.arrayContaining(["browser.batch", "browser.recover"]));
    for (const names of [chatgpt, claude, muse]) {
      expect(names).toEqual(expect.arrayContaining(["computer.status", "computer.list_windows", "computer.screenshot", "computer.click"]));
    }
    for (const names of [chatgpt, claude, muse]) {
      expect(names).toEqual(expect.arrayContaining(["feedback.report", "feedback.list", "feedback.update"]));
    }
    expect(claude.every((name) => isClientToolEnabled("cloudflare", name))).toBe(true);
    expect(muse.every((name) => isClientToolEnabled("muse", name))).toBe(true);
    for (const unknown of ["future.privileged", "shell.terminate_all", "project.erase", "browser.admin"]) {
      expect(isClientToolEnabled("cloudflare", unknown)).toBe(false);
      expect(isClientToolEnabled("muse", unknown)).toBe(false);
    }
    expect(claude).not.toContain("artifact.receive");
    for (const name of ["shell.approve", "shell.reject", "shell.pending"]) {
      expect(claude).not.toContain(name);
      expect(isClientToolEnabled("cloudflare", name)).toBe(false);
    }
    expect(claude).not.toContain("project.open");
    expect(muse).not.toContain("project.select");
    expect(muse).not.toContain("shell.approve");
    expect(muse).not.toContain("artifact.link");
    expect(muse).toContain("project.open");
    expect(chatgpt).toContain("artifact.receive");
    expect(chatgpt).toContain("artifact.link");
  });

  it("only requires an explicit browser handle in Muse's non-start browser tools", () => {
    for (const profile of ["muse", "chatgpt", "cloudflare"] as const) {
      for (const tool of buildToolDefinitions(profile).filter(t => t.name.startsWith("browser."))) {
        expect(tool.inputSchema.properties).toHaveProperty("browser_context_id");
        expect(tool.inputSchema.required?.includes("browser_context_id") ?? false, tool.name)
          .toBe(profile === "muse" && tool.name !== "browser.start");
      }
    }
  });

  it("keeps the Cloudflare catalog compact without changing nested validation", () => {
    const cloudflare = buildToolDefinitions("cloudflare");
    expect(Buffer.byteLength(JSON.stringify(cloudflare))).toBeLessThan(80_000);
    const stripDescriptions = (x: any): any => Array.isArray(x) ? x.map(stripDescriptions) :
      x && typeof x === "object" ? Object.fromEntries(Object.entries(x).filter(([k]) => k !== "description").map(([k,v]) => [k,stripDescriptions(v)])) : x;
    const original = buildToolDefinitions("chatgpt").find(t => t.name === "mobile.batch")!;
    const external = cloudflare.find(t => t.name === "mobile.batch")!;
    expect(stripDescriptions(external.inputSchema.properties!.steps)).toEqual(stripDescriptions(original.inputSchema.properties!.steps));
    expect(external.inputSchema.required).toEqual(["steps", "context_id"]);
    expect(cloudflare.find(t => t.name === "artifact.read")?.outputSchema).toEqual(buildToolDefinitions("chatgpt").find(t => t.name === "artifact.read")?.outputSchema);
  });

  it("uses context handles only for Claude and explicit project scope only for Muse", () => {
    const name = "workspace.read";
    expect(supportsExplicitProjectScope(name)).toBe(true);
    const chatgpt = buildToolDefinitions("chatgpt").find((tool) => tool.name === name)!;
    const claude = buildToolDefinitions("cloudflare").find((tool) => tool.name === name)!;
    const muse = buildToolDefinitions("muse").find((tool) => tool.name === name)!;
    expect(chatgpt.inputSchema.properties).toHaveProperty("project_id");
    expect(chatgpt.inputSchema.required).not.toContain("project_id");
    expect(chatgpt.inputSchema.properties).not.toHaveProperty("context_id");
    expect(claude.inputSchema.required).toContain("context_id");
    expect(claude.inputSchema.properties).not.toHaveProperty("project_id");
    expect(claude.inputSchema.properties).not.toHaveProperty("working_dir");
    expect(muse.inputSchema.required).toContain("project_id");
    expect(muse.inputSchema.properties).not.toHaveProperty("context_id");
    expect(isCloudflareContextRequired(name)).toBe(true);
    expect(isMuseProjectScopedTool(name)).toBe(true);
    expect(isMuseProjectScopedTool("feedback.report")).toBe(false);
    expect(isMuseProjectScopedTool("computer.click")).toBe(true);
    expect(isCloudflareContextRequired("computer.click")).toBe(true);
    expect(buildToolDefinitions("muse").find((tool) => tool.name === "computer.click")?.inputSchema.required).toContain("project_id");
    expect(isCloudflareContextRequired("feedback.report")).toBe(false);
    const museFeedback = buildToolDefinitions("muse").find((tool) => tool.name === "feedback.report")!;
    expect(museFeedback.inputSchema.required).not.toContain("project_id");
    const resume = buildToolDefinitions("cloudflare").find((tool) => tool.name === "project.select")!;
    expect(resume.inputSchema.properties).toHaveProperty("working_dir");
    expect(resume.inputSchema.properties).toHaveProperty("context_id");
  });
});
