"""macOS setup repairs or installs the OpenMP library used by XGBoost."""

import os
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / "scripts" / "macos-openmp.sh"


def run_preflight(tmp_path, *, installed, dylib_exists=False):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    prefix = tmp_path / "homebrew" / "opt" / "libomp"
    (prefix / "lib").mkdir(parents=True)
    if dylib_exists:
        (prefix / "lib" / "libomp.dylib").touch()

    uname = bin_dir / "uname"
    uname.write_text("#!/bin/sh\necho Darwin\n", encoding="utf-8")
    uname.chmod(0o755)

    brew_log = tmp_path / "brew.log"
    brew = bin_dir / "brew"
    brew.write_text(
        "#!/bin/bash\n"
        'if [[ "$1" == "--prefix" ]]; then echo "$LIBOMP_PREFIX"; exit 0; fi\n'
        'if [[ "$1" == "list" ]]; then [[ "$BREW_INSTALLED" == "1" ]]; exit; fi\n'
        'if [[ "$1" == "install" || "$1" == "reinstall" ]]; then\n'
        '  echo "$1" >> "$BREW_LOG"\n'
        '  mkdir -p "$LIBOMP_PREFIX/lib"\n'
        '  touch "$LIBOMP_PREFIX/lib/libomp.dylib"\n'
        '  exit 0\n'
        'fi\n'
        'exit 2\n',
        encoding="utf-8",
    )
    brew.chmod(0o755)

    env = os.environ.copy()
    env.update(
        {
            "PATH": f"{bin_dir}:/usr/bin:/bin",
            "LIBOMP_PREFIX": str(prefix),
            "BREW_INSTALLED": "1" if installed else "0",
            "BREW_LOG": str(brew_log),
        }
    )
    result = subprocess.run(
        ["/bin/bash", "-c", 'source "$OPENSTOCK_HELPER"; ensure_macos_xgboost_openmp'],
        env={**env, "OPENSTOCK_HELPER": str(HELPER)},
        capture_output=True,
        text=True,
        check=False,
    )
    operations = brew_log.read_text(encoding="utf-8").splitlines() if brew_log.exists() else []
    return result, operations, prefix


def test_installs_missing_homebrew_libomp(tmp_path):
    result, operations, prefix = run_preflight(tmp_path, installed=False)

    assert result.returncode == 0, result.stderr
    assert operations == ["install"]
    assert (prefix / "lib" / "libomp.dylib").is_file()


def test_repairs_installed_libomp_missing_dylib(tmp_path):
    result, operations, prefix = run_preflight(tmp_path, installed=True)

    assert result.returncode == 0, result.stderr
    assert operations == ["reinstall"]
    assert (prefix / "lib" / "libomp.dylib").is_file()


def test_keeps_complete_libomp_installation(tmp_path):
    result, operations, _ = run_preflight(tmp_path, installed=True, dylib_exists=True)

    assert result.returncode == 0, result.stderr
    assert operations == []
