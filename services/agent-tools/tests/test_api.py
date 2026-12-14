from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from agent_tools import browsing, scraping
from agent_tools.main import create_app

from .conftest import FakeResponse

AUTH = {"Authorization": "Bearer test-token"}


@pytest.fixture
def client(settings, monkeypatch):
    async def http_get(url, timeout_s):
        return FakeResponse(url=url)

    monkeypatch.setattr(scraping, "_http_get", http_get)
    return TestClient(create_app(settings))


def test_health_is_public_and_reports_engines(client):
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert set(body["engines"]) == {"scrapling", "browser_use"}


@pytest.mark.parametrize(
    "headers",
    [{}, {"Authorization": "Bearer wrong"}, {"Authorization": "Basic test-token"}],
)
def test_v1_routes_require_bearer_token(client, headers):
    res = client.post("/v1/scrape", json={"url": "https://example.com/"}, headers=headers)
    assert res.status_code == 401


def test_scrape_happy_path(client):
    res = client.post("/v1/scrape", json={"url": "https://example.com/"}, headers=AUTH)
    assert res.status_code == 200
    assert res.json()["markdown"].startswith("# Example")


def test_unsafe_url_maps_to_400(client):
    res = client.post("/v1/scrape", json={"url": "http://127.0.0.1/"}, headers=AUTH)
    assert res.status_code == 400
    assert res.json()["code"] == "unsafe_url"


def test_unknown_fields_and_bad_values_rejected(client):
    res = client.post("/v1/scrape", json={"url": "https://example.com/", "evil": 1}, headers=AUTH)
    assert res.status_code == 422
    assert res.json() == {
        "error": "evil: Extra inputs are not permitted",
        "code": "invalid_request",
    }
    res = client.post("/v1/crawl", json={"url": "https://example.com/", "limit": 0}, headers=AUTH)
    assert res.status_code == 422
    assert res.json()["error"].startswith("limit: Input should be greater than or equal to 1")


def test_fetch_failure_maps_to_502(client, monkeypatch):
    async def http_get(url, timeout_s):
        raise RuntimeError("tls handshake failed")

    monkeypatch.setattr(scraping, "_http_get", http_get)
    res = client.post("/v1/scrape", json={"url": "https://example.com/"}, headers=AUTH)
    assert res.status_code == 502
    assert res.json()["code"] == "fetch_failed"


def test_browse_without_llm_key_maps_to_503(settings, monkeypatch):
    client = TestClient(create_app(replace(settings, anthropic_api_key="")))
    res = client.post("/v1/browse", json={"task": "find x"}, headers=AUTH)
    assert res.status_code == 503
    assert res.json()["code"] == "engine_unavailable"


def test_page_click_without_selector_maps_to_422(client):
    res = client.post(
        "/v1/page", json={"action": "click", "url": "https://example.com/"}, headers=AUTH
    )
    assert res.status_code == 422


def test_browse_happy_path(client, monkeypatch):
    class Agent:
        async def run(self, max_steps, timeout):
            from types import SimpleNamespace

            return SimpleNamespace(
                status="completed",
                success=True,
                text="done",
                steps=1,
                duration_s=1.0,
                cost_usd=None,
                error=None,
            )

        async def close(self):
            pass

    monkeypatch.setattr(browsing, "_make_agent", lambda **_: Agent())
    res = client.post("/v1/browse", json={"task": "find x"}, headers=AUTH)
    assert res.status_code == 200
    assert res.json()["result"] == "done"


def test_create_app_requires_token(monkeypatch):
    monkeypatch.delenv("AGENT_TOOLS_TOKEN", raising=False)
    monkeypatch.delenv("AGENT_TOOLS_ALLOW_NO_AUTH", raising=False)
    with pytest.raises(RuntimeError, match="AGENT_TOOLS_TOKEN"):
        create_app()
