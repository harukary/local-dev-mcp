# Artifact lifecycle

The MCP server owns its generated temporary files, not the project's application data or deliverables. It stores them under the selected project's or working directory's private, Git-ignored `.local-dev-mcp/artifacts/`. The directory is initialized lazily with a store-owned `.gitignore`; an unrecognized existing store is rejected.

| Location | Purpose | Retention |
| --- | --- | --- |
| `tmp/computer/` | Computer screenshots | 24 hours |
| `tmp/mobile/` | Mobile screenshots | 24 hours |
| `tmp/uploads/` | Default ChatGPT attachment receipt | 7 days |
| `tmp/staging/` | Incomplete screenshot and delivery writes | Normally removed immediately; stale files after 24 hours |
| `shared/<sha256>/<filename>` | Copy preserved by ChatGPT user delivery | Not automatically deleted |
| Explicit project destinations outside the store | Project assets and deliverables | Project-owned |

Browser inspection screenshots remain transient and are deleted after reading. Upload staging files in the managed uploads directory are normally removed immediately; stale partial uploads there are cleaned after 24 hours. An explicit receive destination outside the store is not managed.

## AI usage contract

All MCP client profiles receive these rules in server instructions. Relevant tool descriptions repeat the rule, and file metadata includes `temporary: true` and UTC `expires_at` for temporary files (otherwise false and null). Move or copy files needed later to appropriate persistent project paths before expiration. Never use temporary paths as dependencies in code, documentation, or persistent configuration. Do not preserve unnecessary files. Preserve QA evidence or project assets only when required.

For user-facing ChatGPT attachments, call `artifact.link` (default `purpose=delivery`): if the source is temporary, the server snapshots its bytes to `shared/` before issuing a resource link. Repeated delivery of identical bytes with the same filename reuses the copy. For a model-only resource fallback, use `purpose=preview`; this neither preserves the file nor extends its deadline. Continue to prefer inline `image.read` for inspection. The 6 MiB transfer limit is unchanged. Other clients keep their existing transfer permissions; this change does not enable ChatGPT-only tools.

Shared copies survive temporary cleanup, not worktree deletion, project removal, host failure or manual deletion. Files needed for long-term project work should be stored at a normal project-owned persistent location. A link to a normal project file still refers to that file, not a new copy. The resource URI is relative to the registered project root (including the worktree prefix if present).

## Cleanup and safety

Startup and hourly maintenance sweep only the fixed managed temporary directories of registered projects and working directories previously recorded in each registered project's private store. No full repository scan, additional daemon, database or scheduled task is required. Expiration is based on file modification time at completion; reads do not renew it. Removal occurs on the next sweep after expiry. Temporary directories are private (0700), and completed managed files are owner-only (0600). Files are published without overwrite after completion. In-process active writes are skipped; stale unfinished files are eligible after their retention period. Maintenance does not follow symlinks, recursively delete user directories, or traverse outside a registered project. Errors are logged as counts without filenames and do not stop the server.

Legacy `generated/local-dev-mcp/` and `generated/uploads/` are left untouched because existing links or project files may still reference them. New automatic writes no longer use those paths. Old artifacts may be removed separately after their references are checked.

No automatic capacity-based eviction or automatic cleanup of `shared/` is performed. `shared/` is for explicit delivery, not routine evidence collection. Each host stores its own local artifacts; Git synchronizes source code, not private artifact data.
