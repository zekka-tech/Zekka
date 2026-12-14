import asyncio

import pytest

from agent_tools.security import UnsafeUrlError, assert_public_url, is_public_host


def run(coro):
    return asyncio.run(coro)


@pytest.mark.parametrize(
    "url",
    ["https://example.com/page", "http://docs.example.com:8080/x?y=1"],
)
def test_public_urls_pass(url):
    assert run(assert_public_url(url)) == url


@pytest.mark.parametrize(
    ("url", "reason"),
    [
        ("ftp://example.com/file", "scheme"),
        ("file:///etc/passwd", "scheme"),
        ("https://", "no host"),
        ("https://user:pw@example.com/", "credentials"),
        ("http://127.0.0.1/", "blocked"),
        ("http://[::1]/", "blocked"),
        ("http://internal.example.com/", "blocked"),
        ("http://metadata.example.com/latest/meta-data", "blocked"),
        ("http://mapped.example.com/", "blocked"),
        ("http://192.168.1.10/", "blocked"),
        ("http://100.64.0.1/", "blocked"),
        ("http://unresolvable.invalid/", "blocked"),
    ],
)
def test_unsafe_urls_rejected(url, reason):
    with pytest.raises(UnsafeUrlError, match=reason):
        run(assert_public_url(url))


def test_allow_private_skips_resolution_but_keeps_scheme_check():
    assert run(assert_public_url("http://10.0.0.5/", allow_private=True))
    with pytest.raises(UnsafeUrlError):
        run(assert_public_url("gopher://10.0.0.5/", allow_private=True))


def test_is_public_host():
    assert run(is_public_host("example.com"))
    assert not run(is_public_host("internal.example.com"))
    assert not run(is_public_host(""))
