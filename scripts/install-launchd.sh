#!/bin/bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LAUNCH_AGENTS_DIR="${LOCAL_DEV_MCP_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
LABEL_PREFIX="${LOCAL_DEV_MCP_LAUNCHD_LABEL_PREFIX:-io.local-dev-mcp}"
SERVER_LABEL="$LABEL_PREFIX.server"
PERSONAL_TUNNEL_LABEL="$LABEL_PREFIX.openai-tunnel-personal"
BUSINESS_TUNNEL_LABEL="$LABEL_PREFIX.openai-tunnel-business"
CLOUDFLARE_TUNNEL_LABEL="$LABEL_PREFIX.cloudflare-tunnel"
BUSINESS_TUNNEL_ENABLE="${LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_ENABLE:-0}"
PERSONAL_TUNNEL_ENABLE="${LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_ENABLE:-1}"
CLOUDFLARE_TUNNEL_ENABLE="${LOCAL_DEV_MCP_CLOUDFLARE_TUNNEL_ENABLE:-0}"
LEGACY_TUNNEL_LABEL="$LABEL_PREFIX.openai-tunnel"
LEGACY_PERSONAL_MINI_TUNNEL_LABEL="$LABEL_PREFIX.openai-tunnel-personal-mini"
ACTIVATION_LABEL="$LABEL_PREFIX.activate"
DOMAIN="gui/$(id -u)"
MODE="install-only"

usage() {
  cat <<'USAGE'
usage: install-launchd.sh [--install-only|--activate]

Installs separate LaunchAgents for the local-dev-mcp HTTP server and the
OpenAI Secure MCP Tunnel client. An opt-in Cloudflare Tunnel agent is available.
Credential values remain in private files read by wrapper scripts and are
never embedded in plist files.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --install-only) MODE="install-only" ;;
    --activate) MODE="activate" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 64 ;;
  esac
  shift
done

xml_escape() {
  local value="$1"
  value="${value//&/&amp;}"
  value="${value//</&lt;}"
  value="${value//>/&gt;}"
  printf '%s' "$value"
}

env_entry() {
  local key="$1"
  local value="$2"
  printf '    <key>%s</key>\n    <string>%s</string>\n' "$(xml_escape "$key")" "$(xml_escape "$value")"
}

is_enabled() {
  case "$1" in
    1|true|TRUE|yes|YES|on|ON) return 0 ;;
    *) return 1 ;;
  esac
}

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "node is required but was not found in PATH." >&2
  exit 1
fi

NODE_DIR="$(dirname "$NODE_BIN")"
SERVICE_PATH="$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
SERVICE_PORT="${PORT:-3456}"
SUBJECT_POLICY="${LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY:-}"
# Keep the host-approved browser profile grants when reinstalling the agent.
# An explicitly empty environment value clears the policy.
BROWSER_PROFILE_POLICY="${LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY-}"
if [ "${LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY+x}" != x ] && [ -f "$LAUNCH_AGENTS_DIR/$SERVER_LABEL.plist" ]; then
  BROWSER_PROFILE_POLICY="$(plutil -extract EnvironmentVariables.LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY raw -o - "$LAUNCH_AGENTS_DIR/$SERVER_LABEL.plist" 2>/dev/null || true)"
fi
SKILL_ORIGINS_FILE="${LOCAL_DEV_MCP_SKILL_ORIGINS_FILE:-}"
LOG_DIR="${LOCAL_DEV_MCP_LOG_DIR:-$PROJECT_DIR/logs}"
mkdir -p "$LAUNCH_AGENTS_DIR" "$LOG_DIR"

PROJECT_XML="$(xml_escape "$PROJECT_DIR")"
PATH_XML="$(xml_escape "$SERVICE_PATH")"
NODE_XML="$(xml_escape "$NODE_BIN")"
PORT_XML="$(xml_escape "$SERVICE_PORT")"
SERVER_LABEL_XML="$(xml_escape "$SERVER_LABEL")"
PERSONAL_TUNNEL_LABEL_XML="$(xml_escape "$PERSONAL_TUNNEL_LABEL")"
BUSINESS_TUNNEL_LABEL_XML="$(xml_escape "$BUSINESS_TUNNEL_LABEL")"
ACTIVATION_LABEL_XML="$(xml_escape "$ACTIVATION_LABEL")"

write_agent() {
  local label="$1"
  local label_xml="$2"
  local service_script="$3"
  local log_name="$4"
  local extra_env_xml="${5:-}"
  local plist="$LAUNCH_AGENTS_DIR/$label.plist"
  local script_xml log_xml program_prefix_xml=""
  local default_wrapper="$HOME/Applications/LocalDevMCP.app/Contents/MacOS/LocalDevMCP"
  if [ "$label" = "$SERVER_LABEL" ] && [ -x "$default_wrapper" ]; then
    program_prefix_xml="    <string>$(xml_escape "$default_wrapper")</string>"$'\n'
  elif [ -f "$plist" ]; then
    local existing_program
    existing_program="$(plutil -extract ProgramArguments.0 raw -o - "$plist" 2>/dev/null || true)"
    case "$existing_program" in
      *.app/Contents/MacOS/*)
        if [ -x "$existing_program" ]; then
          program_prefix_xml="    <string>$(xml_escape "$existing_program")</string>"$'\n'
        fi
        ;;
    esac
  fi
  script_xml="$(xml_escape "$PROJECT_DIR/scripts/$service_script")"
  log_xml="$(xml_escape "$LOG_DIR/$log_name")"

  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$label_xml</string>
  <key>ProgramArguments</key>
  <array>
$program_prefix_xml    <string>$NODE_XML</string>
    <string>$PROJECT_XML/scripts/run-with-rotating-log.mjs</string>
    <string>$log_xml</string>
    <string>--</string>
    <string>/bin/bash</string>
    <string>$script_xml</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$PROJECT_XML</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$PATH_XML</string>
    <key>PORT</key>
    <string>$PORT_XML</string>
$extra_env_xml
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>ExitTimeOut</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
PLIST
  chmod 600 "$plist"
  plutil -lint "$plist" >/dev/null
  echo "Installed $plist"
}

TUNNEL_LABELS=()
SERVER_EXTRA_ENV=""
if [ -n "$SUBJECT_POLICY" ]; then
  SERVER_EXTRA_ENV="$(env_entry "LOCAL_DEV_MCP_OPENAI_SUBJECT_POLICY" "$SUBJECT_POLICY")"
fi
if [ -n "$BROWSER_PROFILE_POLICY" ]; then
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_BROWSER_PROFILE_POLICY" "$BROWSER_PROFILE_POLICY")"
fi
if [ -n "${CODEX_HOME:-}" ]; then
  SERVER_EXTRA_ENV+="$(env_entry "CODEX_HOME" "$CODEX_HOME")"
fi
if [ -n "$SKILL_ORIGINS_FILE" ]; then
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_SKILL_ORIGINS_FILE" "$SKILL_ORIGINS_FILE")"
fi
if [ -n "${LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES:-}" ]; then
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES" "$LOCAL_DEV_MCP_CHATGPT_TURN_LIMIT_MINUTES")"
fi
if [ -n "${LOCAL_DEV_MCP_CLOUDFLARE_TEAM_DOMAIN:-}" ] || [ -n "${LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE:-}" ]; then
  if [ -z "${LOCAL_DEV_MCP_CLOUDFLARE_TEAM_DOMAIN:-}" ] || [ -z "${LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE:-}" ]; then
    echo "Cloudflare Access requires both team domain and application audience." >&2
    exit 1
  fi
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_CLOUDFLARE_TEAM_DOMAIN" "$LOCAL_DEV_MCP_CLOUDFLARE_TEAM_DOMAIN")"
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE" "$LOCAL_DEV_MCP_CLOUDFLARE_AUDIENCE")"
fi
if [ "${LOCAL_DEV_MCP_CLOUDFLARE_REQUEST_DIAGNOSTICS:-0}" = "1" ]; then
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_CLOUDFLARE_REQUEST_DIAGNOSTICS" "1")"
fi
if [ -n "${LOCAL_DEV_MCP_MUSE_HOST:-}" ] || [ -n "${LOCAL_DEV_MCP_MUSE_TOKEN_FILE:-}" ]; then
  if [ -z "${LOCAL_DEV_MCP_MUSE_HOST:-}" ] || [ -z "${LOCAL_DEV_MCP_MUSE_TOKEN_FILE:-}" ]; then
    echo "Muse requires both LOCAL_DEV_MCP_MUSE_HOST and LOCAL_DEV_MCP_MUSE_TOKEN_FILE." >&2
    exit 1
  fi
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_MUSE_HOST" "$LOCAL_DEV_MCP_MUSE_HOST")"
  SERVER_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_MUSE_TOKEN_FILE" "$LOCAL_DEV_MCP_MUSE_TOKEN_FILE")"
fi
write_agent "$SERVER_LABEL" "$SERVER_LABEL_XML" "server.sh" "mcp-server.log" "$SERVER_EXTRA_ENV"

if is_enabled "$PERSONAL_TUNNEL_ENABLE"; then
  PERSONAL_TUNNEL_STATE_DIR="${LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_STATE_DIR:-$HOME/.local-dev-mcp/openai-tunnel-personal}"
  PERSONAL_TUNNEL_API_KEY_FILE="${LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_API_KEY_FILE:-$HOME/.openai-tunnels/personal/runtime-api-key}"
  PERSONAL_TUNNEL_TOKEN_FILE="${LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_TOKEN_FILE:-$HOME/.local-dev-mcp/openai-tunnel/mcp-token}"
  PERSONAL_TUNNEL_HEALTH_ADDR="${LOCAL_DEV_MCP_OPENAI_TUNNEL_PERSONAL_HEALTH_ADDR:-127.0.0.1:3460}"
  PERSONAL_TUNNEL_EXTRA_ENV="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_STATE_DIR" "$PERSONAL_TUNNEL_STATE_DIR")"
  PERSONAL_TUNNEL_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_API_KEY_FILE" "$PERSONAL_TUNNEL_API_KEY_FILE")"
  PERSONAL_TUNNEL_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_TOKEN_FILE" "$PERSONAL_TUNNEL_TOKEN_FILE")"
  PERSONAL_TUNNEL_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_HEALTH_ADDR" "$PERSONAL_TUNNEL_HEALTH_ADDR")"
  write_agent "$PERSONAL_TUNNEL_LABEL" "$PERSONAL_TUNNEL_LABEL_XML" "tunnel.sh" "openai-tunnel-personal.log" "$PERSONAL_TUNNEL_EXTRA_ENV"
  TUNNEL_LABELS+=("$PERSONAL_TUNNEL_LABEL")
fi

if is_enabled "$BUSINESS_TUNNEL_ENABLE"; then
  BUSINESS_TUNNEL_STATE_DIR="${LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_STATE_DIR:-$HOME/.local-dev-mcp/openai-tunnel-business}"
  BUSINESS_TUNNEL_API_KEY_FILE="${LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_API_KEY_FILE:-$HOME/.openai-tunnels/business/runtime-api-key}"
  BUSINESS_TUNNEL_TOKEN_FILE="${LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_TOKEN_FILE:-$HOME/.local-dev-mcp/openai-tunnel/mcp-token}"
  BUSINESS_TUNNEL_HEALTH_ADDR="${LOCAL_DEV_MCP_OPENAI_TUNNEL_BUSINESS_HEALTH_ADDR:-127.0.0.1:3462}"
  BUSINESS_TUNNEL_EXTRA_ENV="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_STATE_DIR" "$BUSINESS_TUNNEL_STATE_DIR")"
  BUSINESS_TUNNEL_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_API_KEY_FILE" "$BUSINESS_TUNNEL_API_KEY_FILE")"
  BUSINESS_TUNNEL_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_TOKEN_FILE" "$BUSINESS_TUNNEL_TOKEN_FILE")"
  BUSINESS_TUNNEL_EXTRA_ENV+="$(env_entry "LOCAL_DEV_MCP_OPENAI_TUNNEL_HEALTH_ADDR" "$BUSINESS_TUNNEL_HEALTH_ADDR")"
  write_agent "$BUSINESS_TUNNEL_LABEL" "$BUSINESS_TUNNEL_LABEL_XML" "tunnel.sh" "openai-tunnel-business.log" "$BUSINESS_TUNNEL_EXTRA_ENV"
  TUNNEL_LABELS+=("$BUSINESS_TUNNEL_LABEL")
fi

if is_enabled "$CLOUDFLARE_TUNNEL_ENABLE"; then
  CLOUDFLARE_TOKEN_FILE="${LOCAL_DEV_MCP_CLOUDFLARE_TUNNEL_TOKEN_FILE:-$HOME/.cloudflared/local-dev-mcp-claude.token}"
  CLOUDFLARE_EXTRA_ENV="$(env_entry "LOCAL_DEV_MCP_CLOUDFLARE_TUNNEL_TOKEN_FILE" "$CLOUDFLARE_TOKEN_FILE")"
  write_agent "$CLOUDFLARE_TUNNEL_LABEL" "$(xml_escape "$CLOUDFLARE_TUNNEL_LABEL")" "cloudflare-tunnel.sh" "cloudflare-tunnel.log" "$CLOUDFLARE_EXTRA_ENV"
  TUNNEL_LABELS+=("$CLOUDFLARE_TUNNEL_LABEL")
fi

if [ "$MODE" != "activate" ]; then
  echo "LaunchAgents written but not activated."
  exit 0
fi

ACTIVATION_LOG="$LOG_DIR/launchd-activate.log"
ACTIVATION_ERROR_LOG="$LOG_DIR/launchd-activate-error.log"
ACTIVATION_PLIST="$LOG_DIR/.launchd-activate.plist"
: > "$ACTIVATION_LOG"
: > "$ACTIVATION_ERROR_LOG"

# Remove a previously loaded one-shot helper before replacing it. The helper is
# an explicit RunAtLoad LaunchAgent without KeepAlive; launchctl submit is not
# used because submitted jobs get implicit keepalive semantics on macOS.
launchctl bootout "$DOMAIN/$ACTIVATION_LABEL" 2>/dev/null || launchctl remove "$ACTIVATION_LABEL" 2>/dev/null || true

ACTIVATION_WORKER_XML="$(xml_escape "$PROJECT_DIR/scripts/activate-launchd-worker.sh")"
ACTIVATION_PLIST_XML="$(xml_escape "$ACTIVATION_PLIST")"
DOMAIN_XML="$(xml_escape "$DOMAIN")"
LAUNCH_AGENTS_DIR_XML="$(xml_escape "$LAUNCH_AGENTS_DIR")"
LEGACY_TUNNEL_LABEL_XML="$(xml_escape "$LEGACY_TUNNEL_LABEL")"
LEGACY_PERSONAL_MINI_TUNNEL_LABEL_XML="$(xml_escape "$LEGACY_PERSONAL_MINI_TUNNEL_LABEL")"
ACTIVATION_LOG_XML="$(xml_escape "$ACTIVATION_LOG")"
ACTIVATION_ERROR_LOG_XML="$(xml_escape "$ACTIVATION_ERROR_LOG")"
TUNNEL_ARGUMENTS_XML=""
for label in "${TUNNEL_LABELS[@]}"; do
  TUNNEL_ARGUMENTS_XML+="    <string>$(xml_escape "$label")</string>"$'\n'
done

cat > "$ACTIVATION_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$ACTIVATION_LABEL_XML</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$ACTIVATION_WORKER_XML</string>
    <string>$DOMAIN_XML</string>
    <string>$LAUNCH_AGENTS_DIR_XML</string>
    <string>$ACTIVATION_PLIST_XML</string>
    <string>$SERVER_LABEL_XML</string>
    <string>$PORT_XML</string>
    <string>$LEGACY_TUNNEL_LABEL_XML</string>
    <string>$LEGACY_PERSONAL_MINI_TUNNEL_LABEL_XML</string>
    <string>$PERSONAL_TUNNEL_LABEL_XML</string>
$TUNNEL_ARGUMENTS_XML  </array>
  <key>WorkingDirectory</key>
  <string>$PROJECT_XML</string>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$ACTIVATION_LOG_XML</string>
  <key>StandardErrorPath</key>
  <string>$ACTIVATION_ERROR_LOG_XML</string>
</dict>
</plist>
PLIST
chmod 600 "$ACTIVATION_PLIST"
plutil -lint "$ACTIVATION_PLIST" >/dev/null
launchctl bootstrap "$DOMAIN" "$ACTIVATION_PLIST"

echo "Activation handed off to one-shot launchd job $ACTIVATION_LABEL."
echo "Logs: $ACTIVATION_LOG and $ACTIVATION_ERROR_LOG"
