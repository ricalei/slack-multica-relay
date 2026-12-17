import importlib.util
import io
import unittest
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "scripts/chief-result.py"
spec = importlib.util.spec_from_file_location("chief_result", SOURCE)
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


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

    def test_open(self):
        self.response.read.return_value = b'{"items":[]}'
        self.assertEqual(client.send("open", None, self.env), [])
        self.assertEqual(self.connect.return_value.request.call_args.args[0], "GET")

    def test_current_owner_issue(self):
        data = '{"id":"abc","revision":3,"issueId":"issue-1","ignored":"private"}'
        self.response.read.return_value = b'{"current":true}'
        self.assertEqual(client.send("current", io.StringIO(data), self.env), {"current": True})
        args = self.connect.return_value.request.call_args.args
        self.assertEqual(args[:3], ("GET", "/api/multica/chief?id=abc&revision=3&issueId=issue-1", None))
        self.assertEqual(args[3]["Authorization"], "Bearer chief")

    def test_stale_or_invalid_current_check_stops(self):
        for body in [b'{"current":false}', b'{"current":"true"}', b'{"items":[]}']:
            with self.subTest(body=body), self.assertRaises(ValueError):
                self.response.read.return_value = body
                client.send("current", io.StringIO('{"id":"abc","revision":3,"issueId":"old"}'), self.env)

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
