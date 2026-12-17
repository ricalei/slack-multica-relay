#!/usr/bin/env python3
"""Read a report from stdin. Only the configured HTTPS relay receives the credential."""
from http.client import HTTPSConnection, HTTPException
import json
import os
import sys
from urllib.parse import urlencode, urlsplit


def send(mode, stream, env):
    url = urlsplit(env["CHIEF_RESULT_URL"])
    if (url.scheme != "https" or not url.hostname or url.username or url.password
            or url.path != "/api/multica/chief" or url.query or url.fragment):
        raise ValueError("invalid endpoint")
    if mode not in ("chief", "review", "open", "current"):
        raise ValueError("invalid operation")
    token = env["CHIEF_REVIEW_CALLBACK_TOKEN" if mode == "review" else "CHIEF_CALLBACK_TOKEN"]
    data = None
    path = url.path
    if mode != "open":
        report = json.load(stream)
        if not isinstance(report, dict):
            raise ValueError("invalid report")
        if mode == "current":
            path += "?" + urlencode({key: report[key] for key in ("id", "revision", "issueId")})
        else:
            data = json.dumps(report, ensure_ascii=False).encode()
    client = HTTPSConnection(url.hostname, url.port, timeout=50)
    try:
        client.request("POST" if data else "GET", path, data, {
            "Authorization": "Bearer " + token, "Content-Type": "application/json",
        })
        response = client.getresponse()
        if response.status != 200:
            # Never follow redirects or echo error bodies.
            raise ValueError("delivery failed", response.status)
        result = json.loads(response.read())
        if mode == "open":
            return result["items"]
        if mode == "current":
            if result.get("current") is not True:
                raise ValueError("inactive instruction")
            return {"current": True}
        if result.get("accepted") is not True:
            raise ValueError("unconfirmed delivery")
        return {"accepted": True, "status": result["status"], "blocked": result["blocked"]}
    finally:
        client.close()


if __name__ == "__main__":
    try:
        print(json.dumps(send(sys.argv[1], sys.stdin, os.environ), ensure_ascii=False))
    except (OSError, HTTPException, LookupError, ValueError, TypeError, AttributeError) as error:
        status = error.args[1] if len(error.args) == 2 and type(error.args[1]) is int else "unknown"
        print(f"chief_result_failed status={status}", file=sys.stderr)
        raise SystemExit(1)
