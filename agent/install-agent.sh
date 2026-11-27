#!/usr/bin/env bash
# Install the codex-hub agent on Linux or macOS without SSH.
#
# The agent dials the hub and exposes the Codex history on this machine. Use
# "local" as the only host for a hosted hub; use SSH aliases only when this
# machine is the aggregator for other dev machines.
set -euo pipefail

HUB="${CODEX_HUB_AGENT_HUB:-https://codex.hmilab.site}"
TOKEN="${CODEX_HUB_AGENT_TOKEN:-}"
HOSTS="${CODEX_HUB_AGENT_HOSTS:-local}"
BASE_PORT="${CODEX_HUB_AGENT_BASE_PORT:-9100}"
STATE_DIR="${CODEX_HUB_AGENT_DIR:-$HOME/.codex-hub-agent}"
HUB_SSH_ALIAS="${CODEX_HUB_AGENT_HUB_SSH_ALIAS:-}"
HUB_RELAY_PORT="${CODEX_HUB_AGENT_HUB_RELAY_PORT:-18060}"
HUB_PORT="${CODEX_HUB_AGENT_HUB_PORT:-8060}"
SERVICE="auto"
UNINSTALL=0

usage() {
  cat <<'EOF'
Usage: install-agent.sh [options]

  --hub <url>           Hub base URL (default https://codex.hmilab.site)
  --token <token>       Agent token from Settings -> Agents
  --hosts <list>        Comma-separated aliases (default local)
  --base-port <port>    First private app-server port (default 9100)
  --state-dir <path>    Config and logs (default ~/.codex-hub-agent)
  --hub-ssh-alias <a>   Optional ssh alias to the hub origin, homelab only
  --hub-relay-port <p>  Local port for that ssh relay (default 18060)
  --hub-port <port>     Hub origin port for that relay (default 8060)
  --service <mode>      auto, systemd or none (default auto)
  --uninstall           Stop the user service and remove its unit
  -h, --help            Show this help

Examples:
  # Hosted mode: this machine only, no SSH anywhere
  ./install-agent.sh --hub https://hub.example.com --token TOKEN --hosts local

  # Private aggregator: reach dev machines through your ssh config
  ./install-agent.sh --hub https://hub.example.com --token TOKEN \
    --hosts ali,zgca,zgca_gpu
EOF
}

while (($#)); do
  case "$1" in
    --hub) HUB="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --hosts) HOSTS="$2"; shift 2 ;;
    --base-port) BASE_PORT="$2"; shift 2 ;;
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --hub-ssh-alias) HUB_SSH_ALIAS="$2"; shift 2 ;;
    --hub-relay-port) HUB_RELAY_PORT="$2"; shift 2 ;;
    --hub-port) HUB_PORT="$2"; shift 2 ;;
    --service) SERVICE="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_AGENT="$SCRIPT_DIR/codex-hub-agent.mjs"
INSTALLED_AGENT="$STATE_DIR/codex-hub-agent.mjs"
CONFIG_PATH="$STATE_DIR/config.json"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="$UNIT_DIR/codex-hub-agent.service"

stop_agent() {
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user disable --now codex-hub-agent.service >/dev/null 2>&1 || true
  fi
  pkill -f "$INSTALLED_AGENT" >/dev/null 2>&1 || true
}

if ((UNINSTALL)); then
  stop_agent
  rm -f "$UNIT_PATH"
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  echo "stopped codex-hub agent"
  echo "kept state dir: $STATE_DIR"
  exit 0
fi

if [[ -z "$TOKEN" ]]; then
  echo "token is required: create one in Settings -> Agents" >&2
  exit 2
fi
if [[ ! -f "$SOURCE_AGENT" ]]; then
  echo "agent script not found: $SOURCE_AGENT" >&2
  exit 2
fi
NODE="$(command -v node || true)"
if [[ -z "$NODE" ]]; then
  echo "node >= 22 is required on this machine" >&2
  exit 2
fi
if ! "$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  echo "node >= 22 is required; found $("$NODE" -v)" >&2
  exit 2
fi

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
install -m 0755 "$SOURCE_AGENT" "$INSTALLED_AGENT"

"$NODE" -e '
const fs = require("fs");
const [file, hubUrl, token, hosts, basePort, hubSshAlias, hubRelayPort, hubPort] =
  process.argv.slice(1);
const config = {
  hubUrl: hubUrl.replace(/\/+$/, ""),
  token,
  hosts: hosts.split(",").map((value) => value.trim()).filter(Boolean),
  basePort: Number(basePort),
  hubSshAlias,
  hubRelayPort: Number(hubRelayPort),
  hubPort: Number(hubPort),
};
if (!config.hosts.length) throw new Error("hosts is empty");
fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
' "$CONFIG_PATH" "$HUB" "$TOKEN" "$HOSTS" "$BASE_PORT" "$HUB_SSH_ALIAS" "$HUB_RELAY_PORT" "$HUB_PORT"

if [[ "$SERVICE" == "auto" ]]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    SERVICE="systemd"
  else
    SERVICE="none"
  fi
fi

if [[ "$SERVICE" == "systemd" ]]; then
  mkdir -p "$UNIT_DIR"
  cat >"$UNIT_PATH" <<EOF
[Unit]
Description=codex-hub agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment="CODEX_HUB_AGENT_DIR=$STATE_DIR"
ExecStart="$NODE" "$INSTALLED_AGENT"
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable codex-hub-agent.service
  # Re-running the installer must apply the new config, not leave the old
  # process running with stale hosts or a stale token.
  systemctl --user restart codex-hub-agent.service
  echo "installed systemd user service: $UNIT_PATH"
  echo "logs: journalctl --user -u codex-hub-agent -f"
  echo "note: enable at boot with: loginctl enable-linger $USER"
elif [[ "$SERVICE" == "none" ]]; then
  echo "config written: $CONFIG_PATH"
  echo "start manually with:"
  echo "  CODEX_HUB_AGENT_DIR=\"$STATE_DIR\" \"$NODE\" \"$INSTALLED_AGENT\""
else
  echo "unknown service mode: $SERVICE" >&2
  exit 2
fi

echo "hosts: $HOSTS"
