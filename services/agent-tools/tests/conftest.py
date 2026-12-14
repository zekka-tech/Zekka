"""Shared fixtures: fake Scrapling responses and a deterministic DNS resolver."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

import pytest

from agent_tools import security
from agent_tools.config import Settings

PUBLIC_IP = "93.184.215.14"

# hostname -> resolved addresses used by the patched resolver
DNS = {
    "example.com": {PUBLIC_IP},
    "docs.example.com": {PUBLIC_IP},
    "other.org": {PUBLIC_IP},
    "internal.example.com": {"10.0.0.5"},
    "metadata.example.com": {"169.254.169.254"},
    "mapped.example.com": {"::ffff:127.0.0.1"},
}


@pytest.fixture(autouse=True)
def fake_dns(monkeypatch: pytest.MonkeyPatch) -> None:
    async def resolve(host: str, port: int) -> set[str]:
        if host in DNS:
            return DNS[host]
        try:
            # literal IPs resolve to themselves
            security.ipaddress.ip_address(host.strip("[]"))
            return {host.strip("[]")}
        except ValueError:
            raise OSError(f"unknown host {host}") from None

    monkeypatch.setattr(security, "_resolve", resolve)


@pytest.fixture
def settings() -> Settings:
    return Settings(token="test-token", anthropic_api_key="sk-test")


@dataclass
class FakeAnchor:
    href: str
    text: str = ""

    @property
    def attrib(self) -> dict[str, str]:
        return {"href": self.href}

    def get_all_text(self, **_: Any) -> str:
        return self.text


class _Getter:
    def __init__(self, value: Any) -> None:
        self._value = value

    def get(self) -> Any:
        return self._value


@dataclass
class FakeResponse:
    url: str
    status: int = 200
    title: str = "Example"
    body_markdown: str = "# Example\n\nHello world"
    text: str = "Example Hello world"
    anchors: list[FakeAnchor] = field(default_factory=list)
    headers: dict[str, str] = field(default_factory=lambda: {"content-type": "text/html"})

    def css(self, query: str) -> Any:
        if query == "title::text":
            return _Getter(self.title)
        if query == "a[href]":
            return list(self.anchors)
        raise AssertionError(f"unexpected selector {query}")

    def markdown(self, css_selector: str | None = None, main_content_only: bool = False) -> str:
        return self.body_markdown

    def get_all_text(self, **_: Any) -> str:
        return self.text
