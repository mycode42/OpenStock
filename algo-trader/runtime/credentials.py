from __future__ import annotations

import os
from collections.abc import Mapping

EQUITY = ("ALPACA_EQUITY_API_KEY", "ALPACA_EQUITY_API_SECRET", "ALPACA_EQUITY_ACCOUNT_ID")
SMART = ("ALPACA_SMART_API_KEY", "ALPACA_SMART_API_SECRET", "ALPACA_SMART_ACCOUNT_ID")
MOMENTUM = ("ALPACA_MOMENTUM_API_KEY", "ALPACA_MOMENTUM_API_SECRET", "ALPACA_MOMENTUM_ACCOUNT_ID")
LLM_KEYS = {
    "openai": "OPENAI_API_KEY", "anthropic": "ANTHROPIC_API_KEY", "groq": "GROQ_API_KEY",
    "deepseek": "DEEPSEEK_API_KEY", "google": "GOOGLE_API_KEY", "gigachat": "GIGACHAT_API_KEY", "xai": "XAI_API_KEY",
}
SERVICE_REQUIREMENTS = {
    "equity": EQUITY, "options": EQUITY, "health": EQUITY, "options-history-capture": EQUITY,
    "smart": SMART, "momentum-paper": MOMENTUM,
    "equity-research": (*EQUITY, "LLM_PROVIDER_KEY"),
    "llm-driven": (*EQUITY, "LLM_PROVIDER_KEY"), "llm-digest": (*EQUITY, "LLM_PROVIDER_KEY"),
    "alpaca-equity-history-backfill": ("ALPACA_MANUAL_API_KEY", "ALPACA_MANUAL_API_SECRET"),
    "alpaca-options-volume-finalize": EQUITY,
    "theta-pipeline": ("THETA_DATA_API_KEY",), "rotate-logs": (),
}

def required_credentials(service: str, env: Mapping[str, str] | None = None) -> tuple[str, ...]:
    if service not in SERVICE_REQUIREMENTS:
        raise ValueError(f"unknown Algo Trader service: {service}")
    env = os.environ if env is None else env
    required = []
    for key in SERVICE_REQUIREMENTS[service]:
        if key == "LLM_PROVIDER_KEY":
            provider = str(env.get("LLM_PROVIDER", "OpenAI")).strip().lower()
            key = LLM_KEYS.get(provider, "")
            if not key:
                required.append("LLM_PROVIDER")
                continue
        required.append(key)
    return tuple(required)

def missing_credentials(service: str, env: Mapping[str, str] | None = None) -> tuple[str, ...]:
    env = os.environ if env is None else env
    return tuple(key for key in required_credentials(service, env) if not str(env.get(key, "")).strip())
