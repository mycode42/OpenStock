#!/usr/bin/env bash
# One-command Algo setup: Python dependencies and user service definitions.
# Renders units/agents (no root) but does not start them or create .env.
set -euo pipefail

cd "$(dirname "$0")/.."

poetry install --with ai,ml,research

# The research cycles import these at run time; fail here, not in the middle of a night's run.
if ! poetry run python -c "import lightgbm, numpy, sklearn, pandas" 2>/dev/null; then
    echo "error: the Poetry environment is missing research dependencies (lightgbm, numpy, scikit-learn, pandas)." >&2
    echo "       check 'poetry env info -p' and rerun this script." >&2
    exit 1
fi

case "$(uname -s)" in
    Linux)
        poetry run python scripts/install_units.py
        echo "Setup finished. Start services with: systemctl --user enable --now equity options"
        ;;
    Darwin)
        poetry run python scripts/install_launchd.py
        echo "Setup finished. Load the LaunchAgents using the commands printed above."
        ;;
    *)
        echo "error: automatic Algo Trader services are supported on Linux (systemd) and macOS (launchd)." >&2
        exit 1
        ;;
esac
