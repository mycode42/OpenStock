from datetime import datetime
from pathlib import Path

import pytest

import scripts.install_launchd as launchd_installer
from scripts.install_launchd import install
from scripts.launchd_scheduler import _command_argv, due_jobs, parse_oncalendar, parse_timers, ready_jobs

ROOT = Path(__file__).resolve().parents[2]


def test_all_existing_timer_schedules_are_supported_and_have_services():
    jobs = parse_timers(ROOT)
    assert {job["name"] for job in jobs} == {path.stem for path in (ROOT / "ops/systemd").glob("*.timer")}
    assert all(job["commands"] for job in jobs)


def test_smart_schedule_covers_weekday_premarket_regular_and_afterhours():
    rules = [parse_oncalendar(value) for value in ("Mon..Fri *-*-* 04..08:*:00", "Mon..Fri *-*-* 09:30..59:00", "Mon..Fri *-*-* 10..19:*:00")]
    assert any(rule.matches(datetime(2026, 12, 3, 8, 59)) for rule in rules)
    assert any(rule.matches(datetime(2026, 12, 3, 9, 30)) for rule in rules)
    assert any(rule.matches(datetime(2026, 12, 3, 19, 59)) for rule in rules)
    assert not any(rule.matches(datetime(2026, 12, 5, 10, 0)) for rule in rules)


def test_hourly_and_four_hour_schedules():
    hourly = parse_oncalendar("*-*-* *:00:00")
    four_hour = parse_oncalendar("*-*-* 00/4:00:00")
    assert hourly.matches(datetime(2026, 12, 3, 16, 0))
    assert not hourly.matches(datetime(2026, 12, 3, 16, 1))
    assert four_hour.matches(datetime(2026, 12, 3, 8, 0))
    assert not four_hour.matches(datetime(2026, 12, 3, 9, 0))


@pytest.mark.parametrize("value", ["*-*-* 20:00:00 UTC", "*-*-1 20:00:00", "Sun..Mon *-*-* 09:00:00"])
def test_unsupported_calendar_syntax_fails_closed(value):
    with pytest.raises(ValueError):
        parse_oncalendar(value)


def test_paid_and_subscription_timers_are_opt_in():
    jobs = parse_timers(ROOT)
    now = datetime(2026, 12, 3, 20, 0)
    enabled = {job["name"] for job in due_jobs(jobs, now, {})}
    assert "equity-research" not in enabled and "theta-pipeline" not in enabled
    configured = {
        "OPENSTOCK_ENABLE_LLM_TIMERS": "1", "OPENSTOCK_ENABLE_THETA_TIMER": "1",
        "ALPACA_EQUITY_API_KEY": "paper-key", "ALPACA_EQUITY_API_SECRET": "paper-secret",
        "ALPACA_EQUITY_ACCOUNT_ID": "paper-account", "OPENAI_API_KEY": "test-key",
        "THETA_DATA_API_KEY": "test-key",
    }
    enabled = {job["name"] for job in due_jobs(jobs, now, configured)}
    assert {"equity-research", "theta-pipeline"} <= enabled


def test_scheduled_account_jobs_wait_for_their_paper_account_credentials():
    jobs = parse_timers(ROOT)
    now = datetime(2026, 12, 3, 10, 0)
    assert "smart" not in {job["name"] for job in due_jobs(jobs, now, {})}
    env = {
        "ALPACA_SMART_API_KEY": "paper-key", "ALPACA_SMART_API_SECRET": "paper-secret",
        "ALPACA_SMART_ACCOUNT_ID": "paper-account",
    }
    assert "smart" in {job["name"] for job in due_jobs(jobs, now, env)}


def test_startup_history_backfill_runs_when_dashboard_keys_exist_but_theta_stays_optional():
    jobs = parse_timers(ROOT)
    pending = {"alpaca-equity-history-backfill", "theta-pipeline"}
    now = datetime(2026, 12, 3, 11, 0)
    env = {"ALPACA_MANUAL_API_KEY": "dashboard-key", "ALPACA_MANUAL_API_SECRET": "dashboard-secret"}

    ready = {job["name"] for job in ready_jobs(jobs, now, env, pending)}
    assert "alpaca-equity-history-backfill" in ready
    assert "theta-pipeline" not in ready

    env.update({"OPENSTOCK_ENABLE_THETA_TIMER": "1", "THETA_DATA_API_KEY": "theta-key"})
    ready = {job["name"] for job in ready_jobs(jobs, now, env, pending)}
    assert {"alpaca-equity-history-backfill", "theta-pipeline"} <= ready


def test_smart_scan_is_ready_on_scheduler_start_outside_its_calendar_minute():
    jobs = parse_timers(ROOT)
    now = datetime(2026, 12, 3, 20, 2)
    env = {
        "ALPACA_SMART_API_KEY": "paper-key", "ALPACA_SMART_API_SECRET": "paper-secret",
        "ALPACA_SMART_ACCOUNT_ID": "paper-account",
    }

    assert "smart" not in {job["name"] for job in due_jobs(jobs, now, env)}
    assert "smart" in {job["name"] for job in ready_jobs(jobs, now, env, {"smart"})}


def test_installer_writes_user_launchagents_without_credentials(tmp_path):
    import plistlib

    test_root = tmp_path / "checkout" / "algo-trader"
    paths = install(target=tmp_path / "LaunchAgents", root=test_root, python="/test/venv/bin/python")
    assert {path.name for path in paths} == {"com.openstock.algo.equity.plist", "com.openstock.algo.options.plist", "com.openstock.algo.scheduler.plist"}
    for path in paths:
        plist = plistlib.loads(path.read_bytes())
        assert plist["RunAtLoad"] is True and plist["KeepAlive"] is True
        assert "ALPACA_API_KEY" not in " ".join(plist["ProgramArguments"])
        assert path.stat().st_mode & 0o777 == 0o600
    assert {path.name for path in (test_root / "data/algo/logs").iterdir()} == {"equity.log", "options.log", "launchd-scheduler.log"}


def test_setup_managed_installer_does_not_print_manual_bootstrap_instructions(tmp_path, monkeypatch, capsys):
    target = tmp_path / "LaunchAgents" / "com.openstock.algo.scheduler.plist"
    monkeypatch.setattr(launchd_installer, "install", lambda: [target])

    assert launchd_installer.main(["--setup-managed"]) == 0

    output = capsys.readouterr().out
    assert "LaunchAgents prepared; setup will load and start them." in output
    assert "No jobs were started" not in output
    assert "launchctl bootstrap" not in output


def test_npm_start_macos_setup_activates_the_installed_agents():
    setup = (ROOT / "scripts" / "setup.sh").read_text(encoding="utf-8")

    assert "scripts/install_launchd.py --setup-managed" in setup
    assert 'launchctl bootstrap "$domain" "$plist"' in setup
    assert 'launchctl kickstart -k "$domain/$label"' in setup
    assert "state = running" in setup
    assert "did not reach running state" in setup
    assert "Algo Trader daemons and the Eastern-time scheduler are active." in setup


def test_scheduled_commands_keep_the_python_executable_for_launchd_exec():
    root = Path("/Users/Trader/Open Stock/algo-trader")
    python = str(root / ".venv" / "bin" / "python")

    command = _command_argv("{PYTHON} -m smart.runner --submit", root, python)

    assert command == [python, "-m", "smart.runner", "--submit"]
