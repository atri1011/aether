#!/usr/bin/env python3
"""Fetch surrit/fourhoi media with Chrome TLS impersonation. stdout = raw bytes."""
from __future__ import annotations

import sys
from urllib.parse import urlparse

try:
    from curl_cffi import requests
except ImportError:
    sys.stderr.write("curl_cffi missing\n")
    sys.exit(2)

from curl_opts import CURL_OPTS  # type: ignore
from huangguo import fetch_source, is_media_host
from qce import HOST as QCE_HOST, valid_url as qce_valid, fetch as qce_fetch


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("usage: fetch_media.py <url>\n")
        sys.exit(1)
    url = sys.argv[1]
    host = urlparse(url).hostname or ""
    origin = ("https://whos.tv" if host == "v.hersav.me"
              else "https://sadie-shop.site" if host.startswith("jwxl.")
              else "https://missav.fans")
    headers = {
        "Referer": origin + "/",
        "Origin": origin,
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
    }
    if len(sys.argv) > 2:
        headers["Range"] = sys.argv[2]
    if is_media_host(urlparse(url).hostname):
        r = fetch_source(url, "media", range_header=sys.argv[2] if len(sys.argv) > 2 else None)
    elif urlparse(url).hostname == QCE_HOST:
        if not qce_valid(url, "media"):
            sys.stderr.write("unsupported qce url\n")
            sys.exit(1)
        r = qce_fetch(url, "media")
    else:
        r = requests.get(
            url,
            # Align with media_server / list scrapers (OPT-18)
            impersonate="chrome124",
            timeout=45,
            headers=headers,
            allow_redirects=True,
            # Force IPv4 — dual-stack CF AAAA often RST (curl 35) on CN paths
            curl_options=CURL_OPTS or None,
        )
    # write status on stderr for node
    sys.stderr.write(f"STATUS {r.status_code}\n")
    sys.stderr.write(f"CTYPE {r.headers.get('content-type', '')}\n")
    sys.stderr.write(f"RANGE {r.headers.get('content-range', '')}\n")
    sys.stderr.write(f"FINALURL {r.url}\n")
    if r.status_code not in (200, 206):
        sys.stderr.write(r.text[:300])
        sys.exit(1)
    sys.stdout.buffer.write(r.content)
    sys.exit(0)


if __name__ == "__main__":
    main()
