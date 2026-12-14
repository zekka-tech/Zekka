"""Scrapling-backed scraping: single-page scrape, bounded same-site crawl, and
single-page browser actions (read / links / click).

Fetch primitives (`_http_get`, `_browser_fetch`) are module-level so tests can
replace them without touching the network or launching a browser.
"""

from __future__ import annotations

import asyncio
import time
from collections import deque
from collections.abc import Awaitable, Callable
from typing import Any, Literal
from urllib.parse import urldefrag, urljoin, urlsplit

from .config import Settings
from .security import UnsafeUrlError, assert_public_url, is_public_host

MAX_LINKS = 200
HTML_TYPES = ("text/html", "application/xhtml+xml", "text/plain")

ScrapeMode = Literal["http", "browser"]
PageAction = Literal["read", "links", "click"]


class FetchError(RuntimeError):
    """The target could not be fetched (network error, timeout, bad status)."""


# --------------------------------------------------------------------------- #
# Fetch primitives (patched in tests)
# --------------------------------------------------------------------------- #


async def _http_get(url: str, timeout_s: float) -> Any:
    from scrapling.fetchers import AsyncFetcher

    # follow_redirects="safe" makes curl_cffi refuse redirects to private IPs.
    return await AsyncFetcher.get(
        url,
        timeout=timeout_s,
        stealthy_headers=True,
        follow_redirects="safe",
        max_redirects=10,
        retries=1,
    )


async def _browser_fetch(
    url: str,
    timeout_ms: int,
    page_setup: Callable[[Any], Awaitable[None]] | None,
    page_action: Callable[[Any], Awaitable[None]] | None,
    disable_resources: bool,
) -> Any:
    from scrapling.fetchers import StealthyFetcher

    return await StealthyFetcher.async_fetch(
        url,
        headless=True,
        timeout=timeout_ms,
        page_setup=page_setup,
        page_action=page_action,
        disable_resources=disable_resources,
        block_ads=True,
        google_search=False,
    )


# --------------------------------------------------------------------------- #
# Response helpers
# --------------------------------------------------------------------------- #


def _clip(text: str, cap: int) -> tuple[str, bool]:
    text = text or ""
    return (text[:cap], True) if len(text) > cap else (text, False)


def _title(response: Any) -> str:
    try:
        return str(response.css("title::text").get() or "").strip()
    except Exception:  # noqa: BLE001 - malformed documents must not fail the scrape
        return ""


def _links(response: Any, base_url: str) -> list[dict[str, str]]:
    links: list[dict[str, str]] = []
    seen: set[str] = set()
    for anchor in response.css("a[href]"):
        href = (anchor.attrib.get("href") or "").strip()
        if not href or href.startswith(("javascript:", "mailto:", "tel:", "#")):
            continue
        absolute, _ = urldefrag(urljoin(base_url, href))
        if urlsplit(absolute).scheme not in {"http", "https"} or absolute in seen:
            continue
        seen.add(absolute)
        text = " ".join(str(anchor.get_all_text(strip=True) or "").split())[:120]
        links.append({"href": absolute, "text": text})
        if len(links) >= MAX_LINKS:
            break
    return links


def _content_type(response: Any) -> str:
    headers = getattr(response, "headers", None) or {}
    for key, value in dict(headers).items():
        if str(key).lower() == "content-type":
            return str(value).lower()
    return ""


def _check_status(response: Any, url: str) -> None:
    status = int(getattr(response, "status", 0) or 0)
    if status >= 400 or status == 0:
        raise FetchError(f"{url} returned HTTP {status or 'no response'}")


# --------------------------------------------------------------------------- #
# Scraper
# --------------------------------------------------------------------------- #


class Scraper:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._browser_slots = asyncio.Semaphore(settings.max_browser_sessions)

    async def _guard_url(self, url: str) -> str:
        return await assert_public_url(url, allow_private=self.settings.allow_private_network)

    def _route_guard(self) -> Callable[[Any], Awaitable[None]] | None:
        """page_setup hook: abort any browser sub-request to a non-public host."""
        if self.settings.allow_private_network:
            return None
        verdicts: dict[str, bool] = {}

        async def handler(route: Any) -> None:
            parts = urlsplit(route.request.url)
            if parts.scheme in {"data", "blob", "about"}:
                await route.continue_()
                return
            host = parts.hostname or ""
            if host not in verdicts:
                verdicts[host] = parts.scheme in {"http", "https", "ws", "wss"} and (
                    await is_public_host(host, parts.port or 443)
                )
            if verdicts[host]:
                await route.continue_()
            else:
                await route.abort()

        async def setup(page: Any) -> None:
            await page.route("**/*", handler)

        return setup

    async def _fetch(self, url: str, mode: ScrapeMode, timeout_ms: int) -> Any:
        try:
            if mode == "browser":
                async with self._browser_slots:
                    response = await _browser_fetch(
                        url, timeout_ms, self._route_guard(), None, disable_resources=True
                    )
            else:
                response = await _http_get(url, timeout_ms / 1000)
        except (UnsafeUrlError, FetchError):
            raise
        except Exception as exc:
            raise FetchError(f"fetch failed for {url}: {exc}") from exc
        _check_status(response, url)
        return response

    async def scrape(
        self,
        url: str,
        *,
        mode: ScrapeMode = "http",
        main_content_only: bool = True,
        css_selector: str | None = None,
        include_links: bool = False,
        max_chars: int | None = None,
        timeout_ms: int = 20_000,
    ) -> dict[str, Any]:
        await self._guard_url(url)
        response = await self._fetch(url, mode, timeout_ms)
        final_url = str(getattr(response, "url", "") or url)
        markdown, truncated = _clip(
            response.markdown(css_selector, main_content_only),
            min(max_chars or self.settings.output_cap_chars, self.settings.output_cap_chars),
        )
        result: dict[str, Any] = {
            "url": url,
            "final_url": final_url,
            "status": int(response.status),
            "title": _title(response),
            "markdown": markdown,
            "truncated": truncated,
            "engine": f"scrapling:{mode}",
        }
        if include_links:
            result["links"] = _links(response, final_url)
        return result

    async def crawl(
        self,
        url: str,
        *,
        limit: int = 10,
        main_content_only: bool = True,
        max_chars_per_page: int = 8_000,
        timeout_ms: int = 20_000,
        deadline_s: float = 120.0,
    ) -> dict[str, Any]:
        """Breadth-first crawl of pages on the start URL's host, plain HTTP only."""
        await self._guard_url(url)
        limit = max(1, min(limit, self.settings.max_crawl_pages))
        per_page_cap = min(max_chars_per_page, self.settings.output_cap_chars)
        start, _ = urldefrag(url)
        allowed_host = (urlsplit(start).hostname or "").lower()

        queue: deque[str] = deque([start])
        seen: set[str] = {start}
        pages: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        started = time.monotonic()

        while queue and len(pages) < limit:
            if time.monotonic() - started > deadline_s:
                errors.append({"url": queue[0], "error": "crawl deadline reached"})
                break
            current = queue.popleft()
            try:
                await self._guard_url(current)
                response = await self._fetch(current, "http", timeout_ms)
            except (UnsafeUrlError, FetchError) as exc:
                errors.append({"url": current, "error": str(exc)})
                continue

            content_type = _content_type(response)
            if content_type and not content_type.startswith(HTML_TYPES):
                continue

            final_url = str(getattr(response, "url", "") or current)
            markdown, truncated = _clip(response.markdown(None, main_content_only), per_page_cap)
            pages.append(
                {
                    "url": final_url,
                    "title": _title(response),
                    "markdown": markdown,
                    "truncated": truncated,
                }
            )
            for link in _links(response, final_url):
                href = link["href"]
                if (urlsplit(href).hostname or "").lower() != allowed_host or href in seen:
                    continue
                if len(seen) >= limit * 20:  # bound the frontier on link-heavy sites
                    break
                seen.add(href)
                queue.append(href)

        return {
            "start_url": start,
            "pages": pages,
            "errors": errors,
            "engine": "scrapling:http",
        }

    async def page(
        self,
        action: PageAction,
        url: str,
        *,
        selector: str | None = None,
        timeout_ms: int = 20_000,
    ) -> dict[str, Any]:
        """One browser navigation plus an optional click; returns text or links."""
        if action == "click" and not selector:
            raise ValueError("selector is required for the click action")
        await self._guard_url(url)

        action_errors: list[BaseException] = []

        async def click(page: Any) -> None:
            # Scrapling logs and swallows page_action exceptions; record them so a
            # failed click is reported instead of silently returning the old page.
            try:
                await page.click(selector, timeout=timeout_ms)
                await page.wait_for_load_state("domcontentloaded", timeout=timeout_ms)
            except Exception as exc:  # noqa: BLE001
                action_errors.append(exc)

        try:
            async with self._browser_slots:
                response = await _browser_fetch(
                    url,
                    timeout_ms,
                    self._route_guard(),
                    click if action == "click" else None,
                    disable_resources=action != "click",
                )
        except Exception as exc:
            raise FetchError(f"browser navigation failed for {url}: {exc}") from exc
        if action_errors:
            raise FetchError(f"click on {selector!r} failed: {action_errors[0]}")
        _check_status(response, url)

        final_url = str(getattr(response, "url", "") or url)
        if action == "links":
            return {"url": final_url, "links": _links(response, final_url)}

        text = " ".join(
            str(
                response.get_all_text(strip=True, ignore_tags=("script", "style", "noscript"))
            ).split()
        )
        text, truncated = _clip(text, self.settings.output_cap_chars)
        result: dict[str, Any] = {"url": final_url, "text": text, "truncated": truncated}
        if action == "click":
            result["clicked"] = selector
        return result
