import { AgentBrowserError, checkAgentBrowser } from "../browser/agent-browser.js";
import { ManagedChromeProfiles } from "../browser/managed-profiles.js";

const help = `local-dev-mcp browser doctor
local-dev-mcp browser profile list
local-dev-mcp browser profile login NAME
local-dev-mcp browser profile status NAME
local-dev-mcp browser profile stop NAME
local-dev-mcp browser profile remove NAME --confirm

Profile commands are local host administration only. Login opens a dedicated
ordinary Chrome window; sign in manually and quit that window before automation.`;

export async function runBrowserCli(args: string[]): Promise<number> {
  const profiles = new ManagedChromeProfiles();
  try {
    if (!args.length || (args.length === 1 && ["help", "--help", "-h"].includes(args[0]))) { console.log(help); return 0; }
    if (args.length === 1 && args[0] === "doctor") {
      console.log(JSON.stringify({ ok: true, version: await checkAgentBrowser(), named_profiles: process.platform === "darwin" }));
      return 0;
    }
    if (args[0] !== "profile") throw new AgentBrowserError("BROWSER_COMMAND_INVALID", help);
    const [, command, name, confirmation, ...rest] = args;
    if (rest.length || (command !== "remove" && confirmation !== undefined) || (command === "list" && name !== undefined)) throw new AgentBrowserError("BROWSER_COMMAND_INVALID", help);
    const result = command === "list" ? await profiles.list()
      : command === "login" && name ? await profiles.login(name)
      : command === "status" && name ? await profiles.status(name)
      : command === "stop" && name ? await profiles.stop(name)
      : command === "remove" && name ? await profiles.remove(name, confirmation === "--confirm")
      : undefined;
    if (result === undefined) throw new AgentBrowserError("BROWSER_COMMAND_INVALID", help);
    console.log(JSON.stringify(result));
    return 0;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, code: error instanceof AgentBrowserError ? error.code : "BROWSER_FAILED",
      message: error instanceof AgentBrowserError ? error.message : "Browser administration failed. Inspect local state before retrying." }));
    return 1;
  }
}
