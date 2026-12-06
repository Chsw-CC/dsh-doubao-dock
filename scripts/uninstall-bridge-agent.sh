#!/bin/sh
# Remove the login agent installed by install-bridge-agent.sh.
set -eu

LABEL="com.dsh-doubao-dock.bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
rm -f "$PLIST"
echo "Removed $PLIST"
