#!/usr/bin/env bash
# Renders the README graphics with a headless Chromium browser. Set BROWSER to override the one found.
set -euo pipefail
cd "$(dirname "$0")"

for candidate in "${BROWSER:-}" "/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
  "/c/Program Files/Google/Chrome/Application/chrome.exe" "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  "$(command -v chromium || true)" "$(command -v google-chrome || true)"; do
  [ -n "$candidate" ] && [ -x "$candidate" ] && browser=$candidate && break
done
: "${browser:?no Chromium browser found, set BROWSER}"

native() { command -v cygpath >/dev/null && cygpath -m "$1" || printf '%s' "$1"; }

for entry in how-it-works:790 heartbeat:660; do
  name=${entry%:*} height=${entry#*:}
  "$browser" --headless --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
    --window-size=1200,"$height" --screenshot="$(native "$PWD/../$name.png")" "file:///$(native "$PWD/$name.html")" 2>/dev/null
  echo "docs/$name.png"
done
