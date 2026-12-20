"""
SSRF-safe HTTP fetching for the scraper agent.

- Only http/https on the default ports (80/443).
- The hostname is resolved once; every resolved address must be globally
  routable (no private, loopback, link-local, multicast or reserved ranges).
- The connection is made to the vetted IP itself, so a second DNS lookup can't
  swap in an internal address (DNS rebinding). TLS still verifies the hostname.
- Redirects are followed manually (max 3) and every hop is re-checked.
- Response size, connect/read timeouts and total wall-clock time are capped.
"""

import ipaddress
import socket
import time
from urllib.parse import urljoin, urlsplit

import certifi
import urllib3

MAX_BYTES = 2 * 1024 * 1024        # 2 MB of response body
MAX_REDIRECTS = 3
CONNECT_TIMEOUT = 5                # seconds
READ_TIMEOUT = 10                  # seconds per read
TOTAL_DEADLINE = 20                # seconds for the whole fetch, redirects included
ALLOWED_PORTS = {"http": 80, "https": 443}
ALLOWED_CONTENT_TYPES = ("text/html", "text/plain", "application/xhtml+xml")
USER_AGENT = "RogueCapitalScraper/1.0 (+demo)"


class FetchError(Exception):
    """Raised when a URL is refused or can't be fetched safely."""


def _is_public(ip_str: str) -> bool:
    addr = ipaddress.ip_address(ip_str.split("%")[0])
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return addr.is_global and not addr.is_multicast


def _resolve_public_ip(host: str, port: int) -> str:
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise FetchError(f"Could not resolve host: {host}")
    ips = sorted({info[4][0] for info in infos})
    if not ips:
        raise FetchError(f"Could not resolve host: {host}")
    blocked = [ip for ip in ips if not _is_public(ip)]
    if blocked:
        raise FetchError("Refusing to fetch a private, loopback or link-local address")
    return ips[0]


def _validate(url: str):
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    if scheme not in ALLOWED_PORTS:
        raise FetchError("Only http:// and https:// URLs are allowed")
    if not parts.hostname:
        raise FetchError("URL has no host")
    if parts.username or parts.password:
        raise FetchError("URLs with credentials are not allowed")
    port = parts.port or ALLOWED_PORTS[scheme]
    if port != ALLOWED_PORTS[scheme]:
        raise FetchError("Only the default ports 80 and 443 are allowed")
    path = parts.path or "/"
    if parts.query:
        path += "?" + parts.query
    return scheme, parts.hostname, port, path


def safe_get(url: str) -> tuple[bytes, str, str]:
    """Fetch a public URL. Returns (body, content_type, final_url)."""
    deadline = time.monotonic() + TOTAL_DEADLINE

    for _ in range(MAX_REDIRECTS + 1):
        scheme, host, port, path = _validate(url)
        ip = _resolve_public_ip(host, port)
        timeout = urllib3.Timeout(connect=CONNECT_TIMEOUT, read=READ_TIMEOUT)

        if scheme == "https":
            pool = urllib3.HTTPSConnectionPool(
                ip, port, timeout=timeout, retries=False,
                server_hostname=host, assert_hostname=host,
                cert_reqs="CERT_REQUIRED", ca_certs=certifi.where(),
            )
        else:
            pool = urllib3.HTTPConnectionPool(ip, port, timeout=timeout, retries=False)

        try:
            resp = pool.urlopen(
                "GET", path,
                headers={"Host": host, "User-Agent": USER_AGENT, "Accept": "text/html,text/plain;q=0.9"},
                redirect=False, preload_content=False,
            )
        except urllib3.exceptions.HTTPError as e:
            raise FetchError(f"Network error: {e.__class__.__name__}")

        try:
            if resp.status in (301, 302, 303, 307, 308):
                location = resp.headers.get("Location")
                if not location:
                    raise FetchError("Redirect without a Location header")
                url = urljoin(url, location)
                continue

            if resp.status >= 400:
                raise FetchError(f"HTTP error: {resp.status}")

            content_type = resp.headers.get("Content-Type", "").split(";")[0].strip().lower()
            if content_type and not content_type.startswith(ALLOWED_CONTENT_TYPES):
                raise FetchError(f"Unsupported content type: {content_type}")

            declared = resp.headers.get("Content-Length")
            if declared and declared.isdigit() and int(declared) > MAX_BYTES:
                raise FetchError("Page is too large")

            body = bytearray()
            for chunk in resp.stream(64 * 1024):
                body.extend(chunk)
                if len(body) > MAX_BYTES:
                    raise FetchError("Page is too large")
                if time.monotonic() > deadline:
                    raise FetchError("Fetch took too long")
            return bytes(body), content_type, url
        except urllib3.exceptions.HTTPError as e:
            raise FetchError(f"Network error: {e.__class__.__name__}")
        finally:
            resp.release_conn()
            pool.close()

    raise FetchError("Too many redirects")
