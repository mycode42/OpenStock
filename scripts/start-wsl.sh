#!/usr/bin/env bash
# Run the complete production stack inside WSL so Node, Python, and SQLite
# always use the same Linux environment, even when npm start began in PowerShell.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export OPENSTOCK_WSL=1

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
