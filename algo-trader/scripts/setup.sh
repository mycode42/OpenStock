#!/usr/bin/env bash
# One-command Algo setup: install Poetry/Python dependencies and activate
# user-scope OS services. Services idle safely until their paper credentials exist.
set -euo pipefail

cd "$(dirname "$0")/.."

ENV_FILE="$(cd .. && pwd)/.env"
if [[ ! -e "$ENV_FILE" ]]; then
    (umask 077; : > "$ENV_FILE")
    echo "Created empty $ENV_FILE; add paper credentials after OpenStock starts."
fi

PYTHON_CANDIDATES=()
if [[ -n "${ALGO_PYTHON_BIN:-}" ]]; then
    PYTHON_CANDIDATES+=("$ALGO_PYTHON_BIN")
fi
for command_name in python3.12 python3; do
    if command -v "$command_name" >/dev/null 2>&1; then
        PYTHON_CANDIDATES+=("$(command -v "$command_name")")
    fi
done

# Versioned Homebrew installs can be present without their bin directory on PATH.
if command -v brew >/dev/null 2>&1; then
    brew_python_prefix="$(brew --prefix python@3.12 2>/dev/null || true)"
    if [[ -n "$brew_python_prefix" ]]; then
        PYTHON_CANDIDATES+=("$brew_python_prefix/bin/python3.12")
    fi
fi
PYTHON_CANDIDATES+=(
    /opt/homebrew/opt/python@3.12/bin/python3.12
    /usr/local/opt/python@3.12/bin/python3.12
    /Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12
    /usr/local/bin/python3.12
    /usr/bin/python3.12
)

PYTHON_BIN=""
for candidate in "${PYTHON_CANDIDATES[@]}"; do
    if [[ -x "$candidate" ]] && "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info[:2] == (3, 12) else 1)' 2>/dev/null; then
        PYTHON_BIN="$candidate"
        break
    fi
done

# Python 3.14 is not compatible with this Algo Trader environment yet. On macOS,
# install the pinned 3.12 runtime side by side instead of rejecting an otherwise
# working Homebrew installation or changing the user's `python3` command.
if [[ -z "$PYTHON_BIN" && "$(uname -s)" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    if ! brew list --versions python@3.12 >/dev/null 2>&1; then
        echo "Python 3.12 is required by Algo Trader; installing it with Homebrew..."
        if ! brew install python@3.12; then
            echo "error: Homebrew could not install python@3.12." >&2
            exit 1
        fi
    fi
    brew_python_prefix="$(brew --prefix python@3.12 2>/dev/null || true)"
    if [[ -n "$brew_python_prefix" && -x "$brew_python_prefix/bin/python3.12" ]] \
        && "$brew_python_prefix/bin/python3.12" -c 'import sys; raise SystemExit(0 if sys.version_info[:2] == (3, 12) else 1)' 2>/dev/null; then
        PYTHON_BIN="$brew_python_prefix/bin/python3.12"
    fi
fi

if [[ -z "$PYTHON_BIN" ]]; then
    found_python=""
    if command -v python3 >/dev/null 2>&1; then
        found_python=" Found $(python3 --version 2>&1) at $(command -v python3)."
    fi
    echo "error: Python 3.12 is required but was not found.$found_python" >&2
    echo "       On macOS, install Homebrew or run 'brew install python@3.12'. Otherwise set ALGO_PYTHON_BIN to Python 3.12, then rerun npm start." >&2
    exit 1
fi

POETRY_VERSION="${POETRY_VERSION:-2.5.1}"
POETRY_BIN_DIR="${POETRY_HOME:-$HOME/.local}/bin"
export PATH="$POETRY_BIN_DIR:$PATH"
if ! command -v poetry >/dev/null 2>&1; then
    command -v curl >/dev/null 2>&1 || { echo "error: curl is required to install Poetry." >&2; exit 1; }
    echo "Installing Poetry $POETRY_VERSION for the current user..."
    curl -sSL https://install.python-poetry.org | "$PYTHON_BIN" - --version "$POETRY_VERSION"
fi

poetry --version | grep -Eq 'version 2\.' || {
    echo "error: Poetry 2.x is required; found: $(poetry --version 2>&1)" >&2
    echo "       Set POETRY_VERSION to a supported 2.x version and rerun." >&2
    exit 1
}

poetry env use "$PYTHON_BIN"
poetry install --with ai,ml,research --no-interaction --no-ansi

# Create the coordinator's empty paper state before the dashboard reads it.
# This lets a new install explain missing account credentials instead of
# failing on a database path that has not been created by the first scan yet.
poetry run python -c "from portfolio.state_store import AlgoStateStore; from runtime.paths import DATA_DIR; AlgoStateStore(DATA_DIR / 'algo_state.sqlite3').load()"
echo "Algo coordinator state database is ready."

# The research cycles import these at run time; fail here, not in the middle of a night's run.
if ! poetry run python -c "import lightgbm, numpy, sklearn, pandas" 2>/dev/null; then
    echo "error: the Poetry environment is missing research dependencies (lightgbm, numpy, scikit-learn, pandas)." >&2
    echo "       check 'poetry env info -p' and rerun this script." >&2
    exit 1
fi

case "$(uname -s)" in
    Linux)
        poetry run python scripts/install_units.py
        systemctl --user daemon-reload
        systemctl --user enable equity.service options.service
        systemctl --user enable smart.timer momentum-paper.timer health.timer options-history-capture.timer alpaca-equity-history-backfill.timer rotate-logs.timer
        for unit in equity.service options.service; do
            if systemctl --user is-active --quiet "$unit"; then
                systemctl --user restart "$unit"
            else
                systemctl --user start "$unit"
            fi
        done
        systemctl --user start smart.timer momentum-paper.timer health.timer options-history-capture.timer rotate-logs.timer
        systemctl --user start alpaca-equity-history-backfill.timer
        systemctl --user start --no-block alpaca-equity-history-backfill.service
        echo "Algo Trader daemons and core timers are active. Account jobs wait safely for their paper credentials."
        ;;
    Darwin)
        poetry run python scripts/install_launchd.py
        uid="$(id -u)"
        domain="gui/$uid"
        for name in equity options scheduler; do
            label="com.openstock.algo.$name"
            plist="$HOME/Library/LaunchAgents/$label.plist"
            if launchctl print "$domain/$label" >/dev/null 2>&1; then
                launchctl kickstart -k "$domain/$label"
            else
                launchctl bootstrap "$domain" "$plist"
            fi
        done
        echo "Algo Trader daemons and the Eastern-time scheduler are active. Account jobs wait safely for their paper credentials."
        ;;
    *)
        echo "error: automatic Algo Trader services are supported on Linux (systemd) and macOS (launchd)." >&2
        exit 1
        ;;
esac
