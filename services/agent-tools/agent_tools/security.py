"""Request authentication and SSRF protection.

Every URL this service fetches is model-supplied, so it is untrusted. The guard
resolves the hostname and refuses any address that is not globally routable
(loopback, RFC 1918, link-local incl. cloud metadata, CGNAT, multicast,
reserved, IPv4-mapped forms of those). Scrapling's HTTP fetcher additionally
refuses redirects to private addresses ("safe" redirect mode), and browser
sessions route every sub-request through `is_public_host` (see scraping.py).

Network isolation of the container is still the primary control for the
browse endpoint: browser-use 1.0 executes model-written Python, which could
open sockets directly. See README.md "Security model".
"""

from __future__ import annotations

import asyncio
import hmac
import ipaddress
import socket
from urllib.parse import urlsplit

from fastapi import Header, HTTPException, status

from .config import Settings


class UnsafeUrlError(ValueError):
    """The URL is malformed, uses a non-HTTP scheme, or targets a non-public address."""


def _is_public_ip(raw: str) -> bool:
    try:
        ip = ipaddress.ip_address(raw.split("%", 1)[0])  # strip IPv6 zone id
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


async def _resolve(host: str, port: int) -> set[str]:
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return {info[4][0] for info in infos}


async def is_public_host(host: str, port: int = 443) -> bool:
    """True when every address `host` resolves to is globally routable."""
    if not host:
        return False
    try:
        addresses = await _resolve(host, port)
    except OSError:
        return False
    return bool(addresses) and all(_is_public_ip(a) for a in addresses)


async def assert_public_url(url: str, *, allow_private: bool = False) -> str:
    """Validate a model-supplied URL. Returns the URL unchanged or raises UnsafeUrlError."""
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        raise UnsafeUrlError(f"invalid URL: {url!r}") from exc
    if parts.scheme not in {"http", "https"}:
        raise UnsafeUrlError(f"unsupported URL scheme: {parts.scheme or '(none)'}")
    host = parts.hostname
    if not host:
        raise UnsafeUrlError("URL has no host")
    if parts.username or parts.password:
        raise UnsafeUrlError("URLs with embedded credentials are not allowed")
    if allow_private:
        return url
    port = parts.port or (443 if parts.scheme == "https" else 80)
    if not await is_public_host(host, port):
        raise UnsafeUrlError(f"blocked host (not publicly routable): {host}")
    return url


def make_auth_dependency(settings: Settings):
    """FastAPI dependency enforcing `Authorization: Bearer <AGENT_TOOLS_TOKEN>`."""
    expected = settings.token.encode()

    async def require_token(authorization: str | None = Header(default=None)) -> None:
        if settings.allow_no_auth and not expected:
            return
        scheme, _, presented = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not hmac.compare_digest(presented.encode(), expected):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="missing or invalid bearer token",
                headers={"WWW-Authenticate": "Bearer"},
            )

    return require_token
