#!/usr/bin/env python3
"""
Long-running media fetch worker.
Keeps a curl_cffi session warm so HLS segments don't pay process-spawn cost.

GET /health
GET /fetch?url=<encoded>          — full buffer (playlist / small)
GET /fetch_stream?url=<encoded>   — chunked stream (OPT-03 segments)
"""
from __future__ import annotations

import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

try:
    from curl_cffi import requests
except ImportError:
    print("curl_cffi required", file=sys.stderr)
    sys.exit(2)

from curl_opts import CURL_OPTS  # type: ignore
from huangguo import fetch_source, is_media_host, valid_url
from qce import HOST as QCE_HOST, fetch as qce_fetch, valid_url as qce_valid

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8790
# Session.get() does not accept curl_options; configure the reusable session once.
SESSION = requests.Session(curl_options=CURL_OPTS or None)
# Prefer chrome124 — aligns with list/resolve scrapers (OPT-18); chrome131 often CF-challenged on MissAV origin headers.
IMPERSONATE = "chrome124"
HEADERS = {
    "Referer": "https://missav.fans/",
    "Origin": "https://missav.fans",
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
}

ALLOW_SUFFIXES = (
    "v.hersav.me",
    "surrit.com",
    "fourhoi.com",
    "d-surrit.mrstcdn.store",
    "missav.ws",
    "missav.ai",
    "missav.fans",
    "missav.media",
    "mrstcdn.store",
    "caleb-studio.site",
    "highpurepath.site",
)


def allowed(url: str) -> bool:
    try:
        parsed = urlparse(url)
        if parsed.scheme not in ("https", "http") or parsed.username or parsed.password:
            return False
        host = parsed.hostname or ""
        host = host.lower()
        if is_media_host(host):
            return valid_url(url, "media")
        if host == QCE_HOST:
            return qce_valid(url, "media")
        return host.startswith("jwxl.") or any(host == s or host.endswith("." + s) for s in ALLOW_SUFFIXES)
    except Exception:
        return False


def _fetch_upstream(url: str, *, stream: bool = False, range_header: str | None = None):
    if is_media_host(urlparse(url).hostname):
        return fetch_source(url, "media", stream=stream, range_header=range_header)
    if urlparse(url).hostname == QCE_HOST:
        return qce_fetch(url, "media", stream=stream)
    headers = dict(HEADERS)
    if urlparse(url).hostname == "v.hersav.me":
        headers.update({"Referer": "https://whos.tv/", "Origin": "https://whos.tv"})
    elif (urlparse(url).hostname or "").startswith("jwxl."):
        headers.update({"Referer": "https://sadie-shop.site/", "Origin": "https://sadie-shop.site"})
    if range_header:
        headers["Range"] = range_header
    return SESSION.get(
        url,
        impersonate=IMPERSONATE,
        headers=headers,
        timeout=40,
        allow_redirects=True,
        stream=stream,
    )


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # quieter
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    def _send(self, code: int, body: bytes, content_type: str = "application/octet-stream", headers=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "public, max-age=30")
        for name, value in (headers or {}).items():
            if value:
                self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _parse_url(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        url = (qs.get("url") or [""])[0]
        return parsed.path, url

    def do_GET(self):
        path, url = self._parse_url()

        if path == "/health":
            body = json.dumps({"ok": True, "service": "aether-media"}).encode()
            self._send(200, body, "application/json")
            return

        if path == "/fetch_stream":
            if not url or not allowed(url):
                self._send(400, b"bad url", "text/plain")
                return
            r = None
            headers_sent = False
            try:
                r = _fetch_upstream(url, stream=True, range_header=self.headers.get("Range"))
                ctype = r.headers.get("content-type") or "application/octet-stream"
                status = int(r.status_code or 502)
                if status not in (200, 206):
                    # drain a little for error text
                    try:
                        err = r.content[:500] if hasattr(r, "content") else b"error"
                    except Exception:
                        err = b"error"
                    self._send(status, err or b"error", "text/plain")
                    return

                self.send_response(status)
                self.send_header("Content-Type", ctype)
                cl = r.headers.get("content-length")
                if cl:
                    self.send_header("Content-Length", cl)
                ar = r.headers.get("accept-ranges")
                if ar:
                    self.send_header("Accept-Ranges", ar)
                cr = r.headers.get("content-range")
                if cr:
                    self.send_header("Content-Range", cr)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Cache-Control", "public, max-age=120")
                # Signal chunked if no length
                if not cl:
                    self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                headers_sent = True

                try:
                    size = 0
                    for chunk in r.iter_content(chunk_size=64 * 1024):
                        size += len(chunk)
                        if is_media_host(urlparse(url).hostname) and size > 512 * 1024 * 1024:
                            raise ValueError("Source response too large")
                        if not chunk:
                            continue
                        if not cl:
                            # chunked encoding
                            self.wfile.write(b"%x\r\n" % len(chunk))
                            self.wfile.write(chunk)
                            self.wfile.write(b"\r\n")
                        else:
                            self.wfile.write(chunk)
                    if not cl:
                        self.wfile.write(b"0\r\n\r\n")
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return
            except Exception as e:
                if not headers_sent:
                    self._send(502, str(e).encode("utf-8", "replace"), "text/plain")
                else:
                    self.close_connection = True
                return
            finally:
                if r is not None:
                    r.close()

        if path != "/fetch":
            self._send(404, b"not found", "text/plain")
            return

        if not url or not allowed(url):
            self._send(400, b"bad url", "text/plain")
            return

        r = None
        try:
            r = _fetch_upstream(url, range_header=self.headers.get("Range"))
            ctype = r.headers.get("content-type") or "application/octet-stream"
            if r.status_code not in (200, 206):
                self._send(r.status_code, r.content[:500] or b"error", "text/plain")
                return
            self._send(r.status_code, r.content, ctype, {
                "Content-Range": r.headers.get("content-range"),
                "Accept-Ranges": r.headers.get("accept-ranges"),
                "X-Upstream-Url": str(r.url),
            })
        except Exception as e:
            self._send(502, str(e).encode("utf-8", "replace"), "text/plain")
        finally:
            if r is not None:
                r.close()


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[aether-media] listening on 127.0.0.1:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
