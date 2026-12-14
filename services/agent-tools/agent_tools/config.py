"""Runtime settings, read once from the environment."""

from __future__ import annotations

import os
from dataclasses import dataclass, field


def _bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int, *, minimum: int = 1, maximum: int | None = None) -> int:
    raw = os.environ.get(name, "").strip()
    try:
        value = int(raw) if raw else default
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer, got {raw!r}") from exc
    if value < minimum or (maximum is not None and value > maximum):
        bounds = f">= {minimum}" + (f" and <= {maximum}" if maximum is not None else "")
        raise ValueError(f"{name} must be {bounds}, got {value}")
    return value


@dataclass(frozen=True)
class Settings:
    # Shared secret the Node orchestrator sends as `Authorization: Bearer <token>`.
    token: str = ""
    # Dev-only escape hatch: run without a token. Never set in production.
    allow_no_auth: bool = False
    # Dev-only: let the SSRF guard pass private/loopback targets (e.g. a local test site).
    allow_private_network: bool = False

    max_browser_sessions: int = 2
    max_browse_agents: int = 1
    max_crawl_pages: int = 25
    browse_max_steps: int = 30
    browse_timeout_s: int = 600
    output_cap_chars: int = 40_000

    browser_use_model: str = "claude-opus-5-5"
    anthropic_api_key: str = field(default="", repr=False)

    @property
    def llm_configured(self) -> bool:
        return bool(self.anthropic_api_key)


def load_settings() -> Settings:
    settings = Settings(
        token=os.environ.get("AGENT_TOOLS_TOKEN", "").strip(),
        allow_no_auth=_bool("AGENT_TOOLS_ALLOW_NO_AUTH"),
        allow_private_network=_bool("AGENT_TOOLS_ALLOW_PRIVATE_NETWORK"),
        max_browser_sessions=_int("AGENT_TOOLS_MAX_BROWSER_SESSIONS", 2, maximum=16),
        max_browse_agents=_int("AGENT_TOOLS_MAX_BROWSE_AGENTS", 1, maximum=8),
        max_crawl_pages=_int("AGENT_TOOLS_MAX_CRAWL_PAGES", 25, maximum=200),
        browse_max_steps=_int("AGENT_TOOLS_BROWSE_MAX_STEPS", 30, maximum=200),
        browse_timeout_s=_int("AGENT_TOOLS_BROWSE_TIMEOUT_S", 600, minimum=10, maximum=3600),
        output_cap_chars=_int("AGENT_TOOLS_OUTPUT_CAP_CHARS", 40_000, minimum=1_000),
        browser_use_model=os.environ.get("BROWSER_USE_MODEL", "").strip() or "claude-opus-5-5",
        anthropic_api_key=os.environ.get("ANTHROPIC_API_KEY", "").strip(),
    )
    if not settings.token and not settings.allow_no_auth:
        raise RuntimeError(
            "AGENT_TOOLS_TOKEN is required (set AGENT_TOOLS_ALLOW_NO_AUTH=true only for local dev)"
        )
    return settings
