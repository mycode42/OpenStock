"""User-scope unit templates render to runnable units with no root settings."""

import sys
from pathlib import Path

from scripts.install_units import ROOT, UNITS, install


def test_rendered_units_have_no_placeholders_or_root_settings(tmp_path):
    written = install(target=tmp_path, python="/venv/bin/python")
    assert {path.name for path in written} == set(UNITS)
    for path in written:
        text = path.read_text(encoding="utf-8")
        assert "{ROOT}" not in text and "{ENV_FILE}" not in text and "{PYTHON}" not in text
        assert "User=" not in text and "Group=" not in text
        if path.suffix == ".timer":
            assert "WantedBy=timers.target" in text
            assert "OnCalendar=" in text and "America/New_York" in text
            continue
        assert "WantedBy=default.target" in text or (ROOT / "ops/systemd" / f"{path.stem}.timer").is_file()
        assert f"WorkingDirectory={ROOT}" in text
        assert f"EnvironmentFile={ROOT.parent / '.env'}" in text
        exec_line = next(line for line in text.splitlines() if line.startswith("ExecStart="))
        assert exec_line.startswith("ExecStart=/venv/bin/python ")
        if path.name in {"equity.service", "options.service"}:
            assert "wait_for_credentials.py" in exec_line
        if path.name in {"health.service", "smart.service", "momentum-paper.service", "options-history-capture.service"}:
            assert "ExecCondition=/venv/bin/python" in text


def test_default_python_is_the_running_interpreter(tmp_path):
    text = install(target=tmp_path)[0].read_text(encoding="utf-8")
    assert f"ExecStart={sys.executable} " in text


def test_smart_timer_runs_once_immediately_when_activated(tmp_path):
    install(target=tmp_path, python="/venv/bin/python")
    text = (tmp_path / "smart.timer").read_text(encoding="utf-8")
    assert "OnActiveSec=1s" in text


def test_production_setup_starts_every_core_timer():
    setup = (ROOT / "scripts" / "setup.sh").read_text(encoding="utf-8")
    enabled = next(line for line in setup.splitlines() if "systemctl --user enable" in line and ".timer" in line)
    started = next(line for line in setup.splitlines() if "systemctl --user start" in line and ".timer" in line)

    for timer in (
        "smart.timer", "momentum-paper.timer", "health.timer", "equity-research.timer",
        "options-history-capture.timer", "alpaca-equity-history-backfill.timer", "rotate-logs.timer",
    ):
        assert timer in enabled
        if timer != "alpaca-equity-history-backfill.timer":
            assert timer in started

    assert "systemctl --user start alpaca-equity-history-backfill.timer" in setup
    assert "systemctl --user start --no-block alpaca-equity-history-backfill.service" in setup
    assert "systemctl --user start smart.service" in setup
