#!/usr/bin/env bash
# Install a systemd user path unit that triggers herdr-resurrect's boot
# auto-restore the moment herdr's server socket appears — closing the gap where
# a (headless) boot emits no plugin events at all, so restore would otherwise
# wait for the first user interaction. Idempotent; uninstall with
# `systemctl --user disable --now herdr-resurrect.path`.
# Requires Linux + systemd. autoRestore must be enabled in settings.json.
set -euo pipefail

PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node)"
HERDR_BIN="$(command -v herdr)"
HERDR_BIN_DIR="$(dirname "$HERDR_BIN")"
SYSTEMD_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
SOCKET="${HERDR_SOCKET_PATH:-$HOME/.config/herdr/herdr.sock}"
STATE_DIR="${HERDR_PLUGIN_STATE_DIR:-$HOME/.local/state/herdr/plugins/ntindle.herdr-resurrect}"
CONFIG_DIR="${HERDR_PLUGIN_CONFIG_DIR:-$HOME/.config/herdr/plugins/config/ntindle.herdr-resurrect}"

mkdir -p "$SYSTEMD_DIR"

cat > "$SYSTEMD_DIR/herdr-resurrect.service" <<EOF
[Unit]
Description=herdr-resurrect: auto-restore when the herdr server starts

[Service]
Type=oneshot
Environment=HERDR_PLUGIN_EVENT=pane.created
Environment=HERDR_PLUGIN_ROOT=$PLUGIN_ROOT
Environment=HERDR_PLUGIN_STATE_DIR=$STATE_DIR
Environment=HERDR_PLUGIN_CONFIG_DIR=$CONFIG_DIR
Environment=HERDR_SOCKET_PATH=$SOCKET
Environment=HERDR_BIN_PATH=$HERDR_BIN
Environment=PATH=$HERDR_BIN_DIR:/usr/local/bin:/usr/bin:/bin
ExecStart=$NODE_BIN $PLUGIN_ROOT/bin/on-event.js
EOF

# A path unit on the socket retriggers in bursts while the server initializes
# (the socket flaps) and trips systemd's start rate limit, killing both units.
# A cheap timer tick is race-free: on-event.js no-ops when the server is down,
# and the boot lock dedupes everything else.
systemctl --user disable --now herdr-resurrect.path 2>/dev/null || true
rm -f "$SYSTEMD_DIR/herdr-resurrect.path"

cat > "$SYSTEMD_DIR/herdr-resurrect.timer" <<EOF
[Unit]
Description=Tick herdr-resurrect boot-restore/autosave

[Timer]
OnBootSec=10s
OnUnitActiveSec=10s
AccuracySec=1s

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now herdr-resurrect.timer
echo "installed: herdr-resurrect.timer (10s tick) -> service watching $SOCKET"
