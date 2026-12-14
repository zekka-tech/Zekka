"""HTTP API for the agent tools sidecar.

    GET  /health      liveness + which engines are usable (no auth)
    POST /v1/scrape   one page -> clean markdown (Scrapling, http or browser mode)
    POST /v1/crawl    bounded same-host crawl -> markdown per page
    POST /v1/page     one browser navigation: read | links | click
    POST /v1/browse   goal-driven multi-step browsing (browser-use)

Every /v1 route requires `Authorization: Bearer <AGENT_TOOLS_TOKEN>`.
Errors are JSON: {"error": "<message>", "code": "<machine code>"}.
"""

from __future__ import annotations

import importlib.util
import logging
from typing import Literal

from fastapi import Depends, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from . import __version__
from .browsing import BrowseRunner, EngineUnavailable
from .config import Settings, load_settings
from .scraping import FetchError, Scraper
from .security import UnsafeUrlError, make_auth_dependency

logger = logging.getLogger("agent_tools")


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ScrapeRequest(_Strict):
    url: str = Field(max_length=4096)
    mode: Literal["http", "browser"] = "http"
    main_content_only: bool = True
    css_selector: str | None = Field(default=None, max_length=500)
    include_links: bool = False
    max_chars: int | None = Field(default=None, ge=500, le=200_000)
    timeout_ms: int = Field(default=20_000, ge=1_000, le=120_000)


class CrawlRequest(_Strict):
    url: str = Field(max_length=4096)
    limit: int = Field(default=10, ge=1, le=200)
    main_content_only: bool = True
    max_chars_per_page: int = Field(default=8_000, ge=500, le=50_000)
    timeout_ms: int = Field(default=20_000, ge=1_000, le=60_000)
    deadline_s: float = Field(default=120.0, ge=5.0, le=600.0)


class PageRequest(_Strict):
    action: Literal["read", "links", "click"]
    url: str = Field(max_length=4096)
    selector: str | None = Field(default=None, max_length=500)
    timeout_ms: int = Field(default=20_000, ge=1_000, le=120_000)


class BrowseRequest(_Strict):
    task: str = Field(min_length=1, max_length=8_000)
    start_url: str | None = Field(default=None, max_length=4096)
    allowed_domains: list[str] | None = Field(default=None, max_length=50)
    max_steps: int = Field(default=15, ge=1, le=200)
    timeout_s: int = Field(default=180, ge=10, le=3600)


def _engine_available(module: str) -> bool:
    return importlib.util.find_spec(module) is not None


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()
    scraper = Scraper(settings)
    browser = BrowseRunner(settings)
    require_token = make_auth_dependency(settings)

    app = FastAPI(
        title="Zekka agent tools",
        version=__version__,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    def _error(status: int, code: str, message: str) -> JSONResponse:
        return JSONResponse(status_code=status, content={"error": message, "code": code})

    @app.exception_handler(UnsafeUrlError)
    async def _unsafe(_: Request, exc: UnsafeUrlError) -> JSONResponse:
        return _error(400, "unsafe_url", str(exc))

    @app.exception_handler(FetchError)
    async def _fetch(_: Request, exc: FetchError) -> JSONResponse:
        return _error(502, "fetch_failed", str(exc))

    @app.exception_handler(EngineUnavailable)
    async def _unavailable(_: Request, exc: EngineUnavailable) -> JSONResponse:
        return _error(503, "engine_unavailable", str(exc))

    @app.exception_handler(TimeoutError)
    async def _timeout(_: Request, exc: TimeoutError) -> JSONResponse:
        return _error(504, "timeout", str(exc) or "operation timed out")

    @app.exception_handler(ValueError)
    async def _invalid(_: Request, exc: ValueError) -> JSONResponse:
        return _error(422, "invalid_request", str(exc))

    @app.exception_handler(RequestValidationError)
    async def _invalid_body(_: Request, exc: RequestValidationError) -> JSONResponse:
        # Same envelope as every other error, e.g. "max_chars: Input should be >= 500".
        problems = [
            f"{'.'.join(str(p) for p in err['loc'] if p != 'body') or 'body'}: {err['msg']}"
            for err in exc.errors()
        ]
        return _error(422, "invalid_request", "; ".join(problems))

    @app.get("/health")
    async def health() -> dict:
        return {
            "status": "ok",
            "version": __version__,
            "engines": {
                "scrapling": _engine_available("scrapling"),
                "browser_use": _engine_available("browser_use") and settings.llm_configured,
            },
        }

    v1 = [Depends(require_token)]

    @app.post("/v1/scrape", dependencies=v1)
    async def scrape(body: ScrapeRequest) -> dict:
        return await scraper.scrape(
            body.url,
            mode=body.mode,
            main_content_only=body.main_content_only,
            css_selector=body.css_selector,
            include_links=body.include_links,
            max_chars=body.max_chars,
            timeout_ms=body.timeout_ms,
        )

    @app.post("/v1/crawl", dependencies=v1)
    async def crawl(body: CrawlRequest) -> dict:
        return await scraper.crawl(
            body.url,
            limit=body.limit,
            main_content_only=body.main_content_only,
            max_chars_per_page=body.max_chars_per_page,
            timeout_ms=body.timeout_ms,
            deadline_s=body.deadline_s,
        )

    @app.post("/v1/page", dependencies=v1)
    async def page(body: PageRequest) -> dict:
        return await scraper.page(
            body.action, body.url, selector=body.selector, timeout_ms=body.timeout_ms
        )

    @app.post("/v1/browse", dependencies=v1)
    async def browse(body: BrowseRequest) -> dict:
        return await browser.run(
            body.task,
            start_url=body.start_url,
            allowed_domains=body.allowed_domains,
            max_steps=body.max_steps,
            timeout_s=body.timeout_s,
        )

    return app


def app_factory() -> FastAPI:
    """Entry point for `uvicorn --factory agent_tools.main:app_factory`."""
    logging.basicConfig(level=logging.INFO)
    return create_app()
