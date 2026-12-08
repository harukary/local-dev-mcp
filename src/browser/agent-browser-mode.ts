import { AgentBrowserError } from "./agent-browser.js";
import { validateProfileName } from "./managed-profiles.js";

/** Only host configuration grants access to a persistent signed-in profile.
 * A project-specific rule takes precedence over a client wildcard. */
export function allowedBrowserProfiles(client: string, project: string, env = process.env): string[] {
  const raw = env.LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY;
  if (!raw) return [];
  try {
    const policy: unknown = JSON.parse(raw);
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw new Error();
    const map = Object.hasOwn(policy, client) ? (policy as Record<string, unknown>)[client] : undefined;
    if (map === undefined) return [];
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error();
    const rules = map as Record<string, unknown>;
    const selected = Object.hasOwn(rules, project) ? rules[project] : Object.hasOwn(rules, "*") ? rules["*"] : [];
    if (!Array.isArray(selected) || selected.length > 32 || selected.some(p => typeof p !== "string" || p === "anonymous")) throw new Error();
    return [...new Set(selected.map(p => validateProfileName(p)))];
  } catch {
    throw new AgentBrowserError("BROWSER_PROFILE_POLICY_INVALID", "The host browser profile policy is invalid.");
  }
}

export function requireAllowedBrowserProfile(profile: string | null, allowed: string[]) {
  if (profile !== null && !allowed.includes(profile)) throw new AgentBrowserError("BROWSER_PROFILE_NOT_ALLOWED", "This browser profile is not authorized for the current client and project.");
}
