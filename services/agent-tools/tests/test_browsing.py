import asyncio
from dataclasses import replace
from types import SimpleNamespace

import pytest

from agent_tools import browsing
from agent_tools.browsing import BrowseRunner, EngineUnavailable, normalize_domains
from agent_tools.security import UnsafeUrlError


def run(coro):
    return asyncio.run(coro)


class FakeAgent:
    def __init__(self, history):
        self.history = history
        self.closed = False
        self.run_args = None

    async def run(self, max_steps, timeout):
        self.run_args = {"max_steps": max_steps, "timeout": timeout}
        return self.history

    async def close(self):
        self.closed = True


def history(**overrides):
    base = dict(
        status="completed",
        success=True,
        text="Found it at https://example.com/x",
        steps=4,
        duration_s=12.345,
        cost_usd=0.02,
        error=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


@pytest.fixture
def captured(monkeypatch):
    seen = {}

    def make_agent(*, task, settings, allowed_domains, workspace):
        seen.update(task=task, allowed_domains=allowed_domains, workspace=workspace)
        seen["agent"] = FakeAgent(seen.get("history") or history())
        return seen["agent"]

    monkeypatch.setattr(browsing, "_make_agent", make_agent)
    return seen


def test_run_returns_summary_and_closes_agent(captured, settings):
    out = run(BrowseRunner(settings).run("find the pricing page", max_steps=5, timeout_s=60))

    assert out == {
        "status": "completed",
        "success": True,
        "result": "Found it at https://example.com/x",
        "truncated": False,
        "steps": 4,
        "duration_s": 12.35,
        "cost_usd": 0.02,
        "error": None,
        "engine": "browser-use",
    }
    assert captured["agent"].closed is True
    assert captured["agent"].run_args == {"max_steps": 5, "timeout": 60}


def test_run_clamps_steps_and_timeout_to_settings(captured, settings):
    runner = BrowseRunner(replace(settings, browse_max_steps=10, browse_timeout_s=120))
    run(runner.run("task", max_steps=500, timeout_s=9999))
    assert captured["agent"].run_args == {"max_steps": 10, "timeout": 120}


def test_start_url_is_validated_and_appended(captured, settings):
    run(BrowseRunner(settings).run("summarise", start_url="https://example.com/a"))
    assert captured["task"].endswith("Start at: https://example.com/a")

    with pytest.raises(UnsafeUrlError):
        run(BrowseRunner(settings).run("summarise", start_url="http://internal.example.com/"))


def test_start_url_must_match_allowed_domains(captured, settings):
    runner = BrowseRunner(settings)
    run(runner.run("t", start_url="https://docs.example.com/", allowed_domains=["*.example.com"]))
    with pytest.raises(ValueError, match="outside allowed_domains"):
        run(runner.run("t", start_url="https://other.org/", allowed_domains=["example.com"]))


def test_requires_llm_key(settings):
    with pytest.raises(EngineUnavailable):
        run(BrowseRunner(replace(settings, anthropic_api_key="")).run("task"))


def test_agent_closed_even_when_run_raises(monkeypatch, settings):
    agent = FakeAgent(None)

    async def boom(max_steps, timeout):
        raise RuntimeError("cdp crashed")

    agent.run = boom
    monkeypatch.setattr(browsing, "_make_agent", lambda **_: agent)
    with pytest.raises(RuntimeError, match="cdp crashed"):
        run(BrowseRunner(settings).run("task"))
    assert agent.closed is True


@pytest.mark.parametrize("bad", ["localhost", "http://x.com", "10.0.0.1", "exa mple.com", ""])
def test_normalize_domains_rejects_invalid(bad):
    with pytest.raises(ValueError):
        normalize_domains([bad])


def test_normalize_domains_lowercases():
    assert normalize_domains(["Example.COM", "*.Docs.io"]) == ["example.com", "*.docs.io"]
    assert normalize_domains(None) is None
