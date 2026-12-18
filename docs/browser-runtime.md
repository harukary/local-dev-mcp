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

Open and click default to accessibility snapshots; type defaults to no observation. Prefer snapshot/DOM for text and navigation, refreshing the snapshot reference for non-unique selectors. Choose `observe: "after"` only for necessary screenshot evidence or `observe: "none"` for a compact result. Pass `wait_for` to verify a post-action condition. Use batch for known sequential actions without intermediate decisions and inspect/recover uncertain outcomes rather than retrying the mutation.

Session ownership includes the authenticated client/context, project and worktree. Muse, Scheduled Tasks and clients without a unique conversation must retain the opaque `browser_context_id` returned by `browser.start` and pass it on subsequent calls. Muse's catalog requires the handle on every non-start browser tool, and its CLI rejects an absent or malformed handle before connecting. Muse and Scheduled Tasks must also pass the project ID every time. Preserve the original project/worktree scope and never reuse a browser context across unrelated workflows.

## Lifecycle and recovery

The MCP host reconciles actual Chrome page targets with the durable ownership records once per minute, then expires idle tabs. A busy session or profile lock defers the affected cleanup; an unverified process, debugger, or ambiguous ownership fails closed.

- Owned tabs expire after one hour without a tab-specific browser operation. Navigation, target selection, and page operations (including reads and waits) refresh only the affected target's clock; status and tab inventory do not. Legacy targets without timestamps receive a full grace period.
- Chrome's recorded startup targets are removed after an owned page exists. Popups with a verified opener belonging to a session are assigned to that session, without changing its selected tab. Anonymous sessions can adopt pages from their exclusive verified daemon. The per-session target limit still applies.
- Other unattributed automation targets receive a durable first-observed timestamp and expire after one hour from discovery. They are not exposed as another session's owned tabs. Native manual interaction in an automation window is not measured. The dedicated manual login window and ordinary Chrome are excluded.
- When all owned tabs expire, the session is suspended without restoring expired URLs. If only the selected tab expires, explicitly select a remaining target or open a new one. `browser.stop` can preserve the session's known URLs. On a shared profile, Chrome's verified debugger closes the recorded targets even when their agent-browser daemon is gone. The last lease stops the managed Chrome under the profile lock, retaining login state on disk; anonymous browser authentication is not retained.
- Abandoned opening or uncertain sessions are retired after an hour without session activity. A persisted close intent is retried after observing current state; saved resume URLs are retained if the stop requested them. Only resource cleanup is retried, never an interrupted page action. No force kill is used.

MCP and host CLI operations use one OS-owned lock per session or profile; a busy lock is waited on, never bypassed. Each MCP request verifies the dedicated Chrome generation and daemon identity once under its session lock. Every page operation checks the selected owned target; tab changes verify the relevant target. Read-only failures do not lock the session, and failed mutations are never automatically replayed. The native browser daemons and durable session records can survive MCP restarts.

`browser.status` reports a sanitized verification error if ownership cannot be established. `browser.recover` reconciles known targets and resumes pending disposal without replaying a page action; it does not guess the identity of an interrupted target creation. A fresh `browser.start` can replace a lost session. Stale leases from a positively stopped Chrome generation do not prevent a new generation from starting. Profile-wide reconciliation requires a verified automation generation and a consistent set of locked session owners. If these checks fail, cleanup is deferred rather than closing another session's tabs. Maintenance logs counts of retired sessions, closed and newly attributed tabs, and failed checks.

An established Chrome process is verified using its private singleton lock, PID, UID, executable, launch arguments and start time. Startup or stale lock uses discovery. The debugger is verified as a loopback listener owned by that process. Read-only inspection has a bounded retry; ownership conflicts fail closed. No process-wide Chrome termination or fallback engine is used.

The browser API does not accept HTTP Basic credentials or screenshot crop coordinates. Use supported browser navigation and native authentication flows. Downloads are not a dedicated MCP operation. Treat page content as untrusted.

## Verification

```sh
pnpm exec vitest run tests/unit/agent-browser-runtime.test.ts
LOCAL_DEV_MCP_AGENT_BROWSER_LIVE_TEST=1 pnpm exec vitest run tests/integration/agent-browser-runtime.test.ts tests/integration/agent-browser-mcp.test.ts
```

Real-browser tests use isolated temporary state and loopback fixtures rather than the operator's signed-in accounts.
