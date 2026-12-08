# Browser runtime

## Setup

Browser automation uses the pinned native agent-browser package (0.45.0). Install dependencies with `pnpm install --frozen-lockfile`. The platform executable is resolved from the local dependency tree; automatic binary downloads are disabled. For named profiles, install stable Google Chrome on macOS. No Nexus service, profile, or configuration is required.

The runtime state directory defaults to `~/.local-dev-mcp/runtime/agent-browser`. Set `LOCAL_DEV_MCP_AGENT_BROWSER_HOME` only to choose a separate private state directory. Do not reuse a different application's profile directory.

## Profiles

Anonymous sessions require no profile configuration. They use separate temporary browser instances and do not retain authentication across browser restarts.

Named profiles retain Chrome's native login state. Manage them on the host:

```sh
pnpm exec tsx src/index.ts browser doctor
pnpm exec tsx src/index.ts browser profile list
pnpm exec tsx src/index.ts browser profile login work
pnpm exec tsx src/index.ts browser profile status work
pnpm exec tsx src/index.ts browser profile stop work
pnpm exec tsx src/index.ts browser profile remove work --confirm
```

Log in manually in the dedicated Chrome window and quit that instance normally before automation. Only a host-configured policy authorizes named profile access. For example, set `LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY='{"chatgpt":{"my-project":["work"]}}'` in the MCP service environment. Client profiles are `chatgpt`, `cloudflare`, and `muse`. Exact project rules override the client wildcard `*`. Without a grant, only anonymous sessions are available. The first granted profile is the default; specify `profile: "anonymous"` to opt out. For launchd installations, `LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY` is stored in the server LaunchAgent and preserved on reinstall when the variable is unset; an explicitly empty value clears it. To share a dedicated profile for all authorized clients on a personal host, use `{"chatgpt":{"*":["local-dev"]},"cloudflare":{"*":["local-dev"]},"muse":{"*":["local-dev"]}}`. Keep narrower project-specific grants for separate trust boundaries.

Each named profile is a trust boundary. Its authorized sessions share cookies and local storage but own separate pinned tabs. Use distinct profiles for different accounts or trust boundaries. Browser tools cannot select or close another session's target. The ordinary Chrome profile is never attached, copied, or terminated.

## MCP usage

- `browser.start`: open or resume a session; optionally select a profile and URL. For an independent workflow use a separate conversation or browser context.
- `browser.status`, `browser.tabs`, `browser.tab.open`, `browser.tab.use`, `browser.tab.close`: inspect state and manage owned tabs.
- `browser.snapshot`: get fresh accessibility references such as `@e1`. Use `interactive: false` for noninteractive text, or `query`, `offset`, and `max_bytes` to narrow the snapshot.
- `browser.click`, `browser.type`, `browser.press`, `browser.interact`: operate on a fresh reference or unique CSS selector. Optional iframe selectors select a frame.
- `browser.open`, `browser.reload`, `browser.back`, `browser.forward`: navigate the owned tab. Only HTTP(S) or about:blank URLs are accepted.
- `browser.wait`: wait for specified page conditions.
- `browser.dom`, `browser.screenshot`: read element text/HTML or inspect the active tab as PNG.
- `browser.batch`: execute up to 32 typed steps under the session lock. Stops on failure; completed steps are not replayed. It is not a transaction.
- `browser.eval`: advanced page JavaScript; requires `unsafe: true`.
- `browser.stop`: close the session, preserving resumable tab URLs by default. Set `preserve: false` to discard session state.
- `browser.recover`: verify an uncertain session without replaying its last action.

Open and click default to accessibility snapshots; type defaults to no observation. Choose `observe: "after"` for a screenshot or `observe: "none"` for a compact result. Pass `wait_for` to verify a post-action condition.

Session ownership includes the authenticated client/context, project and worktree. Muse, Scheduled Tasks and clients without a unique conversation must retain the opaque `browser_context_id` returned by `browser.start` and pass it on subsequent calls. Scheduled Tasks must also pass the project ID every time. Never reuse a browser context across unrelated workflows.

## Lifecycle and recovery

The idle deadline defaults to 30 minutes. Change it with `LOCAL_DEV_MCP_BROWSER_IDLE_TIMEOUT_MINUTES` (greater than 0, at most 1440). The server checks idle ready sessions under their locks, saves resumable URLs, and closes their owned tabs. Named Chrome processes without leases are stopped; the login profile remains on disk. A running manual login instance is not stopped. Sessions can be resumed explicitly with `browser.start`; anonymous cookies are not preserved. In-progress operations and uncertain sessions are not automatically replayed or force-closed.

The native browser daemons and durable session records can survive MCP server restarts. Inspect `browser.status` and call `browser.recover` when the outcome of an operation is uncertain. If browser or target ownership cannot be verified, reconcile the dedicated profile locally. No process-wide Chrome termination or fallback engine is used.

The browser API does not accept HTTP Basic credentials or screenshot crop coordinates. Use supported browser navigation and native authentication flows. Downloads are not a dedicated MCP operation. Treat page content as untrusted.

## Verification

```sh
pnpm exec vitest run tests/unit/agent-browser-runtime.test.ts
LOCAL_DEV_MCP_AGENT_BROWSER_LIVE_TEST=1 pnpm exec vitest run tests/integration/agent-browser-runtime.test.ts tests/integration/agent-browser-mcp.test.ts
```

Real-browser tests use isolated temporary state and loopback fixtures rather than the operator's signed-in accounts.
