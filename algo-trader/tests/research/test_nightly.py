"""research.nightly starts equity and options research together and fails if either one fails."""

from research import nightly


def test_both_research_commands_start_together_and_the_job_succeeds_when_both_do():
    started = []

    def fake_runner(commands):
        started.extend(name for name, *_ in commands)
        return {"equity": 0, "options": 0}

    assert nightly.main([], runner=fake_runner) == 0
    assert started == ["equity", "options"]


def test_the_job_fails_if_either_side_fails():
    assert nightly.main([], runner=lambda commands: {"equity": 0, "options": 3}) == 3
    assert nightly.main([], runner=lambda commands: {"equity": 2, "options": 0}) == 2


def test_the_commands_are_the_research_modules():
    assert nightly.EQUITY_COMMAND[-2:] == ["-m", "research.equity"]
    assert nightly.OPTIONS_COMMAND[-2:] == ["-m", "research.options"]


def test_real_processes_run_concurrently(tmp_path):
    marker = tmp_path / "order.txt"
    slow = ["python3", "-c", f"import time,pathlib; time.sleep(1.5); pathlib.Path({str(marker)!r}).write_text('slow-finished')"]
    fast = ["python3", "-c", "import time; time.sleep(1.5)"]
    start = __import__("time").monotonic()
    results = nightly.run_in_parallel([("slow", slow, {}), ("fast", fast, {})])
    elapsed = __import__("time").monotonic() - start
    assert results == {"slow": 0, "fast": 0}
    assert elapsed < 2.6  # in parallel about 1.6 seconds; run one after the other it would be about 3.2
