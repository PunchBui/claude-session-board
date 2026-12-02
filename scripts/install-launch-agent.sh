#!/bin/bash
set -euo pipefail

LABEL="com.user.claude-session-board"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/claude-session-board.log"
TARGET="gui/$(id -u)"
# launchd starts agents with a bare PATH; child processes (claude, and the MCP servers it
# launches via npx/node) need the node dir and the usual tool dirs to be found.
AGENT_PATH="$(dirname "$NODE"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

if [ "${1:-}" = "uninstall" ]; then
  launchctl bootout "$TARGET/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Removed $LABEL"
  exit 0
fi

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"

ENV_XML="$("$NODE" "$ROOT/scripts/launch-agent-env.js" "$PLIST" "$AGENT_PATH")"

umask 077
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$ROOT/server.js</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
$ENV_XML
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- Prompt runs live in their own process groups; never let a board restart kill them. -->
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF
chmod 600 "$PLIST"

launchctl bootout "$TARGET/$LABEL" 2>/dev/null || true
# bootout returns before launchd has finished removing the job, and bootstrapping too soon
# fails with "5: Input/output error" and leaves the board down. Wait for it to go first.
for _ in $(seq 1 50); do
  launchctl print "$TARGET/$LABEL" >/dev/null 2>&1 || break
  sleep 0.2
done
launchctl bootstrap "$TARGET" "$PLIST"
echo "Installed $LABEL (node: $NODE, PATH: $AGENT_PATH, log: $LOG)"
