"""Alpaca paper client for the Smart account. Paper only; the account ID must match the configured one."""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone

import requests

from broker.order_guard import check_order
from market.quotes import parse_quote
from smart import config


class SmartAccountMismatchError(RuntimeError):
    """The Smart keys do not resolve to the configured paper account."""


class SmartAlpaca:
    def __init__(self, session: requests.Session | None = None) -> None:
        self.key = os.getenv("ALPACA_SMART_API_KEY", "").strip()
        self.secret = os.getenv("ALPACA_SMART_API_SECRET", "").strip()
        self.account_id = os.getenv("ALPACA_SMART_ACCOUNT_ID", "").strip()
        base = (os.getenv("ALPACA_SMART_BASE_URL") or config.PAPER_BASE_URL).strip().rstrip("/")
        if not (self.key and self.secret and self.account_id):
            raise RuntimeError("Smart requires ALPACA_SMART_API_KEY, ALPACA_SMART_API_SECRET, and ALPACA_SMART_ACCOUNT_ID")
        if base != config.PAPER_BASE_URL:
            raise RuntimeError("Smart is paper-only; ALPACA_SMART_BASE_URL must be the Alpaca paper endpoint")
        self.base = base
        self.session = session or requests.Session()
        self.headers = {"APCA-API-KEY-ID": self.key, "APCA-API-SECRET-KEY": self.secret, "Content-Type": "application/json"}

    def _get(self, url: str, **kwargs):
        response = self.session.get(url, headers=self.headers, timeout=15, **kwargs)
        response.raise_for_status()
        return response.json()

    def verify_account(self) -> dict:
        account = self._get(f"{self.base}/account")
        identifiers = {str(account.get(field, "")).strip() for field in ("id", "account_number") if account.get(field)}
        if self.account_id not in identifiers:
            raise SmartAccountMismatchError("Smart credentials do not resolve to ALPACA_SMART_ACCOUNT_ID")
        if str(account.get("status", "")).upper() != "ACTIVE" or account.get("trading_blocked"):
            raise RuntimeError("Smart Alpaca paper account is not active and unblocked")
        return account

    def positions(self) -> list[dict]:
        rows = self._get(f"{self.base}/positions")
        if not isinstance(rows, list):
            raise ValueError("Smart positions response is malformed")
        return rows

    def open_orders(self) -> list[dict]:
        rows = self._get(f"{self.base}/orders", params={"status": "open", "limit": 500})
        if not isinstance(rows, list):
            raise ValueError("Smart orders response is malformed")
        return rows

    def order_by_client_id(self, client_order_id: str) -> dict | None:
        response = self.session.get(
            f"{self.base}/orders:by_client_order_id", headers=self.headers,
            params={"client_order_id": client_order_id}, timeout=15,
        )
        if response.status_code == 404:
            return None
        response.raise_for_status()
        return response.json()

    def market_clock(self) -> dict:
        """Return Alpaca's authoritative market clock for the configured paper account."""
        payload = self._get(f"{self.base}/clock")
        if not isinstance(payload, dict) or not isinstance(payload.get("is_open"), bool):
            raise ValueError("Smart market clock response is malformed")
        return payload

    def market_calendar(self, day: str) -> dict | None:
        """Return Alpaca's calendar row for a date, or None on a closed day."""
        payload = self._get(f"{self.base}/calendar", params={"start": day, "end": day})
        if not isinstance(payload, list):
            raise ValueError("Smart market calendar response is malformed")
        for row in payload:
            if isinstance(row, dict) and str(row.get("date", "")) == day:
                return row
        return None

    def bars(self, symbol: str, *, start: datetime, timeframe: str = "1Day",
             end: datetime | None = None, adjustment: str = "all") -> list[dict]:
        """Return Alpaca bars oldest first for daily history or a bounded intraday window."""
        rows: list[dict] = []
        token = None
        for _ in range(20):
            params = {"timeframe": timeframe, "start": start.isoformat(), "limit": 10000,
                      "adjustment": adjustment, "feed": "sip"}
            if end is not None:
                params["end"] = end.isoformat()
            if token:
                params["page_token"] = token
            payload = self._get(f"{config.DATA_BASE_URL}/stocks/{symbol}/bars", params=params)
            rows.extend(payload.get("bars") or [])
            token = payload.get("next_page_token")
            if not token:
                return rows
        raise RuntimeError("Smart bar pagination exceeded 20 pages")

    def bid_ask(self, symbol: str, *, max_age_seconds: int = 120) -> tuple[float, float]:
        payload = self._get(f"{config.DATA_BASE_URL}/stocks/{symbol}/quotes/latest", params={"feed": "sip"})
        parsed = parse_quote(payload.get("quote") or {})
        age = (datetime.now(timezone.utc) - parsed["timestamp"]).total_seconds()
        if age < 0 or age > max_age_seconds:
            raise ValueError(f"quote for {symbol} is stale ({age:.0f}s)")
        if parsed["bid"] <= 0 or parsed["ask"] < parsed["bid"]:
            raise ValueError(f"no valid two-sided quote for {symbol}")
        return float(parsed["bid"]), float(parsed["ask"])

    def submit_order(self, payload: dict) -> dict:
        body = dict(payload)
        check_order(body, multiplier=1.0)
        response = self.session.post(f"{self.base}/orders", headers=self.headers, json=body, timeout=15)
        response.raise_for_status()
        result = response.json()
        if not isinstance(result, dict) or not result.get("id"):
            raise ValueError("Smart order response omitted its broker order ID")
        return result


def window_start(now: datetime) -> datetime:
    return now - timedelta(days=config.BAR_LOOKBACK_DAYS)
