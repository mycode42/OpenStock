import pytest

from runtime.credentials import missing_credentials


def test_equity_and_options_require_the_shared_equity_paper_account():
    env = {"ALPACA_EQUITY_API_KEY": "key", "ALPACA_EQUITY_API_SECRET": "secret"}
    assert missing_credentials("equity", env) == ("ALPACA_EQUITY_ACCOUNT_ID",)
    env["ALPACA_EQUITY_ACCOUNT_ID"] = "paper-account"
    assert missing_credentials("options", env) == ()


def test_strategy_timers_require_their_own_paper_account_keys():
    assert missing_credentials("smart", {}) == (
        "ALPACA_SMART_API_KEY", "ALPACA_SMART_API_SECRET", "ALPACA_SMART_ACCOUNT_ID",
    )
    assert missing_credentials("momentum-paper", {
        "ALPACA_MOMENTUM_API_KEY": "key", "ALPACA_MOMENTUM_API_SECRET": "secret",
        "ALPACA_MOMENTUM_ACCOUNT_ID": "paper-account",
    }) == ()


def test_llm_provider_key_is_resolved_from_provider_name():
    assert missing_credentials("llm-digest", {
        "ALPACA_EQUITY_API_KEY": "key", "ALPACA_EQUITY_API_SECRET": "secret",
        "ALPACA_EQUITY_ACCOUNT_ID": "paper-account", "LLM_PROVIDER": "Anthropic",
    }) == ("ANTHROPIC_API_KEY",)


def test_alpaca_history_backfill_uses_dashboard_data_credentials_only():
    assert missing_credentials("alpaca-equity-history-backfill", {}) == (
        "ALPACA_MANUAL_API_KEY", "ALPACA_MANUAL_API_SECRET",
    )
    assert missing_credentials("alpaca-equity-history-backfill", {
        "ALPACA_MANUAL_API_KEY": "dashboard-key",
        "ALPACA_MANUAL_API_SECRET": "dashboard-secret",
    }) == ()


def test_unknown_service_fails_closed():
    with pytest.raises(ValueError, match="unknown Algo Trader service"):
        missing_credentials("unreviewed-job", {})
