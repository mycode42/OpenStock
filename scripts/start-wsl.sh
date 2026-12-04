#!/usr/bin/env bash
# Run the complete production stack inside WSL so Node, Python, and SQLite
# always use the same Linux environment, even when npm start began in PowerShell.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export OPENSTOCK_WSL=1

python_is_supported() {
    "$1" -c 'import sys; raise SystemExit(0 if (3, 12) <= sys.version_info[:2] < (3, 15) else 1)' >/dev/null 2>&1
}

find_supported_python() {
    if [[ -n "${ALGO_PYTHON_BIN:-}" ]] && python_is_supported "$ALGO_PYTHON_BIN"; then
        printf '%s\n' "$ALGO_PYTHON_BIN"
        return 0
    fi
    for candidate in python3.14 python3.13 python3.12 python3; do
        if command -v "$candidate" >/dev/null 2>&1 && python_is_supported "$candidate"; then
            command -v "$candidate"
            return 0
        fi
    done
    return 1
}

ensure_wsl_python() {
    if find_supported_python >/dev/null; then
        return
    fi
    if ! command -v apt-get >/dev/null 2>&1 || ! command -v apt-cache >/dev/null 2>&1; then
        echo "error: WSL needs Python 3.12, 3.13, or 3.14. Install a supported version and its venv/development packages, then rerun npm start." >&2
        return 1
    fi

    local -a privilege=()
    if [[ "$EUID" -ne 0 ]]; then
        if ! command -v sudo >/dev/null 2>&1; then
            echo "error: WSL needs Python 3.12, 3.13, or 3.14. Install it with apt or configure ALGO_PYTHON_BIN, then rerun npm start." >&2
            return 1
        fi
        privilege=(sudo)
    fi

    echo "Installing WSL Python and build tools for the Algo Trader (sudo may ask for your password)..."
    "${privilege[@]}" apt-get update

    local version package candidate_package=""
    for version in 3.14 3.13 3.12; do
        package="python${version}"
        if apt-cache show "$package" 2>/dev/null | grep -q "^Package: ${package}$" \
            && apt-cache show "${package}-venv" 2>/dev/null | grep -q "^Package: ${package}-venv$" \
            && apt-cache show "${package}-dev" 2>/dev/null | grep -q "^Package: ${package}-dev$"; then
            candidate_package="$package"
            break
        fi
    done

    if [[ -z "$candidate_package" ]]; then
        echo "error: this WSL distribution has no apt package for Python 3.12–3.14. Use a supported Ubuntu release or install a supported Python and rerun npm start." >&2
        return 1
    fi

    "${privilege[@]}" apt-get install -y \
        "$candidate_package" "${candidate_package}-venv" "${candidate_package}-dev" build-essential

    if ! find_supported_python >/dev/null; then
        echo "error: the WSL Python installation did not provide Python 3.12–3.14. Install a supported version and rerun npm start." >&2
        return 1
    fi
}

ensure_wsl_python

node_major=0
node_command="$(command -v node || true)"
if [[ -n "$node_command" && "$node_command" != *.exe && "$node_command" != /mnt/* ]]; then
    node_major="$(node -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
fi

if [[ "$node_major" -lt 22 ]]; then
    NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
        if ! command -v curl >/dev/null 2>&1 && ! command -v wget >/dev/null 2>&1; then
            echo "error: WSL needs curl or wget to install Node.js 22. Install one in the WSL distribution, then rerun npm start." >&2
            exit 1
        fi
        installer="$(mktemp)"
        trap 'rm -f "$installer"' EXIT
        if command -v curl >/dev/null 2>&1; then
            curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh -o "$installer"
        else
            wget -qO "$installer" https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh
        fi
        PROFILE=/dev/null NVM_DIR="$NVM_DIR" bash "$installer"
        rm -f "$installer"
        trap - EXIT
    fi
    # nvm is loaded explicitly because this script is non-interactive.
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    nvm install 22
    nvm use 22
fi

npm_command="$(command -v npm || true)"
if [[ -z "$npm_command" || "$npm_command" == *.exe || "$npm_command" == /mnt/* ]]; then
    echo "error: npm is missing from the WSL Node.js installation." >&2
    exit 1
fi

node_major="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [[ "$node_major" -lt 22 ]]; then
    echo "error: Node.js 22 or newer is required inside WSL." >&2
    exit 1
fi

lock_hash="$(sha256sum package-lock.json | awk '{print $1}')"
install_key="node-${node_major}:${lock_hash}"
install_marker="node_modules/.openstock-wsl-install"
if [[ ! -f "$install_marker" ]] || [[ "$(cat "$install_marker")" != "$install_key" ]]; then
    echo "Installing Linux Node dependencies for the WSL runtime..."
    npm ci
    printf '%s\n' "$install_key" > "$install_marker"
fi

exec npm start
