#!/bin/bash
# Build, install and open the app on the phone connected with USB debugging, with the computer's workbench
# server reachable on the phone as http://localhost:8790 (adb reverse). Starts sync_server.py if it isn't running.
set -euo pipefail
cd "$(dirname "$0")"
ADB="$(command -v adb || echo "${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb")"
"$ADB" get-state >/dev/null 2>&1 || { echo "No phone found: plug it in and allow USB debugging."; exit 1; }
[ -f build/PenPlotter.apk ] && [ "${1:-}" != "--rebuild" ] || ./build.sh
"$ADB" install -r build/PenPlotter.apk
"$ADB" reverse tcp:8790 tcp:8790
if ! curl -s -o /dev/null --max-time 2 http://localhost:8790/__sync/state; then
    echo "Starting the workbench server (logs: /tmp/plotter-sync.log)"
    nohup python3 ../sync_server.py > /tmp/plotter-sync.log 2>&1 &
    sleep 1
fi
"$ADB" shell am start -n com.penplotter.app/.MainActivity
echo "Pen Plotter is open on the phone."
