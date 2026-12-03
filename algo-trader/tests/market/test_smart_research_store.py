"""The market store database also holds transient pair-check research records."""

import sqlite3

from market.store import SQLiteBarStore


def test_market_store_creates_smart_research_pair_check_table(tmp_path):
    database = tmp_path / "algo_market.sqlite3"
    SQLiteBarStore(database)

    with sqlite3.connect(database) as connection:
        columns = {row[1] for row in connection.execute("PRAGMA table_info(smart_research_pair_check)")}
        indexes = {row[1] for row in connection.execute("PRAGMA index_list(smart_research_pair_check)")}

    assert {"symbol", "entry_timestamp", "buy_status", "exit_timestamp", "sell_status", "result_json"} <= columns
    assert "smart_research_pair_check_lookup" in indexes
