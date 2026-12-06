#!/bin/sh
# Install a user LaunchAgent that makes the Doubao client start with the
# DevTools port at every login. It only writes a plist; it never restarts the
# client now, so it is safe to run while an agent session is active.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ROOT_XML="$(printf '%s' "$ROOT" | sed 's/\&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g')"
LABEL="com.dsh-doubao-dock.bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$(dirname "$PLIST")"
TEMP_PLIST="$(mktemp "$(dirname "$PLIST")/.$LABEL.XXXXXX")"
trap 'rm -f "$TEMP_PLIST"' 0
cat > "$TEMP_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>$ROOT_XML/scripts/doubao-bridge.sh</string>
    <string>--ensure</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/doubao-bridge.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/doubao-bridge.log</string>
</dict>
</plist>
EOF

plutil -lint "$TEMP_PLIST"
mv -f "$TEMP_PLIST" "$PLIST"
echo "Installed $PLIST"
echo "It takes effect at the next login. To enable it for this session, quit Doubao and run:"
echo "  $ROOT/scripts/doubao-bridge.sh"
