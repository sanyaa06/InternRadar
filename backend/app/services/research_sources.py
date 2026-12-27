"""Opt-in, bounded retrieval of public pages on a company's configured HTTPS host."""

import asyncio
from html.parser import HTMLParser
import ipaddress
import re
import socket
from urllib.parse import unquote, urljoin, urlsplit
from urllib.robotparser import RobotFileParser

import httpx
from app.services.discovery_sources import public_link

USER_AGENT = "InternRadarResearch"
PAGE_BYTES = 192_000
ROBOTS_BYTES = 32_000
RELEVANT = re.compile(r"^/(?:products?|platform|solutions?|about(?:-us)?|careers?|jobs|docs|developers?|api)(?:/[a-z0-9_-]+)?/?$", re.I)
CONTACT_PAGES = re.compile(r"^/(?:about(?:-us)?|team|our-team|people|leadership|contact(?:-us)?|careers?|jobs|human-resources|hr|university-recruiting|campus-recruiting|internships?)(?:/[a-z0-9_-]+)?/?$", re.I)
BLOCKED = ("linkedin.com", "facebook.com", "instagram.com", "twitter.com", "x.com", "github.com", "notion.site")


class Page(HTMLParser):
    SKIP = {"script", "style", "template", "noscript", "svg", "form", "nav", "aside", "header"}
    BLOCK = {"p", "h1", "h2", "h3", "li", "div", "section", "article", "br"}

    def __init__(self, html):
        super().__init__(convert_charrefs=True)
        self.hidden = []
        self.links = []
        self.text = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag in self.SKIP:
            self.hidden.append(tag)
        if self.hidden:
            return
        if tag in self.BLOCK:
            self.text.append("\n")
        if tag == "a" and attributes.get("href"):
            self.links.append(attributes["href"])

    def handle_endtag(self, tag):
        if self.hidden:
            if tag == self.hidden[-1]:
                self.hidden.pop()
            return
        if tag in self.BLOCK:
            self.text.append("\n")

    def handle_data(self, data):
        if not self.hidden:
            self.text.append(data)

    def excerpts(self):
        lines = [" ".join(line.split())[:420] for line in "".join(self.text).splitlines()]
        return list(dict.fromkeys(line for line in lines if len(line) >= 45))[:3]


async def public_addresses(host):
    entries = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    return list(dict.fromkeys(item[4][0] for item in entries))


def allowed_by_robots(body, url):
    parser = RobotFileParser()
    lines = body.splitlines()
    parser.parse(lines)
    if not parser.can_fetch(USER_AGENT, url):
        return False
    # RobotFileParser does not interpret wildcard patterns or end anchors.
    # Honor matching disallows conservatively, including patterns in other groups.
    path = unquote(urlsplit(url).path)
    for line in lines:
        directive, _, value = line.split("#", 1)[0].partition(":")
        pattern = value.strip()
        if directive.strip().casefold() == "disallow" and ("*" in pattern or pattern.endswith("$")):
            regex = re.escape(pattern.removesuffix("$")).replace(r"\*", ".*")
            if re.match(regex + ("$" if pattern.endswith("$") else ""), path):
                return False
    return True


async def collect_pages(website, mode, *, transport=None, resolver=public_addresses, contact_pages=False):
    """Return only source excerpts. No redirects, cross-origin traversal or script execution."""
    async with asyncio.timeout(10):
        website = urlsplit(public_link(website))
        host = website.hostname
        if website.scheme != "https" or website.port not in (None, 443) or any(
                host == domain or host.endswith("." + domain) for domain in BLOCKED):
            raise ValueError("Official retrieval requires a permitted HTTPS company host")
        addresses = await resolver(host)
        parsed = [ipaddress.ip_address(address) for address in addresses]
        if not parsed or any(not address.is_global or address.is_multicast or address.is_reserved
                             or (address.version == 6 and (address.sixtofour or address.teredo))
                             for address in parsed):
            raise ValueError("Company host does not resolve exclusively to public addresses")
        ip = parsed[0]
        pinned = f"https://[{ip}]" if ip.version == 6 else f"https://{ip}"
        origin = f"https://{host}"
        limit = 4 if contact_pages else 2 if mode == "quick" else 4
        results = []
        async with httpx.AsyncClient(timeout=3, trust_env=False, follow_redirects=False, transport=transport,
                                     headers={"User-Agent": USER_AGENT}) as client:
            async def get(path, cap, robots=False):
                async with client.stream("GET", pinned + path, headers={"Host": host},
                                         extensions={"sni_hostname": host}) as response:
                    if robots and response.status_code == 404:
                        return ""
                    response.raise_for_status()
                    mime = response.headers.get("content-type", "").split(";")[0].strip().lower()
                    if mime not in ({"text/plain"} if robots else {"text/html", "application/xhtml+xml"}):
                        raise ValueError("Unexpected content type")
                    body = bytearray()
                    async for chunk in response.aiter_bytes():
                        body.extend(chunk)
                        if len(body) > cap:
                            raise ValueError("Official source exceeded the byte cap")
                    return body.decode("utf-8", errors="replace")

            robots = await get("/robots.txt", ROBOTS_BYTES, True)
            if not allowed_by_robots(robots, origin + "/"):
                return []
            html = await get("/", PAGE_BYTES)
            homepage = Page(html)
            rules = RobotFileParser()
            rules.parse(robots.splitlines())
            delay = rules.crawl_delay(USER_AGENT) or 0
            rate = rules.request_rate(USER_AGENT)
            if rate and rate.requests:
                delay = max(delay, rate.seconds / rate.requests)
            choices = []
            for link in homepage.links:
                try:
                    url = urlsplit(urljoin(origin + "/", link))
                except ValueError:
                    continue
                pattern = CONTACT_PAGES if contact_pages else RELEVANT
                if url.scheme == "https" and url.netloc == host and not url.query and pattern.fullmatch(url.path):
                    choices.append(url.path)
            # Follow only a few explicitly linked same-host product/about/careers/documentation pages.
            preferred = ("/team", "/leadership", "/people", "/contact", "/careers", "/jobs", "/internships", "/hr") if contact_pages else ("/product", "/platform", "/solutions")
            priority = lambda path: (not path.startswith(preferred), path)
            permitted = [path for path in sorted(set(choices), key=priority) if allowed_by_robots(robots, origin + path)]
            if contact_pages:
                results.append({"url": origin + "/", "html": html})
            else:
                results.extend({"url": origin + "/", "quote": excerpt} for excerpt in homepage.excerpts())
            for path in permitted[:limit - 1] if delay <= 2 else []:
                try:
                    if delay:
                        await asyncio.sleep(delay)
                    html = await get(path, PAGE_BYTES)
                    if contact_pages:
                        results.append({"url": origin + path, "html": html})
                    else:
                        results.extend({"url": origin + path, "quote": excerpt} for excerpt in Page(html).excerpts())
                except (httpx.HTTPError, ValueError):
                    continue
        return results
