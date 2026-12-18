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
for command_name in python3.14 python3.13 python3.12 python3; do
    if command -v "$command_name" >/dev/null 2>&1; then
        PYTHON_CANDIDATES+=("$(command -v "$command_name")")
    fi
done

# Versioned Homebrew installs can be present without their bin directory on PATH.
if command -v brew >/dev/null 2>&1; then
    for brew_python_version in 3.14 3.13 3.12; do
        brew_python_prefix="$(brew --prefix "python@$brew_python_version" 2>/dev/null || true)"
        if [[ -n "$brew_python_prefix" ]]; then
            PYTHON_CANDIDATES+=("$brew_python_prefix/bin/python$brew_python_version")
        fi
    done
fi
PYTHON_CANDIDATES+=(
    /opt/homebrew/opt/python@3.14/bin/python3.14
    /usr/local/opt/python@3.14/bin/python3.14
    /opt/homebrew/opt/python@3.13/bin/python3.13
    /usr/local/opt/python@3.13/bin/python3.13
    /opt/homebrew/opt/python@3.12/bin/python3.12
    /usr/local/opt/python@3.12/bin/python3.12
    /Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12
    /usr/local/bin/python3.12
    /usr/bin/python3.12
)

PYTHON_BIN=""
for candidate in "${PYTHON_CANDIDATES[@]}"; do
    if [[ -x "$candidate" ]] && "$candidate" -c 'import sys; raise SystemExit(0 if (3, 12) <= sys.version_info[:2] < (3, 15) else 1)' 2>/dev/null; then
        PYTHON_BIN="$candidate"
        break
    fi
done
if [[ -z "$PYTHON_BIN" ]]; then
    found_python=""
    if command -v python3 >/dev/null 2>&1; then
        found_python=" Found $(python3 --version 2>&1) at $(command -v python3)."
    fi
    echo "error: Python 3.12, 3.13, or 3.14 is required but was not found.$found_python" >&2
    echo "       Install a supported Python version or set ALGO_PYTHON_BIN to its executable path, then rerun npm start." >&2
    exit 1
fi

POETRY_VERSION="${POETRY_VERSION:-2.5.1}"
POETRY_BIN_DIR="${POETRY_HOME:-$HOME/.local}/bin"
export PATH="$POETRY_BIN_DIR:$PATH"
if ! command -v poetry >/dev/null 2>&1; then
    if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
        echo "error: curl or wget is required to install Poetry." >&2
        exit 1
    fi
    echo "Installing Poetry $POETRY_VERSION for the current user..."
    if command -v curl >/dev/null 2>&1; then
        curl -sSL https://install.python-poetry.org | "$PYTHON_BIN" - --version "$POETRY_VERSION"
    else
        wget -qO- https://install.python-poetry.org | "$PYTHON_BIN" - --version "$POETRY_VERSION"
    fi
fi

poetry --version | grep -Eq 'version 2\.' || {
    echo "error: Poetry 2.x is required; found: $(poetry --version 2>&1)" >&2
    echo "       Set POETRY_VERSION to a supported 2.x version and rerun." >&2
    exit 1
}

source scripts/macos-openmp.sh
ensure_macos_xgboost_openmp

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
        if [[ "${OPENSTOCK_WSL:-}" == "1" ]]; then
            echo "WSL detected: Algo Trader services will run under the npm start supervisor."
            exit 0
        fi
        poetry run python scripts/install_units.py
        systemctl --user daemon-reload
        systemctl --user enable equity.service options.service
        systemctl --user enable smart.timer momentum-paper.timer health.timer equity-research.timer options-history-capture.timer alpaca-options-volume-finalize.timer alpaca-equity-history-backfill.timer rotate-logs.timer
        if [[ "${OPENSTOCK_ENABLE_LLM_TIMERS:-}" == "1" ]]; then
            systemctl --user enable llm-driven.timer llm-digest.timer
        fi
        if [[ "${OPENSTOCK_ENABLE_THETA_TIMER:-}" == "1" ]]; then
            systemctl --user enable theta-pipeline.timer
        fi
        for unit in equity.service options.service; do
            if systemctl --user is-active --quiet "$unit"; then
                systemctl --user restart "$unit"
            else
                systemctl --user start "$unit"
            fi
        done
        systemctl --user start smart.timer momentum-paper.timer health.timer equity-research.timer options-history-capture.timer alpaca-options-volume-finalize.timer rotate-logs.timer
        systemctl --user start smart.service
        systemctl --user start alpaca-equity-history-backfill.timer
        systemctl --user start --no-block alpaca-equity-history-backfill.service
        if [[ "${OPENSTOCK_ENABLE_LLM_TIMERS:-}" == "1" ]]; then
            systemctl --user start llm-driven.timer llm-digest.timer
        fi
        if [[ "${OPENSTOCK_ENABLE_THETA_TIMER:-}" == "1" ]]; then
            systemctl --user start theta-pipeline.timer
        fi
        for unit in equity.service options.service smart.timer momentum-paper.timer health.timer equity-research.timer options-history-capture.timer alpaca-options-volume-finalize.timer alpaca-equity-history-backfill.timer rotate-logs.timer; do
            if ! systemctl --user is-active --quiet "$unit"; then
                echo "error: Algo Trader unit did not become active: $unit" >&2
                systemctl --user status --no-pager "$unit" >&2 || true
                exit 1
            fi
        done
        for unit in llm-driven.timer llm-digest.timer theta-pipeline.timer; do
            case "$unit" in
                llm-*.timer) [[ "${OPENSTOCK_ENABLE_LLM_TIMERS:-}" == "1" ]] || continue ;;
                theta-pipeline.timer) [[ "${OPENSTOCK_ENABLE_THETA_TIMER:-}" == "1" ]] || continue ;;
            esac
            if ! systemctl --user is-active --quiet "$unit"; then
                echo "error: enabled Algo Trader timer did not become active: $unit" >&2
                systemctl --user status --no-pager "$unit" >&2 || true
                exit 1
            fi
        done
        echo "Algo Trader daemons and core timers are active. Account jobs wait safely for their paper credentials."
        ;;
    Darwin)
        poetry run python scripts/install_launchd.py --setup-managed
        uid="$(id -u)"
        domain="gui/$uid"
        echo "Loading/restarting the Equity, Options, and scheduler LaunchAgents..."
        for name in equity options scheduler; do
            label="com.openstock.algo.$name"
            plist="$HOME/Library/LaunchAgents/$label.plist"
            if launchctl print "$domain/$label" >/dev/null 2>&1; then
                launchctl kickstart -k "$domain/$label"
            else
                launchctl bootstrap "$domain" "$plist"
            fi
        done
        for name in equity options scheduler; do
            label="com.openstock.algo.$name"
            agent_status=""
            for attempt in {1..30}; do
                agent_status="$(launchctl print "$domain/$label" 2>/dev/null || true)"
                if grep -Eq '^[[:space:]]*state = running$' <<<"$agent_status"; then
                    break
                fi
                sleep 1
            done
            if ! grep -Eq '^[[:space:]]*state = running$' <<<"$agent_status"; then
                echo "error: Algo Trader LaunchAgent did not reach running state: $label" >&2
                launchctl print "$domain/$label" >&2 || true
                exit 1
            fi
            echo "Started LaunchAgent: $label"
        done
        echo "Algo Trader daemons and the Eastern-time scheduler are active. Account jobs wait safely for their paper credentials."
        ;;
    *)
        echo "error: automatic Algo Trader services are supported on Linux (systemd) and macOS (launchd)." >&2
        exit 1
        ;;
esac
