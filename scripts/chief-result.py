#!/usr/bin/env python3
"""Read a report or current issue from stdin. Only the configured HTTPS relay receives the credential."""
from http.client import HTTPSConnection, HTTPException, InvalidURL
import json
import os
import re
import sys
from urllib.parse import urlencode, urlsplit


class ChiefError(ValueError):
    """Safe CLI diagnostics only. Never include input, credentials or server text."""


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj


def reject_constant(_):
    raise ValueError("invalid JSON constant")


def json_object(raw):
    obj = json.loads(raw, object_pairs_hook=unique_keys, parse_constant=reject_constant)
    if not isinstance(obj, dict):
        raise ValueError("expected object")
    return obj


def current_identity(report):
    comments = []
    if "issue" in report or "comments" in report:
        if (set(report) != {"issue", "comments"} or not isinstance(report["issue"], dict)
                or "description" not in report["issue"] or not isinstance(report["comments"], list)):
            raise ValueError("invalid bundle")
        report, comments = report["issue"], report["comments"]
    if "description" in report:
        # Multica has its own revision. Only line two identifies the ledger item and revision.
        issue_id = report.get("id")
        description = report["description"]
        if "issueId" in report or not isinstance(description, str):
            raise ValueError("invalid issue")
        match = re.fullmatch(r"<!-- chief:[a-f0-9]{64} -->\r?\n([^\r\n]+)(?:\r?\n)?", description)
        if not match:
            raise ValueError("invalid description")
        report = json_object(match[1])
    else:
        issue_id = report.get("issueId")
    if not isinstance(issue_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", issue_id):
        raise ValueError("invalid issue ID")
    item_id, revision = report.get("id"), report.get("revision")
    if (not isinstance(item_id, str) or not re.fullmatch(r"[a-f0-9]{64}", item_id)
            or type(revision) is not int or revision <= 0):
        raise ValueError("invalid instruction")
    conflict = False
    for comment in comments:
        if not isinstance(comment, dict):
            raise ValueError("invalid comment")
        content = comment.get("content")
        if (comment.get("author_type") != "member" or comment.get("issue_id", issue_id) != issue_id
                or not isinstance(content, str)):
            continue
        match = re.fullmatch(r"<!-- chief-rev:[a-f0-9]{64} -->\r?\n([^\r\n]+)(?:\r?\n)?", content)
        if not match:
            continue
        try:
            payload = json_object(match[1])
        except (ValueError, RecursionError):
            continue
        candidate = payload.get("revision")
        if payload.get("id") != item_id or type(candidate) is not int:
            continue
        if candidate > revision:
            report, revision, conflict = payload, candidate, False
        elif candidate == revision and payload != report:
            conflict = True
    if conflict:
        raise ValueError("conflicting instructions")
    return {"id": item_id, "revision": revision, "issueId": issue_id}


def current_query(report):
    return urlencode(current_identity(report))


def progress_report(report):
    status = report.pop("status", None)
    if "loadingMessages" in report and not report["loadingMessages"]:
        raise ValueError("invalid rotation")
    messages = report.pop("loadingMessages", [])

    def valid(text):
        return (isinstance(text, str) and text.strip() and len(text.encode("utf-16-le")) <= 240
                and not re.search(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]", text))

    if (report.pop("kind", "progress") != "progress" or not valid(status)
            or not isinstance(messages, list) or len(messages) > 10 or not all(map(valid, messages))
            or set(report) not in ({"id", "revision", "issueId"}, {"issue", "comments"})):
        raise ValueError("invalid progress")
    data = dict(current_identity(report), kind="progress", status=status)
    if messages:
        data["loadingMessages"] = messages
    return data


def send(mode, stream, env):
    if mode not in ("chief", "review", "open", "current", "progress"):
        raise ChiefError("reason=invalid_operation")
    try:
        url = urlsplit(env["CHIEF_RESULT_URL"])
        port = url.port
    except (KeyError, ValueError):
        raise ChiefError("reason=invalid_endpoint") from None
    if (url.scheme != "https" or not url.hostname or url.username is not None
            or url.path != "/api/multica/chief" or url.query or url.fragment):
        raise ChiefError("reason=invalid_endpoint")
    data = None
    path = url.path
    if mode != "open":
        try:
            report = json_object(stream.read())
            if mode == "current":
                path += "?" + current_query(report)
            else:
                if mode == "progress":
                    report = progress_report(report)
                data = json.dumps(report, ensure_ascii=False).encode()
        except (ValueError, RecursionError):
            raise ChiefError("reason=invalid_payload") from None
    token = env.get("CHIEF_REVIEW_CALLBACK_TOKEN" if mode == "review" else "CHIEF_CALLBACK_TOKEN")
    if not token:
        raise ChiefError("reason=missing_token")
    try:
        client = HTTPSConnection(url.hostname, port, timeout=50)
    except InvalidURL:
        raise ChiefError("reason=invalid_endpoint") from None
    try:
        client.request("POST" if data else "GET", path, data, {
            "Authorization": "Bearer " + token, "Content-Type": "application/json",
        })
        response = client.getresponse()
        if response.status != 200:
            # Never follow redirects or echo error bodies.
            if mode == "progress" and response.status == 409 and response.getheader("x-chief-delivery") == "pending":
                raise ChiefError("reason=delivery_pending")
            raise ChiefError(f"status={response.status:d}")
        try:
            result = json_object(response.read())
        except (ValueError, RecursionError):
            raise ChiefError("reason=invalid_response") from None
        if mode == "open":
            if not isinstance(result.get("items"), list):
                raise ChiefError("reason=invalid_response")
            return result["items"]
        if mode == "current":
            if result.get("current") is not True:
                raise ChiefError("reason=inactive_instruction")
            return {"current": True}
        if result.get("accepted") is not True:
            raise ChiefError("reason=unconfirmed_delivery")
        if mode == "progress" and (result.get("status") != "running" or result.get("blocked") is not False):
            raise ChiefError("reason=invalid_response")
        if "status" not in result or "blocked" not in result:
            raise ChiefError("reason=invalid_response")
        return {"accepted": True, "status": result["status"], "blocked": result["blocked"]}
    finally:
        client.close()


def main():
    try:
        if len(sys.argv) != 2:
            raise ChiefError("reason=invalid_operation")
        if sys.argv[1] in ("current", "progress") and hasattr(sys.stdin, "reconfigure"):
            # Reject malformed pipe bytes even in fields that won't be sent to Relay.
            sys.stdin.reconfigure(encoding="utf-8", errors="strict")
        print(json.dumps(send(sys.argv[1], sys.stdin, os.environ), ensure_ascii=False))
    except ChiefError as error:
        diagnostic = str(error)
    except (OSError, HTTPException):
        diagnostic = "reason=network_error"
    except (LookupError, ValueError, TypeError, AttributeError):
        diagnostic = "reason=request_failed"
    else:
        return
    print(f"chief_result_failed {diagnostic}", file=sys.stderr)
    raise SystemExit(1)


if __name__ == "__main__":
    main()
