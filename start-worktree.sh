#!/bin/bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/scripts/project.cjs" dev --backend-port "${1:-3001}" --frontend-port "${2:-5174}"
