#!/usr/bin/env bash
set -euo pipefail

PORT="${1:-8000}"

echo "Smart Heating Planer UI harness"
echo "Open: http://localhost:${PORT}/dev/card-ui-harness/"
echo "Press Ctrl+C to stop the server."

exec python3 -m http.server "$PORT"
