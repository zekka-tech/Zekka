import asyncio

import pytest

from agent_tools import scraping
from agent_tools.scraping import FetchError, Scraper
from agent_tools.security import UnsafeUrlError

from .conftest import FakeAnchor, FakeResponse


def run(coro):
    return asyncio.run(coro)


def patch_http(monkeypatch, pages):
    calls = []

    async def http_get(url, timeout_s):
        calls.append(url)
        if url not in pages:
            raise RuntimeError("connection refused")
        return pages[url]

    monkeypatch.setattr(scraping, "_http_get", http_get)
    return calls


def test_scrape_returns_markdown_title_and_links(monkeypatch, settings):
    page = FakeResponse(
        url="https://example.com/",
        anchors=[
            FakeAnchor("/about", "About us"),
            FakeAnchor("https://other.org/x", "Other"),
            FakeAnchor("javascript:void(0)"),
            FakeAnchor("#top"),
            FakeAnchor("/about", "dup"),
        ],
    )
    patch_http(monkeypatch, {"https://example.com/": page})

    out = run(Scraper(settings).scrape("https://example.com/", include_links=True))

    assert out["status"] == 200
    assert out["title"] == "Example"
    assert out["markdown"].startswith("# Example")
    assert out["engine"] == "scrapling:http"
    assert [link["href"] for link in out["links"]] == [
        "https://example.com/about",
        "https://other.org/x",
    ]


def test_scrape_truncates_to_cap(monkeypatch, settings):
    page = FakeResponse(url="https://example.com/", body_markdown="x" * 5000)
    patch_http(monkeypatch, {"https://example.com/": page})

    out = run(Scraper(settings).scrape("https://example.com/", max_chars=1000))

    assert out["truncated"] is True
    assert len(out["markdown"]) == 1000


def test_scrape_rejects_private_targets_before_fetching(monkeypatch, settings):
    calls = patch_http(monkeypatch, {})
    with pytest.raises(UnsafeUrlError):
        run(Scraper(settings).scrape("http://internal.example.com/"))
    assert calls == []


def test_scrape_maps_http_errors_and_engine_failures(monkeypatch, settings):
    patch_http(monkeypatch, {"https://example.com/404": FakeResponse(url="x", status=404)})
    with pytest.raises(FetchError, match="HTTP 404"):
        run(Scraper(settings).scrape("https://example.com/404"))
    with pytest.raises(FetchError, match="connection refused"):
        run(Scraper(settings).scrape("https://example.com/down"))


def test_crawl_stays_on_host_dedupes_and_respects_limit(monkeypatch, settings):
    pages = {
        "https://example.com/": FakeResponse(
            url="https://example.com/",
            title="Home",
            anchors=[
                FakeAnchor("/a"),
                FakeAnchor("/b"),
                FakeAnchor("https://other.org/"),
                FakeAnchor("/a#frag"),
            ],
        ),
        "https://example.com/a": FakeResponse(
            url="https://example.com/a", title="A", anchors=[FakeAnchor("/")]
        ),
        "https://example.com/b": FakeResponse(url="https://example.com/b", title="B"),
    }
    calls = patch_http(monkeypatch, pages)

    out = run(Scraper(settings).crawl("https://example.com/", limit=2))

    assert [p["title"] for p in out["pages"]] == ["Home", "A"]
    assert "https://other.org/" not in calls
    assert calls.count("https://example.com/a") == 1


def test_crawl_records_errors_and_skips_non_html(monkeypatch, settings):
    pages = {
        "https://example.com/": FakeResponse(
            url="https://example.com/",
            anchors=[FakeAnchor("/file.pdf"), FakeAnchor("/missing")],
        ),
        "https://example.com/file.pdf": FakeResponse(
            url="https://example.com/file.pdf", headers={"Content-Type": "application/pdf"}
        ),
    }
    patch_http(monkeypatch, pages)

    out = run(Scraper(settings).crawl("https://example.com/", limit=5))

    assert [p["url"] for p in out["pages"]] == ["https://example.com/"]
    assert out["errors"][0]["url"] == "https://example.com/missing"


def test_page_click_reports_failed_click(monkeypatch, settings):
    class FailingPage:
        async def click(self, selector, timeout):
            raise TimeoutError("no element")

    async def browser_fetch(url, timeout_ms, page_setup, page_action, disable_resources):
        assert page_setup is not None  # SSRF route guard always installed
        await page_action(FailingPage())
        return FakeResponse(url=url)

    monkeypatch.setattr(scraping, "_browser_fetch", browser_fetch)
    with pytest.raises(FetchError, match="click on '#go' failed"):
        run(Scraper(settings).page("click", "https://example.com/", selector="#go"))


def test_page_read_and_links(monkeypatch, settings):
    async def browser_fetch(url, timeout_ms, page_setup, page_action, disable_resources):
        assert page_action is None and disable_resources is True
        return FakeResponse(url=url, text="  Hello   world ", anchors=[FakeAnchor("/x", "X")])

    monkeypatch.setattr(scraping, "_browser_fetch", browser_fetch)
    scraper = Scraper(settings)

    assert run(scraper.page("read", "https://example.com/"))["text"] == "Hello world"
    links = run(scraper.page("links", "https://example.com/"))["links"]
    assert links == [{"href": "https://example.com/x", "text": "X"}]


def test_page_click_requires_selector(settings):
    with pytest.raises(ValueError, match="selector"):
        run(Scraper(settings).page("click", "https://example.com/"))


def test_route_guard_aborts_private_subrequests(settings):
    guard_setup = Scraper(settings)._route_guard()
    decisions = []

    class Route:
        def __init__(self, url):
            self.request = type("Req", (), {"url": url})()

        async def continue_(self):
            decisions.append(("continue", self.request.url))

        async def abort(self):
            decisions.append(("abort", self.request.url))

    class Page:
        async def route(self, pattern, handler):
            self.handler = handler

    page = Page()
    run(guard_setup(page))
    for url in ("https://example.com/app.js", "http://10.0.0.5/admin", "data:text/plain,hi"):
        run(page.handler(Route(url)))

    assert decisions == [
        ("continue", "https://example.com/app.js"),
        ("abort", "http://10.0.0.5/admin"),
        ("continue", "data:text/plain,hi"),
    ]
