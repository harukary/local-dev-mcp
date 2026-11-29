# ChatGPT Interactive Turn Lease

## Purpose

Long-running ChatGPT turns that repeatedly call local-dev have previously failed with a ChatGPT-side `Message delivery timed out. Please try again.` even when the underlying local work was healthy. The interactive turn lease limits continued local-dev calls within one assistant turn without changing implementation choices, scope, validation, ordering, or quality.

## Client policy and configuration

| Client | Interactive turn lease |
| --- | --- |
| ChatGPT interactive | 40 minutes by default; configurable |
| ChatGPT Scheduled Tasks | Exempt |
| Cloudflare Access clients (Claude and Gemini) | Exempt |
| Muse | Exempt |

Set `LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES` in the server environment to a nonnegative integer in minutes. Unset or blank uses the 40-minute default; `0` disables pausing. Invalid values fail startup. On macOS, the launchd installer forwards an explicit value to the server LaunchAgent. When installing or activating, retain the installation's other existing transport and authentication settings.

The server startup log reports the effective value as `[TurnLease] ChatGPT limit_minutes=40 (0=unlimited)`. This setting affects the assistant turn only, not command-specific, browser, job, or transport timeouts.

## Behavior

- Timing starts at the first local-dev tool call identified as part of an interactive ChatGPT turn.
- Work proceeds normally until the configured lease expires. A tool call already in progress is never interrupted by the lease.
- After expiry, the next local-dev tool call is skipped and returns a non-error control response with `status: "turn_paused"`.
- ChatGPT returns control to the user without retrying local-dev in the same turn, changing the workflow, or cancelling running background jobs.
- The next user message creates a new assistant turn with a fresh lease. The original workflow resumes unchanged.

## Turn identification

ChatGPT supplies `openai/session`, which identifies the chat rather than an individual assistant turn. Secure Tunnel forwards `X-Request-Id`. For the observed `<request-group>/<request-suffix>` form, calls in the same turn share the request-group prefix; a later assistant turn receives a different prefix. A request ID with no separator is used as supplied.

The server attaches the request-group to the internal MCP metadata `local-dev/turn-request-id` for calls containing `openai/session`. The lease key combines the chat context and that request-group. If the metadata is unavailable, no turn lease can be applied. Scheduled Tasks and Cloudflare/Muse clients are excluded at dispatch.

## Pause response

Example of a pause after a 40-minute lease:

```json
{
  "status": "turn_paused",
  "reason": "interactive_turn_time_limit",
  "requested_tool": "shell.status",
  "tool_call_executed": false,
  "elapsed_seconds": 2412,
  "turn_limit_seconds": 2400,
  "retry_in_same_turn": false,
  "resume_on_next_user_turn": true,
  "preserve_workflow": true,
  "cancel_background_jobs": false
}
```

The response includes instructions to resume the original workflow after the next user message. It does not prescribe user-facing wording.

## Observing long turns

The server logs an `interactive_turn_long_running` audit event on the first continuing call at or after 20 minutes, then when a later call crosses another 10-minute milestone. If a call skips multiple milestones, only the latest observed milestone is recorded. These events do not pause execution. Observation also remains enabled with an unlimited lease.

Audit events include the SHA-256 hash of the lease key (`turnKeyHash`), observed elapsed milliseconds (`turnElapsedMs`), configured limit (`turnLimitMs`, zero for unlimited), and the milestone in minutes (`turnMilestoneMinutes`). The existing `interactive_turn_paused` event also includes the hash, elapsed time, and limit. Group records by hash to count distinct long turns or pauses without storing raw turn-request identifiers.

Review these events together with Secure Tunnel transport errors and user-visible ChatGPT delivery failures when evaluating the limit. A milestone is evidence of a subsequent tool request, not proof that the final assistant message was delivered. A single MCP request timeout is not evidence of a turn-level ChatGPT delivery timeout. The server cannot directly observe every ChatGPT-side message delivery failure.

## Verification

The implementation lives in `src/mcp/turn-lease.ts` and `src/mcp/server.ts`. Focused tests cover configuration, the default 40-minute boundary, disabled limits, per-turn isolation, milestone logging behavior, request metadata, and the non-error pause response. LaunchAgent tests cover forwarding the configuration.

Run the relevant tests, typecheck, and build before deployment. Verify the startup log and a harmless ChatGPT tool call after activation. If a pause appears at an unexpected time, inspect the Secure Tunnel request-group semantics and the effective server setting. If ChatGPT retries after a pause, verify the current server instructions in a fresh chat.

The lease is a transport-safety boundary, not a work-planning heuristic. Do not skip validation or shorten work as the lease approaches expiry.
