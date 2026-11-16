#!/usr/bin/env bash
# Start the Delta India Perpetuals dashboard server
# Usage: ./run.sh [port]  (default: 8099)

set -euo pipefail

PORT="${1:-8099}"
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Starting server on http://localhost:${PORT}"
echo "Serving: ${DIR}"
echo "Press Ctrl+C to stop"
echo

cd "${DIR}"
exec python3 -m http.server "${PORT}"