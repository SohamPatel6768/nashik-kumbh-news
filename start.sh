#!/bin/sh
# Starts the Nashik Kumbh Mela News Sync dashboard and opens it in your browser.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed."
  echo "Install the LTS version from https://nodejs.org/ and run this file again."
  exit 1
fi
PORT="${PORT:-3000}"
export PORT
export OPEN_BROWSER=1
echo "Dashboard: http://127.0.0.1:$PORT   (press Ctrl+C to stop)"
exec node server.js
