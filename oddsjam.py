"""OddsJam fetcher used by server.js.

Plain HTTP clients (fetch, curl, requests) get a Cloudflare 403 from oddsjam.com, so the
server runs this long-lived helper, which uses scrapling with a Chrome TLS fingerprint.

Protocol: one JSON request per line on stdin, one JSON reply per line on stdout.
  request: {"id": 1, "path": "/api/backend/oddscreen/v2/game/data", "params": {...}}
  reply:   {"id": 1, "ok": true, "status": 200, "data": {...}}
       or  {"id": 1, "ok": false, "kind": "blocked|auth|timeout|http|parse|error", "status": 403, "message": "..."}

Requests are handled one at a time, in order. The access token comes from the
ODDSJAM_ACCESS_TOKEN environment variable and is sent as the access_token cookie,
the way OddsJam's own site sends it.
"""

import json
import logging
import os
import sys

from scrapling.fetchers import FetcherSession

BASE = "https://oddsjam.com"
ALLOWED_PREFIX = "/api/backend/oddscreen/v2/game/"  # the only endpoints the app needs
TIMEOUT = 30


def classify(status, body):
    text = body[:2000].decode("utf-8", "replace")
    if status == 403 and ("Just a moment" in text or "cf-chl" in text or "challenge-platform" in text):
        return "blocked", "Cloudflare blocked the request"
    if status in (401, 403):
        return "auth", f"OddsJam refused the request ({status})"
    return "http", f"OddsJam returned HTTP {status}"


def handle(session, token, req):
    path = req.get("path", "")
    if not path.startswith(ALLOWED_PREFIX):
        return {"ok": False, "kind": "error", "message": f"path not allowed: {path}"}
    try:
        r = session.get(
            BASE + path,
            params=req.get("params") or {},
            headers={"Accept": "application/json"},
            cookies={"access_token": token} if token else {},
            timeout=TIMEOUT,
        )
    except Exception as e:  # network errors and timeouts
        kind = "timeout" if "timed out" in str(e).lower() or "timeout" in type(e).__name__.lower() else "error"
        return {"ok": False, "kind": kind, "message": f"{type(e).__name__}: {e}"[:300]}
    if r.status != 200:
        kind, message = classify(r.status, r.body)
        return {"ok": False, "kind": kind, "status": r.status, "message": message}
    try:
        data = json.loads(r.body)
    except ValueError:
        return {"ok": False, "kind": "parse", "status": r.status, "message": "OddsJam sent a response that isn't JSON"}
    return {"ok": True, "status": r.status, "data": data}


def main():
    logging.getLogger("scrapling").setLevel(logging.WARNING)
    token = os.environ.get("ODDSJAM_ACCESS_TOKEN", "").strip()
    with FetcherSession(impersonate="chrome", timeout=TIMEOUT, retries=1) as session:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except ValueError:
                continue
            reply = handle(session, token, req)
            reply["id"] = req.get("id")
            sys.stdout.write(json.dumps(reply, separators=(",", ":")) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
