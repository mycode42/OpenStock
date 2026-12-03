#!/usr/bin/env bash

ensure_macos_xgboost_openmp() {
    [[ "$(uname -s)" == "Darwin" ]] || return 0

    if ! command -v brew >/dev/null 2>&1; then
        echo "error: XGBoost needs Homebrew's OpenMP library to build on macOS." >&2
        echo "       Install Homebrew, then run 'brew install libomp' and rerun npm start." >&2
        return 1
    fi

    local libomp_prefix
    libomp_prefix="$(brew --prefix libomp 2>/dev/null || true)"
    if [[ -z "$libomp_prefix" || ! -f "$libomp_prefix/lib/libomp.dylib" ]]; then
        if brew list --versions libomp >/dev/null 2>&1; then
            echo "Repairing the incomplete Homebrew libomp installation required by XGBoost..."
            if ! brew reinstall libomp; then
                echo "error: could not repair Homebrew libomp. Run 'brew reinstall libomp' and rerun npm start." >&2
                return 1
            fi
        else
            echo "Installing Homebrew libomp required by XGBoost..."
            if ! brew install libomp; then
                echo "error: could not install Homebrew libomp. Run 'brew install libomp' and rerun npm start." >&2
                return 1
            fi
        fi
        libomp_prefix="$(brew --prefix libomp 2>/dev/null || true)"
    fi

    if [[ -z "$libomp_prefix" || ! -f "$libomp_prefix/lib/libomp.dylib" ]]; then
        echo "error: Homebrew libomp is missing libomp.dylib, required to build XGBoost." >&2
        echo "       Check the Homebrew libomp installation, then rerun npm start." >&2
        return 1
    fi
}
