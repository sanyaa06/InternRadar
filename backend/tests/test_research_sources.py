import asyncio

import httpx
import pytest

from app.services.research_sources import PAGE_BYTES, collect_pages


async def public_dns(host):
    assert host == "cedar.example"
    return ["93.184.216.34"]


def test_retrieval_pins_public_ip_and_limits_pages_and_links():
    paths = []

    def respond(request):
        assert request.url.host == "93.184.216.34"
        assert request.headers["host"] == "cedar.example"
        assert request.extensions["sni_hostname"] == "cedar.example"
        path = request.url.path
        paths.append(path)
        if path == "/robots.txt":
            return httpx.Response(200, text="User-agent: *\nDisallow: /careers*\n")
        if path == "/":
            return httpx.Response(200, headers={"content-type": "text/html"}, text="""
                <script>Do not follow this script; it should never appear in the excerpts.</script>
                <p>Cedar builds a dictation API for customer applications.</p>
                <a href="/product">Product</a><a href="/careers">Careers</a>
                <a href="/about">About</a><a href="https://linkedin.com/company/cedar">LinkedIn</a>
                <a href="/docs?target=http://192.168.1.1">Docs</a>
            """)
        return httpx.Response(200, headers={"content-type": "text/html"},
                              text="<p>The API supports real-time transcription and audio input.</p>")

    rows = asyncio.run(collect_pages("https://cedar.example/", "quick",
                                    transport=httpx.MockTransport(respond), resolver=public_dns))
    assert paths == ["/robots.txt", "/", "/product"]
    assert [row["url"] for row in rows] == ["https://cedar.example/", "https://cedar.example/product"]
    assert all("Do not follow this script" not in row["quote"] for row in rows)


@pytest.mark.parametrize("addresses", [["127.0.0.1"], ["93.184.216.34", "::1"], ["224.0.0.1"], []])
def test_no_requests_to_unsafe_dns_results(addresses):
    async def resolve(host):
        return addresses

    def refuse(request):
        pytest.fail("No network call should occur")

    with pytest.raises(ValueError, match="public addresses"):
        asyncio.run(collect_pages("https://cedar.example", "quick",
                                  transport=httpx.MockTransport(refuse), resolver=resolve))


@pytest.mark.parametrize("status", [301, 403, 429])
def test_redirects_and_access_errors_are_not_followed(status):
    paths = []

    def respond(request):
        paths.append(request.url.path)
        return httpx.Response(status, headers={"Location": "https://127.0.0.1/private"})

    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(collect_pages("https://cedar.example", "quick",
                                  transport=httpx.MockTransport(respond), resolver=public_dns))
    assert paths == ["/robots.txt"]


def test_html_response_cap():
    def respond(request):
        if request.url.path == "/robots.txt":
            return httpx.Response(404)
        return httpx.Response(200, headers={"content-type": "text/html"}, content=b"a" * (PAGE_BYTES + 1))

    with pytest.raises(ValueError, match="byte cap"):
        asyncio.run(collect_pages("https://cedar.example", "quick",
                                  transport=httpx.MockTransport(respond), resolver=public_dns))
