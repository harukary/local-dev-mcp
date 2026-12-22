# Claude and Gemini through Cloudflare Access

## Purpose and security boundary

Claude and Gemini can connect to the existing loopback MCP server through a dedicated Cloudflare Tunnel and a self-hosted Cloudflare Access application with Managed OAuth. They can share the same protected hostname and Access application. The ChatGPT Secure MCP Tunnel and its subject authorization remain independent.

- MCP URL: `https://<dedicated-hostname>/mcp-claude` (Claude) or `https://<dedicated-hostname>/mcp-gemini` (Gemini). The legacy shared `https://<dedicated-hostname>/mcp` endpoint remains available for backward compatibility and returns the Gemini-safe instruction set for Cloudflare Access requests.
- Cloudflare Access: self-hosted application, Allow policy for the exact intended account, Managed OAuth enabled
- Cloudflare Tunnel: HTTPS traffic forwarded to `http://127.0.0.1:3456` with the origin Host header rewritten to `127.0.0.1`
- local-dev-mcp: verifies the `Cf-Access-Jwt-Assertion` signature, issuer, audience, expiry and RS256 signing algorithm using Cloudflare's published keys
- Development Mac: MCP listener stays bound to the loopback interface

A Tunnel alone provides **no authentication**. Never expose this MCP endpoint through an unprotected public ingress, and do not weaken ChatGPT authorization to connect other clients.

## Cloudflare setup

1. Create a dedicated Access self-hosted application with a policy allowing only the intended exact account address. Do not use Allow Everyone.
2. Enable **Managed OAuth** and Dynamic Client Registration in the Access application's Additional settings. Configure the callback URI allowlist for the clients you intend to use, as described below. Save and re-read the configuration.
3. Copy the application's Audience (AUD) identifier.
4. Create a dedicated Cloudflare Tunnel on the development Mac and publish the hostname to `http://127.0.0.1:3456`; set `httpHostHeader: 127.0.0.1`. The bundled `cloudflare-tunnel.sh` uses `--protocol http2` for the connector-to-Cloudflare leg, avoiding unreliable QUIC/UDP connections on restricted or unstable networks.
5. Store the Tunnel connector token in a private mode 0600 file, such as `~/.cloudflared/local-dev-mcp-claude.token`. Run the separate LaunchAgent with `LOCAL_DEV_MCP_CLOUDFLARE_TUNNEL_ENABLE=1` when using `scripts/install-launchd.sh --activate`. The connector reads the token file rather than placing the token in the LaunchAgent or command-line arguments.
6. Configure the MCP server as described below, then connect the intended client.

### OAuth redirect URIs

For Claude, allow:

```text
https://claude.ai/api/mcp/auth_callback
```

For Gemini, allow the six redirect URI patterns specified by [Google's MCP OAuth guide](https://developers.google.com/connected-apps/mcp/oauth):

```text
https://oauth-redirect.googleusercontent.com/r/*
https://oauth-redirect.googleusercontent.com/a/*
https://oauth-redirect-sandbox.googleusercontent.com/r/*
https://oauth-redirect-sandbox.googleusercontent.com/a/*
https://oauth-redirect-test.googleusercontent.com/r/*
https://oauth-redirect-test.googleusercontent.com/a/*
```

Gemini's dynamic registration can request all six callback types together. Allowing only the single URI displayed in its UI may cause registration to fail. Use these scoped Google-hosted path patterns rather than an unrestricted redirect wildcard. Keep the Access Allow policy restricted to the exact intended user account. Dynamic Client Registration authorizes client registration, not user access; knowing the MCP URL does not grant tool access.

## MCP server setup

Set both non-secret Access settings when generating the server LaunchAgent:

```sh
LOCAL_DEV_MCP_CLOUDFLARE_TEAM_DOMAIN=<team>.cloudflareaccess.com
LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE=<Access-application-AUD>
```

Supply them again when regenerating LaunchAgents. Supplying only one setting is an error. With neither setting present, the existing OpenAI-only HTTP authentication remains in effect. Keep the previously configured ChatGPT Personal and Business Tunnel enable flags when reactivating the service.

## Connect the client

### Claude

Add `https://<dedicated-hostname>/mcp-claude` as a custom connector in Claude and complete the Cloudflare Access OAuth sign-in. This endpoint requires Cloudflare Access JWT authentication and serves `CLOUDFLARE_SERVER_INSTRUCTIONS` without the Gemini-specific media note.

### Gemini

1. Open [Gemini Developer Mode](https://gemini.google.com/devmode) and add a custom MCP connector.
2. Enter `https://<dedicated-hostname>/mcp-gemini`. Leave the OAuth client ID and secret empty when using Dynamic Client Registration.
3. Complete OAuth sign-in with the account authorized by the Cloudflare Access policy. If an earlier registration failed, close the connection form and retry after checking all six redirect URI patterns.
4. Start a new conversation and verify a read-only tool call before using write or automation tools.

This endpoint requires Cloudflare Access JWT authentication and appends the Gemini Web instruction directing the model to inspect project images and videos via Google Drive when available.

Observed on 2026-12-21: in Gemini Web, calling `image.read` (`mode: "preview"`) on `docs/local-dev-mcp-system-overview-ja.png` succeeded on the server (returning preview metadata JSON for a `900×506` JPEG, `116,301` bytes), but the model received only the text JSON and no inline image. Even after temporarily omitting `structuredContent` for `cloudflare` + `image.read` on a restarted server, Gemini still dropped the `ImageContent` block. This matches the Gemini Apps Community report that `mcp_agent` strips `type: "image"` blocks during `verbalizedOutput` conversion ([thread 479529077](https://support.google.com/gemini/thread/479529077/bug-custom-mcp-imagecontent-is-received-by-mcp-agent-but-dropped-before-reaching-the-model?hl=en), posted 2026-11-29). The experimental `structuredContent` strip was reverted because it did not fix Gemini Web delivery.

Both clients use the `cloudflare` tool profile. Project-scoped tools require a server-issued `context_id`. Additional shell approvals cannot be verified independently through these clients, so approval-required commands return `APPROVAL_UNAVAILABLE` without creating a pending request. Commands explicitly permitted by the host project policy remain available. Client-side confirmation and media support depend on the client.

## Inspecting Cloudflare request metadata

Set `LOCAL_DEV_MCP_CLOUDFLARE_REQUEST_DIAGNOSTICS=1` when activating the MCP server to enable diagnostics for **successfully authenticated Cloudflare POST requests only** (`/mcp`, `/mcp-claude`, and `/mcp-gemini`). The default is disabled. Records appear as `[Cloudflare MCP metadata]` in the rotating `logs/mcp-server.log` file, which is mode 0600.

The diagnostic record contains:

- Every accepted HTTP header **name** and a bounded structural summary of non-sensitive values. Non-sensitive strings are recorded only as length and a process-keyed HMAC fingerprint. Known `Mcp-Method` names and strictly formatted `Mcp-Protocol-Version` dates are also shown as safe literal protocol values.
- Explicit redaction for authorization, JWT/assertion, cookies, credentials, emails, client IP addresses, forwarded IP addresses and other sensitive headers. No raw header values are saved.
- The MCP method, including `server/discover` (modern protocol detection), and a redacted fingerprint for unknown methods.
- The JSON-RPC request ID's type, length and fingerprint; top-level and `params` key names; and a bounded, recursive shape of top-level and `params._meta` fields, including nested client info and capabilities extensions.
- Only the top-level **key names** of tool arguments, never the argument values or nested argument contents. Sensitive metadata fields such as messages, prompts, command, tokens and credentials are marked redacted without their values.
- `captureId`, a random server-process identifier. Fingerprints can be compared only within the **same** `captureId` because the HMAC key is regenerated on every restart. No fingerprint secret is written to disk.

To investigate a client conversation identifier, collect multiple tool calls in two different conversations after enabling diagnostics, without restarting the server between them. Compare fingerprints that remain stable within one conversation and differ between conversations. A shared constant may identify only the client or account; a value that changes on every request cannot serve as a persistent conversation ID.

On 2026-11-29, Gemini Neon successfully invoked `project.list` three times across two conversations (two calls in one conversation, one in another). The 22 observed authenticated requests included eight `initialize`, eight `notifications/initialized`, three `tools/list`, and three `tools/call` requests. All three tool calls had the same 21 header names, no `Mcp-Session-Id`, no conversation header, and no top-level or `params._meta`. JSON-RPC IDs and `cf-ray` differed per call. Comparable non-sensitive header fingerprints were otherwise identical. This supports the explicit work-context design; it does not establish that future Gemini versions never supply a conversation ID.

For review, parse only the structured diagnostic JSON following the `[Cloudflare MCP metadata]` prefix. Never print raw server logs, MCP payloads, Cloudflare tokens or user data in the conversation. The diagnostic is a narrowly scoped observation aid and does not change the MCP session or project-selection behavior.

After collection, deactivate diagnostics by regenerating and activating the LaunchAgents without `LOCAL_DEV_MCP_CLOUDFLARE_REQUEST_DIAGNOSTICS=1`. Keep the other active Access and Tunnel settings.

## Cloudflare-authenticated project and work-context selection

The Cloudflare-authenticated tool contract does not rely on a verified client chat ID. After connecting, start a work context with `project.select({ "project_id": "local-dev-mcp" })`. Preserve the returned `context_id` and include it in subsequent project-scoped calls, for example `workspace.read({ "context_id": "ctx_...", "path": "README.md" })`. A new `project.select` without that ID creates a separate context. The project and working directory remain fixed for the lifetime of each context; supplying the existing ID only reloads the same scope's instructions. To work on another project or worktree, create a new context. Missing, revoked, or unauthorized IDs are rejected rather than selecting a shared default project. Removing a registered project invalidates its cleared work-context handles permanently; selecting another project requires a new handle.

Cloudflare-authenticated clients receive the same dedicated `tools/list` schema. ChatGPT attachment ingestion (`artifact.receive`) and resource links (`artifact.link` and `resources/read`) are unavailable through this contract. Direct scoped `workspace.*`, `image.read`, and `artifact.read` are exposed, subject to server feature settings and client capabilities. The complete server-side contract is documented in [work contexts](claude-work-context-design.md).

## Connection verification

- Verify the Access application's intended hostname, restrictive policy, audience, Managed OAuth setting and the callback URI allowlist for each enabled client.
- Confirm unauthenticated remote and loopback MCP calls are rejected.
- Verify an invalid Cloudflare JWT, wrong issuer, wrong audience and expired JWT are rejected.
- After changing the Cloudflare Access team domain or MCP hostname, inspect the current OAuth discovery issuer, authorization/token endpoint hosts, Access application audience, and callback URI allowlists for each client. Existing connector OAuth credentials may be tied to the former issuer or resource; disconnect and re-add the custom connector at the current MCP URL if a fresh Reconnect still shows an expired connection request. Do not reuse an OAuth consent URL from an earlier attempt.
- Verify each configured client can call a read-only tool after OAuth sign-in, select a project, and reuse its handle for subsequent reads. Confirm that a missing or revoked context fails and that a command requiring additional approval cannot create or execute a pending approval. If possible, verify that an account outside the Access Allow policy is denied.
- Verify the original ChatGPT Secure MCP Tunnel still accepts an actual ChatGPT MCP tool call.

The older server SDK may not recognize the modern `server/discover` request. Modern MCP clients can probe it and then fall back to the legacy initialize handshake. An unsuccessful discovery probe is not proof of a failed authenticated tool call; compare the subsequent client requests and actual tool results.
