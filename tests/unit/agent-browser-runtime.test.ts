import { describe, expect, it } from "vitest";
import { browserChildEnvironment, localBrowserNamespace, nativePackageName } from "../../src/browser/agent-browser.js";
import { pageUrl, safeBrowserData, sessionOwnerKey } from "../../src/browser/agent-sessions.js";
import { parseDebuggerEndpoint, validateProfileName, verifyDebuggerListeners } from "../../src/browser/managed-profiles.js";

describe("independent local-dev agent-browser boundary", () => {
  it("uses exact platform packages and an isolated namespace", () => {
    expect(nativePackageName("darwin", "arm64")).toBe("@agent-browser/cli-darwin-arm64");
    expect(nativePackageName("linux", "x64", false)).toBe("@agent-browser/cli-linux-x64-musl");
    expect(() => nativePackageName("win32", "x64")).toThrow();
    expect(localBrowserNamespace("/a")).not.toBe(localBrowserNamespace("/b"));
  });
  it("does not pass inherited provider settings or credentials to a child", () => {
    expect(browserChildEnvironment({ HOME: "/home/test", PATH: "/bin", AGENT_BROWSER_CDP: "1234", HTTPS_PROXY: "secret", TOKEN: "secret" })).toEqual({ HOME: "/home/test", PATH: "/bin" });
  });
  it("binds work ownership to authenticated client, context and project/worktree", () => {
    const a = { client: "chatgpt", context: "chat-a", project: "p", worktree: "." };
    const key = sessionOwnerKey(a);
    for (const replacement of [{ client: "cloudflare" }, { context: "chat-b" }, { project: "q" }, { worktree: ".worktree/x" }])
      expect(sessionOwnerKey({ ...a, ...replacement })).not.toBe(key);
    expect(sessionOwnerKey(a)).toBe(key);
  });
  it("rejects unsafe profile names, URLs and debugger endpoints", () => {
    expect(validateProfileName("work-1")).toBe("work-1");
    for (const name of ["../x", "Work", "--foo", ""]) expect(() => validateProfileName(name)).toThrow();
    for (const url of ["file:///tmp/x", "https://user:password@host/", "javascript:alert(1)", "https://x/\n"]) expect(() => pageUrl(url)).toThrow();
    expect(parseDebuggerEndpoint("12345\n/devtools/browser/12345678-1234-1234-1234-123456789abc\n").port).toBe(12345);
    expect(() => parseDebuggerEndpoint("65536\n/devtools/browser/12345678-1234-1234-1234-123456789abc")).toThrow();
    expect(verifyDebuggerListeners("p123\nn127.0.0.1:12345", 123, 12345)).toBe(true);
    expect(() => verifyDebuggerListeners("p123\nn*:12345", 123, 12345)).toThrow();
    expect(() => verifyDebuggerListeners("p321\nn127.0.0.1:12345", 123, 12345)).toThrow();
  });
  it("strips runtime metadata, credential fields and sensitive URL components", () => {
    expect(safeBrowserData({ lifecycle: { token: "secret" }, cookie: "secret", url: "https://x.test/page?token=abc#secret" })).toEqual({ url: "https://x.test/page" });
  });
});
