# local-dev-mcp

[日本語](README_ja.md) · [License](LICENSE) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)


`local-dev-mcp` is an open-source, self-hosted MCP server for privately operating a trusted development workstation from ChatGPT, with optional connections from Claude, Gemini, and Muse. It exposes registered projects through typed project, workspace, git, repository-action, browser, computer, mobile, Todo, artifact, and controlled shell tools.

For ChatGPT, the canonical transport is **OpenAI Secure MCP Tunnel**. The HTTP MCP server listens on loopback only. Claude and Gemini can use a separate HTTPS endpoint protected by Cloudflare Access.

```mermaid
flowchart TD
    C[ChatGPT] --> O[OpenAI Secure MCP Tunnel]
    G[Claude / Gemini] --> A[Cloudflare Tunnel + Access JWT]
    M[Muse] --> T[Tailscale Serve + Bearer token]
    O --> H[Loopback MCP server]
    A --> H
    T --> H
    H --> P[Authenticated tool contracts and context resolution]
    P --> S[Shared tools, project policy and audit]
    S --> W[Registered projects and local devices]
```

| Client | Connection | Project scope | Shell approval |
| --- | --- | --- | --- |
| ChatGPT | [Secure MCP Tunnel](#openai-secure-mcp-tunnel) | Conversation or explicit Scheduled Task scope | Available |
| Claude / Gemini | [Cloudflare Access](docs/claude-cloudflare-access.md) | Explicit `context_id` | Approval-required calls rejected |
| Muse | [Tailscale Serve](docs/muse-tailscale-mcp.md) | Explicit `project_id` | Approval-required calls rejected |
| Local MCP clients | stdio (`pnpm dev`) | Local context | Local approval tools |

## Intended Uses

- inspect and edit source repositories
- run tests, builds, deploy commands, and custom scripts
- operate browser sessions, macOS desktop windows, and mobile devices
- inspect images through MCP inline image content
- transfer generated files from the development host to ChatGPT
- receive normal ChatGPT attachments into a selected project
- keep per-conversation project selection and audit records

## Security Model

The main boundary is the project registry. Only registered project roots are addressable.

Each project can define:

- host and sandbox roots
- denied paths
- write policy
- approval mode
- network policy
- default and maximum command timeouts
- redaction profile

Important runtime rules:

- HTTP MCP binds to `127.0.0.1` only.
- HTTP requests accept loopback `Host` values only, except the configured exact Muse tailnet `Host:port` on `/mcp`, which requires separate Muse Bearer authentication.
- ChatGPT HTTP requests require `X-Local-Dev-MCP-Tunnel-Token`; the independently configured Claude and Gemini path requires a verified Cloudflare Access JWT with a user subject.
- ChatGPT tool calls and resource reads also require `openai/subject` to match the local allowlist when that policy is enabled.
- The local tunnel token is shared only between `tunnel-client` and `local-dev-mcp`.
- The OpenAI Tunnel runtime API key and local tunnel token are never embedded in launchd plist files.
- `shell.run` remains the fallback escape hatch; prefer typed tools whenever possible.
- repositories can opt into fixed-argv actions through `.local-dev/actions.json` and `repo.action.list/read/write`; the host can explicitly pin individual Bitwarden-backed read-only actions, while deployment still requires a verified pushed Git HEAD.
- denied-path checks apply to file reads, writes, artifact transfer, and project-scoped operations. **Desktop Computer Use is different:** it can inspect or manipulate macOS windows beyond the project root; explicit pid/window IDs, a verified work context, and write_policy=allow for mutations are mandatory.
- raw artifact bytes and temporary file download URLs are not written to normal audit logs.

The stdio transport remains available for local MCP clients. HTTP requires the OpenAI Secure Tunnel token on the ChatGPT path; an explicitly configured Cloudflare Access JWT verification path independently authenticates Claude and Gemini. Muse may use an additional private Tailscale Serve HTTPS endpoint with its own Bearer token and project-explicit tool schema. The Cloudflare-authenticated clients share the work-context tool contract, while ChatGPT and Muse retain their own contracts. ChatGPT authorization remains independent. The optional Cloudflare Tunnel is launched over HTTP/2 to avoid repeated QUIC/UDP failures; Cloudflare Access authentication and the dedicated public MCP hostname are configured separately. See [Claude and Gemini through Cloudflare Access](docs/claude-cloudflare-access.md), [Cloudflare Access work contexts](docs/claude-work-context-design.md), and [Muse over Tailscale](docs/muse-tailscale-mcp.md).

## Shell approvals

ChatGPT may show confirmation UI before write or command-execution tools. Review the target project, working directory, and arguments before approval. A pending shell approval is bound to its original project and working directory. The server revalidates that scope and current policy before execution.

Cloudflare Access clients and Muse can run commands that the host project policy allows without additional approval. Commands requiring an approval return `APPROVAL_UNAVAILABLE`; the server does not create an approval request or expose approval tools to those clients. Client-side confirmation alone is not proof of an independently verified human approval. ChatGPT approval is also not the only safety boundary; project and shell-risk policies remain in force.

## Features

Core tool families include:

- `project.*` — select, inspect, and reload registered projects
- `workspace.*` — bounded file listing, reading, searching, and patching
- `git.*` — structured repository status, diff, history, and commit inspection
- `repo.action.*` (optional) — local read/write actions, host-pinned credentialed reads, and verified deployments declared in `.local-dev/actions.json`; list credentialed reads with `host_pinned` and distinguish nonzero exits from timeouts; see [`docs/repo-actions.md`](docs/repo-actions.md)
- `shell.*` — managed shell execution, approvals, background jobs, and cancellation
- `browser.*` (optional) — Chrome DevTools Protocol browser automation
- `computer.*` (optional) — macOS desktop window observation and interaction via Cua Driver (separate from browser profiles); see [computer setup and operation](docs/computer-automation.md)
- `mobile.*` (optional) — physical iPhone control through standalone `roamrunctl` (no RoamRun GUI, WDA or repeated pairing), Simulator via simctl/agent-device and Android via ADB; see [mobile setup and operation](docs/mobile-automation.md)
- `todo.*` — shared Todo Service operations
- `skills.*` — readable project/user/system Skills
- `image.read` — inline image inspection without a custom viewer or public URL
- `artifact.link` — send a lightweight MCP resource link to a local file without embedding file bytes in tool history
- `artifact.read` — compatibility fallback that embeds a local file directly in the MCP tool result
- `artifact.receive` — receive a normal ChatGPT attachment in one MCP call
- `tool.schema` / `tool.usage` — schema refresh and compact usage diagnostics; use `tool.usage({recent_days:7,prefix:"shell."})` for bounded shell execution and polling aggregates, and `tool.usage({recent_days:7})` for authenticated profile counts, response sizes, catalog traffic and measured projection sizes (see [feedback guide](docs/feedback.md))
- `feedback.report` / `feedback.list` / `feedback.update` — durable, host-local issue and improvement tracking across authenticated clients; see the [feedback guide](docs/feedback.md) ([日本語](docs/feedback_ja.md))

## Efficient Tool Usage And Diagnostics

Prefer typed tools over broad shell commands:

- in ChatGPT interactive work, call `project.select` only when changing the selected project/worktree; a repeated selection re-sends agent instructions. ChatGPT Scheduled Tasks must supply `project_id` (and optional `working_dir`) on each project-scoped call
- in the Cloudflare-authenticated tool contract used by Claude and Gemini, a first `project.select` generates a `context_id`; reuse it on each project-scoped call to keep the selected project, working directory and browser profile isolated. This contract uses compact tool descriptions and single-copy text for file reads, searches, listings, Skill reads, project selection, Git output, Shell output/status, patches and selected browser results, while ChatGPT retains its structured results. The authenticated profile, tool capabilities, validation, and ownership checks are unchanged. See [Cloudflare Access work contexts](docs/claude-work-context-design.md)
- ChatGPT and Cloudflare clients receive compact patch receipts (paths, hashes and line counts) for complete successful replacements and exactly matching unified diffs; targeted edits, dry runs, errors and adjusted/incomplete diffs keep their evidence. Use `include_diff: true` for the normal bounded diff response. ChatGPT retains structured receipts and Shell JSON; only an identical command echo is removed from completed commands, async start receipts and timeout errors. Cloudflare `git.inspect` uses lossless file rows with explicit columns, while ChatGPT retains structured file objects. `git.diff` accepts literal file or directory paths, checking changed descendants against project policy. Muse retains its existing result contract.
- `project.select` composes `$CODEX_HOME/AGENTS.md` first and the selected project/worktree `AGENTS.md` second, so project/worktree instructions take precedence on conflicts; ChatGPT returns the full instruction body in `structuredContent` and a compact text fallback; Cloudflare Access returns the complete bounded instructions and work-context handle in a single text block; see [`docs/project-select-agent-instructions.md`](docs/project-select-agent-instructions.md)
- use `project.inspect` rather than filesystem discovery for the active project
- use bounded `workspace.read`, `workspace.list`, and `workspace.search` rather than large shell scans; combine independent reads with `workspace.batch` (256 KiB default / 1 MiB max shared response, 32 KiB default / 128 KiB max per read). Oversized successful batch items can be fetched again with smaller limits and continuation metadata, without dropping the entire item. Inspect remaining partial failures in `tool.usage` (see [`docs/workspace-operations.md`](docs/workspace-operations.md))
- use typed `git.*` tools for common repository inspection
- use `repo.action.list` to discover fixed repository-declared actions; call `repo.action.read` for local reads or host-pinned credentialed probes, and `repo.action.write` for local writes and verified credential-backed deployments
- use `shell.run` for builds, tests, installs, and unsupported or ad-hoc operations; use `repo.action.write` for declared verified deployments
- use `shell.run` with `async=true` for work that may exceed roughly 30 seconds, then poll `shell.status`
- interactive ChatGPT turns use a configurable local-dev lease (40 minutes by default, `LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES=0` disables the limit). Cloudflare clients (Claude and Gemini), Muse, and Scheduled Tasks are exempt. After expiry, the next local-dev call returns `turn_paused` without changing or cancelling the workflow. See [`docs/chatgpt-interactive-turn-lease.md`](docs/chatgpt-interactive-turn-lease.md)
- use `tool.schema` after server/tool changes when ChatGPT has stale action metadata
- report reproducible tool problems or recurring workflow friction through `feedback.report`; review `feedback.list` alongside `tool.usage` weekly, rather than storing raw request/output logs

A typical feedback report is an MCP call to `feedback.report` with `{"kind":"bug","title":"Short symptom","description":"Minimal reproduction steps"}`. Each installation stores reports on its own host; they are not GitHub issues or automatically shared with maintainers. The [feedback guide](docs/feedback.md) covers status updates, deduplication, and a copyable weekly review prompt.

## Browser HTTP Basic Authentication

When an existing website uses an HTTP Basic challenge, pass `http_credentials: { username, password }` to `browser.open` along with its HTTPS URL. See [`docs/browser-http-basic-auth.md`](docs/browser-http-basic-auth.md) for the scoped challenge flow and verification. The browser responds only to server challenges from the **exact URL origin**. It never embeds the credentials in the URL, outputs them, or persists them as a tool setting. Ordinary `browser.open` calls need no credentials. Plain HTTP is supported only for loopback development servers. Do not use this for Cloudflare Access login, which remains a separate authentication boundary.

## Browser Tools

Browser controls use Playwright Core attached to a managed Chrome profile through CDP. Use `browser.snapshot` first to inspect accessible roles and names; its output is a bounded ARIA snapshot (16 KiB by default, 32 KiB maximum), supports query search and offset pagination for long pages, and can be scoped to a locator or iframe. Use `browser.dom` for exact text or HTML from a selected element, including open Shadow DOM or an iframe. `browser.screenshot` provides visual inspection. Once the target is known, use `browser.click`, `browser.type`, or `browser.interact` with a strict Playwright locator; `wait_for` can verify a post-action condition in the same call. A failed or uncertain action is not automatically replayed. `browser.status` provides profile and session information, and `browser.tabs` manages page selection. Arbitrary page JavaScript is an advanced escape hatch: `browser.eval` requires `unsafe: true`. See [Browser runtime operations](docs/browser-runtime.md).

## Browser Profiles

Browser state is isolated by ChatGPT conversation, Cloudflare Access work context,
or Muse project/worktree scope. A ChatGPT conversation keeps its profile across
project changes. Cloudflare Access contexts are bound to one project and working
directory; an invalidated context cannot be reassigned. Different verified contexts
never share a running profile.

Browser operations on the same profile are serialized with a loopback TCP lock.
A disconnected lock probe closes only that connection; it does not release the
profile lock or terminate the MCP server. See [browser runtime operations](docs/browser-runtime.md).

The first browser use in a chat copies the current immutable golden generation.
On `browser.stop`, the server saves the tab URLs, their order, and the active tab,
then allowlisted live probes verify the signed-in account before Chrome exits. The
chat-owned Chrome profile remains on disk, including cookies and local storage. The
next live browser tool call automatically restarts that same profile and restores
the saved tabs. A separate Chrome clone must pass the same probes before the
snapshot can become golden. The current and previous golden generations are retained.

Running managed browsers use a separate inactivity deadline. After 30 minutes
without a browser tool call, the server runs the same live auth probe,
checkpoint, tab-save, and golden-promotion pipeline as `browser.stop`, then
terminates Chrome. A separate maintenance pass runs every 15 minutes. Suspended
profiles are retained for 72 hours; if tracked profile snapshots exceed 8 profiles
or 8 GiB, least-recently-used suspended profiles older than one hour are removed
until the limit is met. Running profiles are never quota-evicted. Server startup
also removes abandoned staging/trash directories older than 15 minutes while
preserving current profiles and both golden generations.

Set `LOCAL_DEV_MCP_BROWSER_IDLE_TIMEOUT_MINUTES` to a positive value up to 1440
to change the suspend deadline. Server startup reconciles stale managed leases,
and SIGINT/SIGTERM drains managed browsers through the same suspend pipeline.
These rules apply only to chat-owned profiles in the browser manifest; ordinary
Chrome profiles and the legacy shared browser are not automatically terminated.

Use `browser.tabs` to inspect the current tab set. `browser.tab.open` creates
and selects a tab, `browser.tab.use` selects an existing target ID, and
`browser.tab.close` closes one explicitly. DOM, click, type, screenshot, and
navigation operations always use that selected target and fail visibly when
no active tab is selected.

The default probe configuration is `config/browser-auth-probes.yaml`. Probe results
store only hashed principals and status metadata; cookies, DOM content, and account
labels are not written to MCP results or manifests. A legacy shared `default` profile
is imported only while its Chrome process is stopped.

## Requirements

- Node.js 22 or newer
- pnpm through Corepack or a compatible pnpm installation
- Git and [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`; on macOS: `brew install ripgrep`) for workspace search
- macOS for the supplied launchd workflow
- OpenAI `tunnel-client` for ChatGPT connectivity
- optional platform-specific tools for browser/mobile workflows

## Setup

Install Node.js 22+, pnpm, Git, and ripgrep (`brew install ripgrep` on macOS), then run:

```bash
git clone https://github.com/harukary/local-dev-mcp.git
cd local-dev-mcp
pnpm install
pnpm run setup
pnpm run doctor
```

`pnpm run setup` registers an authorized project and selects **Mobile, Computer, Browser, and Repository Actions** independently. **All four default to ON.** Disabled tool families are hidden from connected clients and do not require their external command-line tools.

```bash
pnpm run setup --yes --disable mobile,computer
pnpm run setup --yes --enable computer
```

Flags live in the Git-ignored `.env`; registered projects live in `config/projects.local.yaml`. Existing secrets and project registry entries are preserved. Restart the MCP server after changing feature settings. For the complete guided setup and connection options, see [Setup](docs/setup.md). For Computer Use, `computer.status` returns `ready:true` only when the daemon is running and its Accessibility and Screen Recording permissions are granted; see [Computer automation](docs/computer-automation.md).

Choose a connection method:

- ChatGPT: OpenAI Secure MCP Tunnel, described below.
- Claude or Gemini: [Cloudflare Access and Managed OAuth](docs/claude-cloudflare-access.md). Gemini can register the protected MCP URL in Developer Mode using OAuth dynamic client registration; its six Google callback URI patterns must be allowed in Access.
- Muse: [private Tailscale Serve connection](docs/muse-tailscale-mcp.md).
- Local stdio MCP clients: `pnpm dev`.

The project registry controls Shell permissions: `write_policy=allow` permits normal writes, `confirm` requires approval, and `deny` blocks writes. Destructive operations remain subject to approval policy. Recursive `rm` options are recognized as options, not mistaken for hyphenated path segments. Host Shell execution is not OS-sandboxed to the project root; enable it only for trusted clients. Credentialed `shell.run` requires separate approval by default (`credential_approval_mode: always`). A host administrator may explicitly set `credential_approval_mode: project_policy` per trusted project to apply its ordinary shell policy to credential injection as well. This authorizes arbitrary permitted shell commands to receive the Bitwarden token, not just read-only API calls; prefer narrowly scoped Repository Actions where possible. Cloudflare Access clients can use credentialed shell execution only when the host explicitly permits it through `project_policy` and no additional approval is required. Muse cannot use credentialed shell execution. See [Repository Actions](docs/repo-actions.md).

`skills.list`, `skills.read`, and the global agent-instruction source used by `project.select` use `CODEX_HOME`, defaulting to `~/.codex`. The global instruction file is `$CODEX_HOME/AGENTS.md`. Set `LOCAL_DEV_MCP_SKILL_ORIGINS_FILE` to select the skill origin manifest; relative paths resolve under `CODEX_HOME`, and the default is `.haru-context-origins.json`. When generating LaunchAgents, set these environment variables to pass them into the server plist.

## OpenAI Secure MCP Tunnel

### Architecture

```text
ChatGPT Web / Mobile
        │
        │ custom plugin
        ▼
OpenAI Secure MCP Tunnel
        │
        ▼
tunnel-client
        │  X-Local-Dev-MCP-Tunnel-Token
        ▼
127.0.0.1:3456/mcp
        │
        ▼
local-dev-mcp
```

No public MCP hostname, reverse proxy, or inbound firewall rule is required.

### Install tunnel-client

Install the latest official release with checksum verification:

```bash
pnpm tunnel:install
```

The default binary link is:

```text
~/.local-dev-mcp/bin/tunnel-client
```

Set `LOCAL_DEV_MCP_TUNNEL_CLIENT_VERSION` only when a release must be pinned explicitly.

### Private state

Tunnel state is split by ChatGPT context. Personal and Business Tunnel clients can point at the same loopback MCP server while keeping their OpenAI control-plane state separate:

```text
~/.local-dev-mcp/openai-tunnel-personal/
├─ organization-id
└─ tunnel-id

~/.local-dev-mcp/openai-tunnel-business/
├─ organization-id
└─ tunnel-id

~/.openai-tunnels/personal/runtime-api-key
~/.openai-tunnels/business/runtime-api-key

~/.local-dev-mcp/openai-tunnel/mcp-token
~/.local-dev-mcp/allowed-openai-subject  # optional
```

- `organization-id` is the OpenAI organization that owns that Tunnel.
- `tunnel-id` is the Tunnel ID created in OpenAI Platform.
- each `runtime-api-key` belongs to its corresponding Personal or Business control-plane context.
- `mcp-token` is a shared local-hop secret used only between the Tunnel clients and `local-dev-mcp`. It is intentionally not duplicated per Tunnel.
- `allowed-openai-subject` is optional. When present, it enables a single-user `openai/subject` allowlist for HTTP tools and resources. Other subjects fail closed; anonymous requests also fail closed except for the exact ChatGPT Scheduled Task metadata shape documented in [`docs/chatgpt-scheduled-task-mcp-metadata.md`](docs/chatgpt-scheduled-task-mcp-metadata.md). Without subject configuration, the server uses the required Tunnel token only.

Recommended permissions are `0700` for state directories and `0600` for the files they contain. Do not commit these files or paste secret values into logs.

Environment-variable alternatives are supported for automation:

- `LOCAL_DEV_MCP_OPENAI_TUNNEL_ID` / `_FILE`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_ORGANIZATION_ID` / `_FILE`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_API_KEY` / `_FILE`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_TOKEN` / `_FILE`
- `LOCAL_DEV_MCP_ALLOWED_OPENAI_SUBJECT` / `_FILE` (optional; configuring either enables subject enforcement, and the default file `~/.local-dev-mcp/allowed-openai-subject` is auto-detected when present)
- `LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY` (optional override: `enforce` requires subject configuration; `tunnel_only` disables subject restriction while retaining hashed subject auditing)
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_STATE_DIR`
- `LOCAL_DEV_MCP_TUNNEL_CLIENT_BIN`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_HEALTH_ADDR`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_STARTUP_WAIT`
- `LOCAL_DEV_MCP_OPENAI_TUNNEL_LOG_LEVEL`

The direct `scripts/tunnel.sh` defaults are the Personal profile. `scripts/install-launchd.sh` always writes the Personal LaunchAgent and can additionally write the Business LaunchAgent:

```bash
LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE=1 scripts/install-launchd.sh --install-only
```

Default health ports are `127.0.0.1:3460` for Personal and `127.0.0.1:3462` for Business.

### Start and diagnose

Start the loopback HTTP MCP server:

```bash
pnpm server:http
```

With the server running, validate the Tunnel configuration and MCP probe:

```bash
pnpm tunnel:doctor
```

Start the Tunnel client:

```bash
pnpm tunnel
```

By default:

- MCP server: `127.0.0.1:3456`
- tunnel-client health/readiness: `127.0.0.1:3460`

A healthy setup should report the local MCP probe as reachable and Tunnel readiness as `ready`.

HTTP tool and resource authorization writes a privacy-safe audit event to
`logs/audit.jsonl`. The event records `openAiSubjectHash` as
`sha256:<64 lowercase hex characters>` plus `openAiSubjectPresent` and
`openAiSubjectAuthorized`; it never stores the raw subject. Count distinct
authorized subjects in a half-open observation window with:

```bash
pnpm audit:subject-count -- \
  --since 2026-09-17T00:00:00Z \
  --until 2026-09-18T00:00:00Z
```

Pass `--log <path>` more than once when a window spans rotated audit files.

### launchd

Write the canonical LaunchAgents without activating them:

```bash
pnpm launchd:install
```

Activate them:

```bash
pnpm launchd:activate
```

Activation is handed off to an explicit one-shot launchd job (`RunAtLoad`, no `KeepAlive`) before the managed server and Tunnel jobs are restarted. This makes the command safe to invoke through `local-dev-mcp` itself without creating a repeating activation loop; the MCP connection may briefly disconnect while the worker restarts the services. Activation diagnostics are written to `logs/launchd-activate.log` and `logs/launchd-activate-error.log`.

The default jobs are:

```text
io.local-dev-mcp.server
io.local-dev-mcp.openai-tunnel-personal
```

When `LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE=1` is set during install, `io.local-dev-mcp.openai-tunnel-business` is added. Legacy `io.local-dev-mcp.openai-tunnel` and `io.local-dev-mcp.openai-tunnel-personal-mini` jobs are retired and removed during `--activate`.

On a host that uses only the Business Tunnel, set `LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_ENABLE=0` during activation. The Personal Tunnel is enabled by default.

```bash
LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_ENABLE=0 LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE=1 pnpm launchd:activate
```

Before stopping any services, the activation worker checks that all requested jobs have plists and are not disabled in launchd. A policy mismatch fails explicitly while leaving the running services up. If a Tunnel later fails to unload or bootstrap, the worker still attempts the other selected Tunnels and exits nonzero with the failed labels. See [activation recovery](docs/launchd-activation-recovery.md).

The server and Tunnel clients are separate processes, so Tunnel reconnects do not restart the MCP server.

## Add The Plugin In ChatGPT Developer Mode

1. Create the Tunnel in OpenAI Platform.
2. Associate it with the intended ChatGPT account/workspace when the Platform UI requires an association.
3. Start `local-dev-mcp` and `tunnel-client` and confirm Tunnel readiness.
4. Open ChatGPT Developer Mode / Plugins.
5. Create a custom plugin using **Tunnel** as the connection type.
6. Select or enter the Tunnel ID.
7. Use no additional plugin authentication; the private local hop is already protected by the Tunnel token.
8. After a tool-schema change, update the ChatGPT-side snapshot according to scope. USER-scoped Plugins use the normal Refresh flow. For this Business workspace, first refresh the existing published app's actions in place, then read back the actions from a Branch/new chat. See `docs/chatgpt-user-plugin-schema-refresh.md` and `docs/chatgpt-business-app-schema-refresh.md`.

As of 2026-09-20, OpenAI's Help Center still says Business published apps must be recreated and republished for tool/metadata changes, while this workspace has directly accepted an in-place action refresh. Do not make recreation the default here; use it only when refresh is unavailable or fails.

This repository has been end-to-end tested with a Pro developer-mode plugin on both ChatGPT Web and Android Mobile.

## Bidirectional File Transfer

### Development host → ChatGPT

Use `artifact.link` by default when the user needs the actual file:

```text
local file
  → artifact.link
  → MCP ResourceLink (`local-dev-artifact://...`)
  → Secure MCP Tunnel
  → client fetches the original through `resources/read` only when needed
```

`artifact.link` returns only metadata plus the resource URI in the tool result, so large base64 payloads do not accumulate in normal tool-call history. The original file is resolved through MCP `resources/read` when the client chooses to fetch it.

`artifact.read` remains as a compatibility fallback for clients or flows that explicitly require an embedded resource. It base64-embeds the file directly in the tool result and is limited to 6 MiB raw file size per call so the encoded MCP response stays below the Secure Tunnel payload limit. `artifact.link` uses the same 6 MiB raw-file safety limit because the linked resource is later fetched through `resources/read`.

Use `workspace.read` for text inspection and try `image.read` first for image inspection when the user does not need the file itself. Avoid preemptive `artifact.link`/materialization because it adds a transfer step and may introduce approval prompts. Fall back to resource materialization for `preview_unavailable` or a client-side inline-image transport failure only when the source fits the 6 MiB materialization limit. If `image.read` returns `IMAGE_TOO_LARGE`, create or request a smaller local preview instead of sending the oversized original through the Secure Tunnel.

### ChatGPT → development host

`artifact.receive` declares:

```text
_meta["openai/fileParams"] = ["file"]
```

A normal ChatGPT attachment is converted by the ChatGPT host into a temporary authorized file reference containing:

```text
download_url
file_id
mime_type?
file_name?
```

`artifact.receive` downloads and saves it in the **same MCP tool call**. No base64 chunk loop is needed.

Default destination behavior:

- unique file under `generated/uploads/`
- optional explicit project-relative `destination`
- existing files are never overwritten

Receive-side protections include:

- HTTPS-only source URLs
- rejection of loopback/local-network destinations resolved from the source URL
- redirect target revalidation
- project-root and denied-path enforcement
- no symlink traversal in destination parents
- streaming SHA-256 calculation
- 512 MiB hard receive limit; `LOCAL_DEV_MCP_ARTIFACT_RECEIVE_MAX_BYTES` can reduce it
- temporary download URL omitted from audit logs

The normal-attachment flow has been end-to-end verified on ChatGPT Web and Android Mobile with byte count and SHA-256 matching the original.

## Image Handling

`image.read` is the preferred first path for model-only project-image inspection. It returns model-visible MCP `ImageContent` plus metadata without first turning the image into a user-facing attachment or materialized file. Source images above 8 MiB are currently rejected before preview generation. For accepted sources, default `preview` mode keeps the original inline only when it is at most 512 KiB and within the requested edge limit (900 px by default); otherwise supported PNG/JPEG/WebP images are downscaled to a JPEG preview. Explicit `full` mode is capped at 6 MiB raw image size to keep the encoded response below the Secure Tunnel payload limit. If preview creation is unavailable, the result can contain metadata without inline ImageContent. It does not create an HTTP image cache, public URL, or custom ChatGPT viewer.

Modes:

- `preview` — default; large supported images are downscaled when possible
- `full` — return the original image inline
- `metadata` — return metadata without inline bytes

If the user needs the image as a downloadable file, use `artifact.link` by default and `artifact.read` only as an embedded-resource fallback.

## Project Registry

Register only roots that ChatGPT should be allowed to operate.

A project entry controls at least:

- `project_id`
- display name
- host/sandbox roots
- shell and timeout settings
- network/write/approval policy
- denied paths
- redaction profile

Per-conversation project selection is stored through `project.select`. Use `project.current` before a project-sensitive operation when context is uncertain.

## Physical Mobile Automation

Physical iPhones on iOS 27+ use the official standalone `roamrunctl` CLI over Tailscale; **RoamRun.app and Xcode are not required for remote screen control**. Install with `brew tap mh-mobile/tap && brew install mh-mobile/tap/roamrunctl`, then pair once on the same Wi-Fi using `roamrunctl pair control --to <iphone-tailnet-name> --as phone` and approve the code on iPhone Developer Mode. `mobile.list_devices` then shows `roamrunctl:phone`. The new CLI pairing is independent of any old RoamRun GUI pairing.

After `mobile.screenshot`, `mobile.tap`/`swipe`/`type` use the screenshot's short-lived authorization internally (one action per look, no automatic replay). iPhone snapshots contain captions without element geometry, so `mobile.tap_element` is unsupported on physical iPhone. iOS Simulator still uses `agent-device`/simctl; Android continues through ADB. `pnpm run doctor` checks the CLI, saved pairings and other dependencies without touching the phone. See [Mobile automation](docs/mobile-automation.md) for first-time setup, supported features, safe operation and recovery.

## Safety Notes

- keep private state outside registered project roots
- keep generated or local secret material out of Git
- use restrictive file permissions for Tunnel state
- keep denied-path rules current for every registered project
- review ChatGPT write confirmations
- prefer typed tools to arbitrary shell execution
- do not expose the loopback HTTP MCP server through a separate public ingress

## Development

Run the full local checks before committing:

```bash
pnpm run typecheck
pnpm run build
pnpm run test
python3 -m unittest discover -s integrations/muse -p 'test_*.py'
bash -n scripts/server.sh scripts/tunnel.sh scripts/install-launchd.sh scripts/install-openai-tunnel-client.sh
```

After changing the tool surface, increment `TOOL_SCHEMA_VERSION` and follow the scope-specific ChatGPT schema update workflow. For this Business workspace, prefer the existing-app action refresh documented in `docs/chatgpt-business-app-schema-refresh.md`; recreation is a fallback.

## License and Contributions

Source code is provided under the [Apache License 2.0](LICENSE), except where a tracked file states a different license. See [CONTRIBUTING.md](CONTRIBUTING.md) for contributions and [SECURITY.md](SECURITY.md) for private vulnerability reports.
