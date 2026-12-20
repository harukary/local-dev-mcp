import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("launchd installer", () => {
  it("generates canonical server and Secure MCP Tunnel LaunchAgents", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-"));
    tempDirs.push(tempDir);
    const labelPrefix = "test.local-dev-mcp";

    const result = spawnSync("/bin/bash", [path.resolve("scripts/install-launchd.sh"), "--install-only"], {
      cwd: path.resolve("."),
      env: {
        ...process.env,
        HOME: tempDir,
        LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: tempDir,
        LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: labelPrefix,
        LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY: "",
        PORT: "13461",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    const server = readFileSync(path.join(tempDir, `${labelPrefix}.server.plist`), "utf8");
    const tunnel = readFileSync(path.join(tempDir, `${labelPrefix}.openai-tunnel-personal.plist`), "utf8");

    expect(server).toContain("scripts/server.sh");
    expect(server).toContain("logs/mcp-server.log");
    expect(tunnel).toContain("scripts/tunnel.sh");
    expect(tunnel).toContain("logs/openai-tunnel-personal.log");
    expect(tunnel).toContain("<key>LOCAL_DEV_MCP_OPENAI_TUNNEL_STATE_DIR</key>");
    expect(tunnel).toContain(`<string>${tempDir}/.local-dev-mcp/openai-tunnel-personal</string>`);
    expect(tunnel).toContain(`<string>${tempDir}/.openai-tunnels/personal/runtime-api-key</string>`);
    expect(tunnel).toContain("<string>127.0.0.1:3460</string>");
    expect(server).toContain("<key>PORT</key>");
    expect(server).toContain("<string>13461</string>");
    expect(tunnel).toContain("<key>PORT</key>");
    expect(tunnel).toContain("<string>13461</string>");
    expect(server).toContain("run-with-rotating-log.mjs");
    expect(tunnel).toContain("run-with-rotating-log.mjs");
    expect(tunnel).not.toContain("CONTROL_PLANE_API_KEY");
    expect(tunnel).not.toContain("<key>LOCAL_DEV_MCP_OPENAI_TUNNEL_TOKEN</key>");
    expect(server).toContain("<key>ExitTimeOut</key>");
    expect(server).toContain("<integer>60</integer>");
    expect(server).not.toContain("LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY");
  });

  it("embeds an explicit subject policy in the server LaunchAgent", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-subject-policy-"));
    tempDirs.push(tempDir);
    const labelPrefix = "test.local-dev-mcp";

    const result = spawnSync("/bin/bash", [path.resolve("scripts/install-launchd.sh"), "--install-only"], {
      cwd: path.resolve("."),
      env: {
        ...process.env,
        HOME: tempDir,
        LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: tempDir,
        LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: labelPrefix,
        LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY: "enforce",
        CODEX_HOME: path.join(tempDir, ".codex"),
        LOCAL_DEV_MCP_SKILL_ORIGINS_FILE: ".codex-skill-origins.json",
        LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES: "0",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    const server = readFileSync(path.join(tempDir, `${labelPrefix}.server.plist`), "utf8");
    expect(server).toContain("<key>LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY</key>");
    expect(server).toContain("<string>enforce</string>");
    expect(server).toContain("<key>CODEX_HOME</key>");
    expect(server).toContain(`<string>${tempDir}/.codex</string>`);
    expect(server).toContain("<key>LOCAL_DEV_MCP_SKILL_ORIGINS_FILE</key>");
    expect(server).toContain("<string>.codex-skill-origins.json</string>");
    expect(server).toContain("<key>LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES</key>\n    <string>0</string>");
  });

  it("retains host browser profile policy across reinstall and supports explicit clearing", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-browser-policy-"));
    tempDirs.push(tempDir);
    const labelPrefix = "test.local-dev-mcp";
    const env = { ...process.env, HOME: tempDir, LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: tempDir, LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: labelPrefix };
    delete env.LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY;
    const command = [path.resolve("scripts/install-launchd.sh"), "--install-only"];
    const policy = JSON.stringify({ chatgpt: { "*": ["local-dev"] } });
    const install = (overrides: Record<string, string> = {}) => spawnSync("/bin/bash", command, { cwd: path.resolve("."), env: { ...env, ...overrides }, encoding: "utf8" });
    const server = path.join(tempDir, labelPrefix + ".server.plist");
    const tunnel = path.join(tempDir, labelPrefix + ".openai-tunnel-personal.plist");
    expect(install({ LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY: policy }).status).toBe(0);
    expect(readFileSync(server, "utf8")).toContain(policy);
    expect(readFileSync(tunnel, "utf8")).not.toContain("LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY");
    expect(install().status).toBe(0);
    expect(readFileSync(server, "utf8")).toContain(policy);
    expect(install({ LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY: "" }).status).toBe(0);
    expect(readFileSync(server, "utf8")).not.toContain("LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY");
  });

  it("forwards opt-in Cloudflare Access identifiers only to the server agent", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-cloudflare-"));
    tempDirs.push(tempDir);
    const baseEnv = {
      ...process.env,
      HOME: tempDir,
      LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: tempDir,
      LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: "test.local-dev-mcp",
      LOCAL_DEV_MCP_CLOUDFLARE_TEAM_DOMAIN: "example.cloudflareaccess.com",
      LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE: "a".repeat(64),
      LOCAL_DEV_MCP_CLOUDFLARE_REQUEST_DIAGNOSTICS: "1",
    };
    const command = [path.resolve("scripts/install-launchd.sh"), "--install-only"];
    const missingAudience = spawnSync("/bin/bash", command, {
      cwd: path.resolve("."),
      env: { ...baseEnv, LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE: "" },
      encoding: "utf8",
    });
    expect(missingAudience.status).toBe(1);
    expect(missingAudience.stderr).toContain("requires both");

    const result = spawnSync("/bin/bash", command, {
      cwd: path.resolve("."),
      env: baseEnv,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const server = readFileSync(path.join(tempDir, "test.local-dev-mcp.server.plist"), "utf8");
    const tunnel = readFileSync(path.join(tempDir, "test.local-dev-mcp.openai-tunnel-personal.plist"), "utf8");
    expect(server).toContain("<key>LOCAL_DEV_MCP_CLOUDFLARE_TEAM_DOMAIN</key>");
    expect(server).toContain("<string>example.cloudflareaccess.com</string>");
    expect(server).toContain("<key>LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE</key>");
    expect(server).toContain("<string>" + "a".repeat(64) + "</string>");
    expect(server).toContain("<key>LOCAL_DEV_MCP_CLOUDFLARE_REQUEST_DIAGNOSTICS</key>");
    expect(tunnel).not.toContain("LOCAL_DEV_MCP_CLOUDFLARE");
  });

  it("adds only private Muse file path and exact tailnet Host to the server agent", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-muse-"));
    tempDirs.push(tempDir);
    const command = [path.resolve("scripts/install-launchd.sh"), "--install-only"];
    const baseEnv = {
      ...process.env,
      HOME: tempDir,
      LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: tempDir,
      LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: "test.local-dev-mcp",
      LOCAL_DEV_MCP_MUSE_HOST: "mac.example-tailnet.ts.net:10000",
      LOCAL_DEV_MCP_MUSE_TOKEN_FILE: path.join(tempDir, "private", "muse-token"),
    };
    const invalid = spawnSync("/bin/bash", command, {
      cwd: path.resolve("."),
      env: { ...baseEnv, LOCAL_DEV_MCP_MUSE_TOKEN_FILE: "" },
      encoding: "utf8",
    });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("requires both");
    const result = spawnSync("/bin/bash", command, { cwd: path.resolve("."), env: baseEnv, encoding: "utf8" });
    expect(result.status).toBe(0);
    const server = readFileSync(path.join(tempDir, "test.local-dev-mcp.server.plist"), "utf8");
    const tunnel = readFileSync(path.join(tempDir, "test.local-dev-mcp.openai-tunnel-personal.plist"), "utf8");
    expect(server).toContain("<key>LOCAL_DEV_MCP_MUSE_HOST</key>");
    expect(server).toContain("<string>mac.example-tailnet.ts.net:10000</string>");
    expect(server).toContain("<key>LOCAL_DEV_MCP_MUSE_TOKEN_FILE</key>");
    expect(server).toContain(baseEnv.LOCAL_DEV_MCP_MUSE_TOKEN_FILE);
    expect(server).not.toContain("Bearer ");
    expect(tunnel).not.toContain("LOCAL_DEV_MCP_MUSE_");
  });

  it("adds an optional Cloudflare Tunnel LaunchAgent with token-file only", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-cloudflare-tunnel-"));
    tempDirs.push(tempDir);
    const result = spawnSync("/bin/bash", [path.resolve("scripts/install-launchd.sh"), "--install-only"], {
      cwd: path.resolve("."),
      env: {
        ...process.env,
        HOME: tempDir,
        LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: tempDir,
        LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: "test.local-dev-mcp",
        LOCAL_DEV_MCP_CLOUDFLARE_TUNNEL_ENABLE: "1",
      },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const tunnel = readFileSync(path.join(tempDir, "test.local-dev-mcp.cloudflare-tunnel.plist"), "utf8");
    expect(tunnel).toContain("scripts/cloudflare-tunnel.sh");
    expect(tunnel).toContain("<key>LOCAL_DEV_MCP_CLOUDFLARE_TUNNEL_TOKEN_FILE</key>");
    expect(tunnel).toContain(`<string>${tempDir}/.cloudflared/local-dev-mcp-claude.token</string>`);
    expect(tunnel).not.toContain("eyJ");
    const tunnelScript = readFileSync(path.resolve("scripts/cloudflare-tunnel.sh"), "utf8");
    expect(tunnelScript).toContain("--protocol http2 run --token-file");
  });

  it("hands activation to an independent launchd worker", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-activate-"));
    tempDirs.push(tempDir);
    const launchAgentsDir = path.join(tempDir, "LaunchAgents");
    const fakeBin = path.join(tempDir, "bin");
    const launchctlLog = path.join(tempDir, "launchctl.log");
    const labelPrefix = "test.local-dev-mcp";
    mkdirSync(fakeBin, { recursive: true });
    const fakeLaunchctl = path.join(fakeBin, "launchctl");
    writeFileSync(fakeLaunchctl, `#!/bin/bash\nprintf '%s\\n' "$*" >> "$FAKE_LAUNCHCTL_LOG"\nexit 0\n`);
    chmodSync(fakeLaunchctl, 0o755);

    const result = spawnSync("/bin/bash", [path.resolve("scripts/install-launchd.sh"), "--activate"], {
      cwd: path.resolve("."),
      env: {
        ...process.env,
        HOME: tempDir,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_LAUNCHCTL_LOG: launchctlLog,
        LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: launchAgentsDir,
        LOCAL_DEV_MCP_LOG_DIR: path.join(tempDir, "logs"),
        LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: labelPrefix,
        LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE: "1",
        PORT: "13461",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Activation handed off to one-shot launchd job ${labelPrefix}.activate.`);
    const calls = readFileSync(launchctlLog, "utf8");
    expect(calls).toContain(`bootout gui/${process.getuid?.() ?? 0}/${labelPrefix}.activate`);
    const activationPlistPath = path.join(tempDir, "logs", ".launchd-activate.plist");
    expect(calls).toContain(`bootstrap gui/${process.getuid?.() ?? 0} ${activationPlistPath}`);
    expect(calls).not.toContain("submit -l");
    const activationPlist = readFileSync(activationPlistPath, "utf8");
    expect(activationPlist).toContain("scripts/activate-launchd-worker.sh");
    expect(activationPlist).toContain(`${labelPrefix}.openai-tunnel-personal`);
    expect(activationPlist).toContain(`${labelPrefix}.openai-tunnel-business`);
    expect(activationPlist).toContain("<key>RunAtLoad</key>");
    expect(activationPlist).not.toContain("<key>KeepAlive</key>");
  });

  it("restarts services from the launchd-owned activation worker", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-worker-"));
    tempDirs.push(tempDir);
    const launchAgentsDir = path.join(tempDir, "LaunchAgents");
    const fakeBin = path.join(tempDir, "bin");
    const launchctlLog = path.join(tempDir, "launchctl.log");
    mkdirSync(launchAgentsDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });

    for (const label of ["test.server", "test.personal", "test.business", "test.legacy", "test.legacy-mini"]) {
      writeFileSync(path.join(launchAgentsDir, `${label}.plist`), "placeholder");
    }
    const activationPlist = path.join(tempDir, "activation.plist");
    writeFileSync(activationPlist, "placeholder");
    for (const [name, body] of [
      ["launchctl", `#!/bin/bash\nprintf '%s\\n' "$*" >> "$FAKE_LAUNCHCTL_LOG"\nif [ "$1" = "print" ]; then\n  if [[ "$2" == *test.server ]]; then\n    visible="$(cat "$FAKE_PRINT_STATE" 2>/dev/null || printf 0)"\n    if [ "$visible" -lt 2 ]; then\n      printf '%s' "$((visible + 1))" > "$FAKE_PRINT_STATE"\n      exit 0\n    fi\n  fi\n  exit 1\nfi\nif [ "$1" = "bootstrap" ] && [[ "$3" == *test.server.plist ]]; then\n  attempts="$(cat "$FAKE_BOOTSTRAP_STATE" 2>/dev/null || printf 0)"\n  if [ "$attempts" -lt 1 ]; then\n    printf 1 > "$FAKE_BOOTSTRAP_STATE"\n    echo "Bootstrap failed: 5: Input/output error" >&2\n    exit 5\n  fi\nfi\nexit 0\n`],
      ["curl", "#!/bin/bash\nexit 0\n"],
      ["sleep", "#!/bin/bash\nexit 0\n"],
    ] as const) {
      const file = path.join(fakeBin, name);
      writeFileSync(file, body);
      chmodSync(file, 0o755);
    }

    const result = spawnSync("/bin/bash", [
      path.resolve("scripts/activate-launchd-worker.sh"),
      "gui/501",
      launchAgentsDir,
      activationPlist,
      "test.server",
      "13461",
      "test.legacy",
      "test.legacy-mini",
      "test.personal",
      "test.business",
    ], {
      cwd: path.resolve("."),
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        FAKE_LAUNCHCTL_LOG: launchctlLog,
        FAKE_BOOTSTRAP_STATE: path.join(tempDir, "bootstrap-state"),
        FAKE_PRINT_STATE: path.join(tempDir, "print-state"),
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Activated test.server and test.business");
    const calls = readFileSync(launchctlLog, "utf8");
    expect(calls).toContain("bootout gui/501/test.server");
    const serverPrint = "print gui/501/test.server";
    expect(calls.split("\n").filter((line) => line === serverPrint).length).toBeGreaterThanOrEqual(3);
    const serverBootstrap = `bootstrap gui/501 ${path.join(launchAgentsDir, "test.server.plist")}`;
    expect(calls.split("\n").filter((line) => line === serverBootstrap)).toHaveLength(2);
    expect(calls).not.toContain(`bootstrap gui/501 ${path.join(launchAgentsDir, "test.personal.plist")}`);
    expect(calls).toContain(`bootstrap gui/501 ${path.join(launchAgentsDir, "test.business.plist")}`);
    expect(() => readFileSync(path.join(launchAgentsDir, "test.personal.plist"))).toThrow();
    expect(() => readFileSync(path.join(launchAgentsDir, "test.legacy.plist"))).toThrow();
    expect(() => readFileSync(path.join(launchAgentsDir, "test.legacy-mini.plist"))).toThrow();
    expect(() => readFileSync(activationPlist)).toThrow();
  });

  it.each(["test.server", "test.personal"])("leaves running services untouched when %s is disabled", (disabledLabel) => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-disabled-"));
    tempDirs.push(tempDir);
    const fakeBin = path.join(tempDir, "bin");
    mkdirSync(fakeBin);
    for (const label of ["test.server", "test.personal", "test.business"]) {
      writeFileSync(path.join(tempDir, `${label}.plist`), "placeholder");
    }
    const log = path.join(tempDir, "calls.log");
    for (const [name, body] of [
      ["launchctl", `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = print-disabled ]; then\n  echo '\"${disabledLabel}\" => disabled'\nfi\n`],
      ["sleep", "#!/bin/bash\nexit 0\n"],
    ]) {
      writeFileSync(path.join(fakeBin, name), body);
      chmodSync(path.join(fakeBin, name), 0o755);
    }
    const result = spawnSync("/bin/bash", [
      path.resolve("scripts/activate-launchd-worker.sh"), "gui/501", tempDir,
      path.join(tempDir, "activation.plist"), "test.server", "13461",
      "test.legacy", "test.legacy-mini", "test.personal", "test.personal", "test.business",
    ], { env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Requested job ${disabledLabel} is disabled`);
    expect(readFileSync(log, "utf8").trim()).toBe("print-disabled gui/501");
  });

  it("still activates Business and reports failure when Personal cannot bootstrap", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-partial-activation-"));
    tempDirs.push(tempDir);
    const fakeBin = path.join(tempDir, "bin");
    mkdirSync(fakeBin);
    for (const label of ["test.server", "test.personal", "test.business"]) {
      writeFileSync(path.join(tempDir, `${label}.plist`), "placeholder");
    }
    const log = path.join(tempDir, "calls.log");
    for (const [name, body] of [
      ["launchctl", `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = print ]; then exit 1; fi\nif [ "$1" = bootstrap ] && [[ "$3" == *test.personal.plist ]]; then exit 5; fi\nexit 0\n`],
      ["sleep", "#!/bin/bash\nexit 0\n"],
      ["curl", "#!/bin/bash\nexit 0\n"],
    ]) {
      writeFileSync(path.join(fakeBin, name), body);
      chmodSync(path.join(fakeBin, name), 0o755);
    }
    const result = spawnSync("/bin/bash", [
      path.resolve("scripts/activate-launchd-worker.sh"), "gui/501", tempDir,
      path.join(tempDir, "activation.plist"), "test.server", "13461",
      "test.legacy", "test.legacy-mini", "test.personal", "test.personal", "test.business",
    ], { env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` }, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Activated test.server and test.business");
    expect(result.stderr).toContain("Activation incomplete. Failed Tunnels: test.personal");
    expect(readFileSync(log, "utf8")).toContain(`bootstrap gui/501 ${path.join(tempDir, "test.business.plist")}`);
  }, 20_000);

  it("generates an optional Business Secure MCP Tunnel LaunchAgent", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-business-"));
    tempDirs.push(tempDir);
    const launchAgentsDir = path.join(tempDir, "LaunchAgents");
    const labelPrefix = "test.local-dev-mcp";

    const result = spawnSync("/bin/bash", [path.resolve("scripts/install-launchd.sh"), "--install-only"], {
      cwd: path.resolve("."),
      env: {
        ...process.env,
        HOME: tempDir,
        LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: launchAgentsDir,
        LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: labelPrefix,
        LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE: "1",
        LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_ENABLE: "0",
        PORT: "13461",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    const businessTunnel = readFileSync(path.join(launchAgentsDir, `${labelPrefix}.openai-tunnel-business.plist`), "utf8");
    expect(() => readFileSync(path.join(launchAgentsDir, `${labelPrefix}.openai-tunnel-personal.plist`))).toThrow();

    expect(businessTunnel).toContain("scripts/tunnel.sh");
    expect(businessTunnel).toContain("logs/openai-tunnel-business.log");
    expect(businessTunnel).toContain("<key>LOCAL_DEV_MCP_OPENAI_TUNNEL_STATE_DIR</key>");
    expect(businessTunnel).toContain(`<string>${tempDir}/.local-dev-mcp/openai-tunnel-business</string>`);
    expect(businessTunnel).toContain("<key>LOCAL_DEV_MCP_OPENAI_TUNNEL_API_KEY_FILE</key>");
    expect(businessTunnel).toContain(`<string>${tempDir}/.openai-tunnels/business/runtime-api-key</string>`);
    expect(businessTunnel).toContain("<key>LOCAL_DEV_MCP_OPENAI_TUNNEL_TOKEN_FILE</key>");
    expect(businessTunnel).toContain(`<string>${tempDir}/.local-dev-mcp/openai-tunnel/mcp-token</string>`);
    expect(businessTunnel).toContain("<key>LOCAL_DEV_MCP_OPENAI_TUNNEL_HEALTH_ADDR</key>");
    expect(businessTunnel).toContain("<string>127.0.0.1:3462</string>");
  });

  it("prepends LocalDevMCP.app when installed and preserves custom app wrappers on reinstall", () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "local-dev-mcp-launchd-wrapper-"));
    tempDirs.push(tempDir);
    const launchAgentsDir = path.join(tempDir, "LaunchAgents");
    const labelPrefix = "test.local-dev-mcp";
    const wrapperBin = path.join(tempDir, "Applications", "LocalDevMCP.app", "Contents", "MacOS", "LocalDevMCP");
    mkdirSync(path.dirname(wrapperBin), { recursive: true });
    writeFileSync(wrapperBin, "#!/bin/bash\nexit 0\n");
    chmodSync(wrapperBin, 0o755);

    const runInstall = () => spawnSync("/bin/bash", [path.resolve("scripts/install-launchd.sh"), "--install-only"], {
      cwd: path.resolve("."),
      env: {
        ...process.env,
        HOME: tempDir,
        LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR: launchAgentsDir,
        LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX: labelPrefix,
        LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_ENABLE: "1",
        LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE: "0",
      },
      encoding: "utf8",
    });
    const readArg0 = (plistPath: string) =>
      spawnSync("plutil", ["-extract", "ProgramArguments.0", "raw", "-o", "-", plistPath], { encoding: "utf8" }).stdout.trim();
    const readArg1 = (plistPath: string) =>
      spawnSync("plutil", ["-extract", "ProgramArguments.1", "raw", "-o", "-", plistPath], { encoding: "utf8" }).stdout.trim();

    const serverPlist = path.join(launchAgentsDir, `${labelPrefix}.server.plist`);
    const tunnelPlist = path.join(launchAgentsDir, `${labelPrefix}.openai-tunnel-personal.plist`);
    expect(runInstall().status).toBe(0);
    expect(readArg0(serverPlist)).toBe(wrapperBin);
    expect(readArg1(serverPlist)).toMatch(/\/node$/);
    expect(readArg0(tunnelPlist)).toMatch(/\/node$/);

    // Removing the default wrapper restores bare node.
    rmSync(wrapperBin);
    expect(runInstall().status).toBe(0);
    expect(readArg0(serverPlist)).toMatch(/\/node$/);

    // An existing custom executable .app wrapper is preserved across reinstall.
    const customWrapper = path.join(tempDir, "Applications", "CustomMCP.app", "Contents", "MacOS", "CustomMCP");
    mkdirSync(path.dirname(customWrapper), { recursive: true });
    writeFileSync(customWrapper, "#!/bin/bash\nexit 0\n");
    chmodSync(customWrapper, 0o755);
    expect(spawnSync("/usr/libexec/PlistBuddy", ["-c", `Add :ProgramArguments:0 string ${customWrapper}`, serverPlist]).status).toBe(0);
    expect(runInstall().status).toBe(0);
    expect(readArg0(serverPlist)).toBe(customWrapper);
  });

});
