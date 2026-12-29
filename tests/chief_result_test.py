import importlib.util
import io
import json
import os
import runpy
import unittest
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "scripts/chief-result.py"
spec = importlib.util.spec_from_file_location("chief_result", SOURCE)
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)

ITEM_ID = "38e1bad0" * 8
MARKER = "<!-- chief:" + "f8948570" * 8 + " -->"
DIRECT = {"id": ITEM_ID, "revision": 3, "issueId": "issue-1"}
PAYLOAD = {"id": ITEM_ID, "revision": 3, "text": "private\nmessage", "notes": [{"id": "b" * 64}]}
ISSUE = {"id": "issue-1", "revision": 9, "description": MARKER + "\n" + json.dumps(PAYLOAD)}


class ChiefResultTest(unittest.TestCase):
    def setUp(self):
        self.env = {"CHIEF_RESULT_URL": "https://relay.test/api/multica/chief",
                    "CHIEF_CALLBACK_TOKEN": "chief", "CHIEF_REVIEW_CALLBACK_TOKEN": "review"}
        patcher = patch.object(client, "HTTPSConnection")
        self.connect = patcher.start()
        self.addCleanup(patcher.stop)
        self.response = self.connect.return_value.getresponse.return_value
        self.response.status = 200

    def test_roles(self):
        self.response.read.return_value = b'{"accepted":true,"status":"done","blocked":false}'
        for mode in ("chief", "review"):
            result = client.send(mode, io.StringIO('{"summary":"ok"}'), self.env)
            self.assertEqual(result["status"], "done")
            args = self.connect.return_value.request.call_args.args
            self.assertEqual(args[:2], ("POST", "/api/multica/chief"))
            self.assertEqual(args[3]["Authorization"], "Bearer " + mode)

    def test_progress_posts_only_stage_and_verified_identity(self):
        expected = {"accepted": True, "status": "running", "blocked": False}
        self.response.read.return_value = json.dumps(expected).encode()
        marker = "<!-- chief-rev:" + "2" * 64 + " -->\n"
        comment = {"author_type": "member", "content": marker + json.dumps(dict(PAYLOAD, revision=5))}
        for source, rev in [(DIRECT, 3), ({"issue": ISSUE, "comments": [comment]}, 5)]:
            fields = {"status": "正在检查", "loadingMessages": ["构建", "跑测试"]}
            result = client.send("progress", io.StringIO(json.dumps({**source, **fields})), self.env)
            self.assertEqual(result, expected)
            args = self.connect.return_value.request.call_args.args
            self.assertEqual(args[:2], ("POST", "/api/multica/chief"))
            self.assertEqual(json.loads(args[2]), dict(DIRECT, **fields, kind="progress", revision=rev))
            self.assertEqual(args[3]["Authorization"], "Bearer chief")

    def test_progress_rejects_mixed_sources_invalid_messages_and_untrusted_response(self):
        data = dict(DIRECT, status="检查")
        for change in [{"issue": ISSUE, "comments": []}, {"status": ""}, {"status": "x" * 121},
                       {"loadingMessages": []}, {"loadingMessages": [None]}, {"loadingMessages": ["a"] * 11}]:
            self.run_cli({**data, **change}, "reason=invalid_payload", ("progress",))
        self.connect.assert_not_called()
        self.response.read.return_value = b'{"accepted":true,"status":"private","blocked":false}'
        self.run_cli(data, "reason=invalid_response", ("progress",))
        self.response.status = 409
        self.run_cli(data, "status=409", ("progress",))
        self.response.getheader.return_value = "pending"
        self.run_cli(data, "reason=delivery_pending", ("progress",))

    def test_open(self):
        self.response.read.return_value = b'{"items":[]}'
        self.assertEqual(client.send("open", None, self.env), [])
        self.assertEqual(self.connect.return_value.request.call_args.args[0], "GET")

    def run_cli(self, data, failure=None, args=("current",)):
        raw = data if isinstance(data, (bytes, str)) else json.dumps(data)
        stdin = io.TextIOWrapper(io.BytesIO(raw if isinstance(raw, bytes) else raw.encode()),
                                 encoding="utf-8", errors="surrogateescape")
        with (
            patch("http.client.HTTPSConnection", self.connect),
            patch.dict(os.environ, self.env, clear=True),
            patch("sys.argv", [str(SOURCE), *args]),
            patch("sys.stdin", stdin),
            patch("sys.stderr", new_callable=io.StringIO) as stderr,
            patch("sys.stdout", new_callable=io.StringIO) as stdout,
        ):
            if failure:
                with self.assertRaises(SystemExit) as exit_code:
                    runpy.run_path(str(SOURCE), run_name="__main__")
                self.assertEqual(exit_code.exception.code, 1)
                self.assertEqual(stderr.getvalue(), f"chief_result_failed {failure}\n")
                self.assertEqual(stdout.getvalue(), "")
            else:
                runpy.run_path(str(SOURCE), run_name="__main__")
                self.assertEqual(json.loads(stdout.getvalue()), {"current": True})
                self.assertEqual(stderr.getvalue(), "")

    def test_current_direct_and_multica_stdin_send_only_payload_id_revision_and_runtime_issue(self):
        self.response.read.return_value = b'{"current":true}'
        for data in [dict(DIRECT, ignored="private"), ISSUE,
                     dict(ISSUE, description=MARKER + "\r\n" + json.dumps(PAYLOAD) + "\r\n")]:
            with self.subTest(data=data):
                self.connect.reset_mock()
                self.run_cli(data)
                self.connect.return_value.request.assert_called_once_with(
                    "GET", f"/api/multica/chief?id={ITEM_ID}&revision=3&issueId=issue-1", None,
                    {"Authorization": "Bearer chief", "Content-Type": "application/json"})

    def test_current_selects_the_highest_scoped_member_round_and_sends_only_identity(self):
        self.response.read.return_value = b'{"current":true}'
        marker = "<!-- chief-rev:" + "2" * 64 + " -->"
        def comment(revision, **fields):
            line = json.dumps(dict(PAYLOAD, revision=revision, note="sensitive"))
            return {"author_type": "member", "content": marker + "\n" + line, **fields}

        fake = comment(100)["content"]
        ignored = [
            comment(100, author_type="agent"), comment(100, issue_id="other"), comment(100, author_type="Member"),
            comment(100, content=fake.replace(ITEM_ID, "f" * 64)), {"content": fake},
            comment(100, content="quote " + fake), comment(100, content=fake.upper()),
            comment(100, content=fake + "\nextra"), comment(100, content=fake.replace("chief-rev", "chief")),
            comment(100, content=fake.replace('{"id"', '{"revision":99, "id"')),
            comment(100, content=marker + "\nnot JSON"), comment(100, content=marker + "\n[]"),
            comment(100, content=None), comment(100, content=marker + "\n" + json.dumps({"nested": PAYLOAD})),
            *(comment(v) for v in (None, 0, -1, "100", 100.0, True, False)),
        ]
        for comments, revision in [([], 3), ([comment(1), *ignored], 3),
                                   ([comment(7), *ignored, comment(5)], 7)]:
            with self.subTest(revision=revision):
                self.connect.reset_mock()
                self.run_cli({"issue": ISSUE, "comments": comments})
                self.connect.return_value.request.assert_called_once_with(
                    "GET", f"/api/multica/chief?id={ITEM_ID}&revision={revision}&issueId=issue-1", None,
                    {"Authorization": "Bearer chief", "Content-Type": "application/json"})

    def test_current_rejects_conflicting_payloads_for_the_same_latest_revision(self):
        marker = "<!-- chief-rev:" + "2" * 64 + " -->\n"
        comments = [{"author_type": "member", "content": marker + json.dumps(dict(PAYLOAD, revision=4, note=note))}
                    for note in ("stop", "implement")]
        self.run_cli({"issue": ISSUE, "comments": comments}, "reason=invalid_payload")
        self.connect.assert_not_called()

    def test_current_rejects_ambiguous_or_invalid_composite_before_network(self):
        bundle = {"issue": ISSUE, "comments": []}
        for data in [{"issue": ISSUE}, {"comments": []}, dict(bundle, issue=None), dict(bundle, issue=DIRECT),
                     dict(bundle, issue=dict(ISSUE, description="private")), dict(bundle, comments={}),
                     dict(bundle, comments=None), dict(bundle, comments=[None]), dict(bundle, issueId="issue-1"),
                     dict(bundle, revision=3), dict(DIRECT, comments=[]), dict(ISSUE, comments=[])]:
            with self.subTest(data=data):
                self.run_cli(data, "reason=invalid_payload")
        self.connect.assert_not_called()

    def test_current_rejects_invalid_fields_before_connecting(self):
        for key, values in [
            ("id", [None, 1, "a" * 63, "a" * 65, "A" * 64, "g" * 64, ITEM_ID + "\n"]),
            ("revision", [None, 0, -1, True, False, 3.0, "3"]),
        ]:
            for value in values:
                with self.subTest(key=key, value=value):
                    self.run_cli({**DIRECT, key: value}, "reason=invalid_payload")
                    description = MARKER + "\n" + json.dumps({**PAYLOAD, key: value})
                    self.run_cli(dict(ISSUE, description=description), "reason=invalid_payload")
        for issue_id in [None, 1, "", " ", "bad id", "issue/1", "issue?x", "i\n", "号", "a" * 101]:
            with self.subTest(issue_id=issue_id):
                self.run_cli(dict(ISSUE, id=issue_id), "reason=invalid_payload")
                self.run_cli(dict(DIRECT, issueId=issue_id), "reason=invalid_payload")
        self.connect.assert_not_called()

    def test_current_rejects_forged_or_malformed_description(self):
        line = json.dumps(PAYLOAD)
        for description in [
            None, 123, "", MARKER, line, "prefix" + ISSUE["description"],
            "<!-- chief:abc -->\n" + line, MARKER.upper() + "\n" + line,
            MARKER + "\r" + line, MARKER + "\n\n" + line, MARKER + "\n[1]",
            MARKER + "\nnot-json", MARKER + "\n" + json.dumps(PAYLOAD, indent=2),
            ISSUE["description"] + "\n" + line, MARKER + "\n" + json.dumps({"nested": PAYLOAD}),
            MARKER + "\n" + json.dumps({"id": ITEM_ID}), MARKER + '\n{"revision":3}',
            MARKER + '\n{"revision":1,' + line[1:], MARKER + '\n{"invalid":NaN,' + line[1:],
        ]:
            with self.subTest(description=description):
                self.run_cli(dict(ISSUE, description=description), "reason=invalid_payload")
        self.connect.assert_not_called()

    def test_current_rejects_ambiguous_or_incomplete_input(self):
        for data in ["", "not-json", [], {}, {"id": ITEM_ID, "revision": 3},
                     {"id": ITEM_ID, "issueId": "issue-1"}, {"issueId": "issue-1", "revision": 3},
                     dict(DIRECT, description=ISSUE["description"]), dict(DIRECT, description=None),
                     dict(ISSUE, issueId="issue-2"), '{"id":"other",' + json.dumps(DIRECT)[1:]]:
            with self.subTest(data=data):
                self.run_cli(data, "reason=invalid_payload")
        self.connect.assert_not_called()

    def test_current_rejects_malformed_utf8_before_connecting(self):
        for data in (ISSUE, DIRECT):
            raw = b'{"title":"\xff",' + json.dumps(data).encode()[1:]
            self.run_cli(raw, "reason=invalid_payload")
        self.connect.assert_not_called()

    def test_stale_or_invalid_current_check_stops(self):
        for body in [b'{"current":false,"private":"sensitive"}', b'{"current":"true"}',
                     b'{"current":1}', b'{"items":[]}']:
            with self.subTest(body=body):
                self.response.read.return_value = body
                self.run_cli(DIRECT, "reason=inactive_instruction")

    def test_errors_never_print_endpoint_credentials_response_or_exception(self):
        self.env["CHIEF_CALLBACK_TOKEN"] = "secret-token"
        for body in [b"secret-body", b'["private"]', b'{"current":false,"current":true}']:
            self.response.read.return_value = body
            self.run_cli(DIRECT, "reason=invalid_response")
        self.response.read.reset_mock()
        for status in [302, 403, 503]:
            self.response.status = status
            self.run_cli(DIRECT, f"status={status}")
        self.response.read.assert_not_called()
        for error in [OSError("secret-token"), client.HTTPException("private URL")]:
            self.connect.return_value.request.side_effect = error
            self.run_cli(DIRECT, "reason=network_error")
        self.connect.return_value.request.side_effect = ValueError("secret header")
        self.run_cli(DIRECT, "reason=request_failed")

    def test_invalid_operation_or_missing_configuration_never_connects(self):
        for args in [(), ("bad-command",), ("current", "secret-extra")]:
            self.run_cli(DIRECT, "reason=invalid_operation", args)
        del self.env["CHIEF_CALLBACK_TOKEN"]
        self.run_cli(DIRECT, "reason=missing_token")
        del self.env["CHIEF_RESULT_URL"]
        self.run_cli(DIRECT, "reason=invalid_endpoint")
        self.connect.assert_not_called()

    def test_other_modes_reject_unconfirmed_or_malformed_results(self):
        self.response.read.return_value = b'{"accepted":false,"message":"secret"}'
        self.run_cli({}, "reason=unconfirmed_delivery", ("chief",))
        self.response.read.return_value = b'{"accepted":true,"status":"private"}'
        self.run_cli({}, "reason=invalid_response", ("review",))
        self.run_cli({}, "reason=invalid_response", ("open",))

    def test_invalid_endpoint_is_redacted(self):
        for url in ["https://user:secret@relay.test/api/multica/chief",
                    "https://relay.test/api/multica/chief?token=secret",
                    "https://relay.test:secret/api/multica/chief", "https://[invalid"]:
            self.env["CHIEF_RESULT_URL"] = url
            self.run_cli(DIRECT, "reason=invalid_endpoint")
        self.connect.assert_not_called()
        self.env["CHIEF_RESULT_URL"] = "https://bad host/api/multica/chief"
        self.connect.side_effect = client.InvalidURL("private URL")
        self.run_cli(DIRECT, "reason=invalid_endpoint")

    def test_no_redirect(self):
        self.response.status = 302
        with self.assertRaises(ValueError):
            client.send("review", io.StringIO("{}"), self.env)
        self.response.read.assert_not_called()
        self.connect.assert_called_once()

    def test_no_insecure_endpoint(self):
        with self.assertRaises(ValueError):
            client.send("open", None, dict(self.env, CHIEF_RESULT_URL="http://relay.test/api/multica/chief"))
        self.connect.assert_not_called()
