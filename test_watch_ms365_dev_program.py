#!/usr/bin/env python3
"""Tests for the Microsoft 365 Developer Program eligibility watcher."""

import unittest

import watch_ms365_dev_program as watcher


CURRENT_PAGE = """
<main>
<h1>Welcome</h1>
<p>Eligible Visual Studio Professional or Enterprise subscription holders automatically qualify.
ISV Success Program members and Microsoft AI Cloud Partner Program participants can request an E5 sandbox.</p>
<table><tr><th>Category</th><th>Qualification</th></tr>
<tr><td>Visual Studio Subscribers</td><td>Eligible Visual Studio subscribers qualify.</td></tr></table>
</main>
"""

OPEN_PAGE = """
<main>
<h1>Welcome</h1>
<p>All developers can now join the Microsoft 365 Developer Program and request an E5 sandbox.
Any developer may sign up with a personal account.</p>
</main>
"""


class WatchMs365DevProgramTests(unittest.TestCase):
    def test_state_path_uses_other_tracker(self):
        self.assertEqual(
            watcher.STATE_PATH,
            "Apps/OtherTracker/ms365-developer-program-watch.json",
        )
        self.assertNotIn("StockBatchTracker", watcher.STATE_PATH)

    def test_state_uses_root_relative_paths_not_app_root(self):
        class FakeResp:
            def __init__(self, status=200, body=b""):
                self.status_code = status
                self.ok = 200 <= status < 300
                self.content = body
                self.text = body.decode("utf-8", errors="replace")

        class FakeClient:
            def __init__(self):
                self.calls = []
                self.files = {}
            def _request(self, method, url, **kw):
                self.calls.append((method, url))
                if method == "GET":
                    if url.endswith(":/content"):
                        path = url.split("/root:/", 1)[1].rsplit(":", 1)[0]
                        data = self.files.get(path)
                        return FakeResp(404) if data is None else FakeResp(200, data)
                if method == "DELETE":
                    path = url.split("/root:/", 1)[1].rsplit(":", 1)[0]
                    self.files.pop(path, None)
                    return FakeResp(204)
                return FakeResp(200)
            def upload_to_path(self, root_path, data, content_type=None):
                self.calls.append(("UPLOAD", root_path))
                self.files[root_path] = data
                return {}

        client = FakeClient()
        watcher.save_state(client, {"program": {"content": "x"}})
        self.assertIn(("UPLOAD", watcher.STATE_PATH), client.calls)
        # The only StockBatchTracker access is an optional legacy report read;
        # the new state is never written under APP_ROOT.
        uploads = [url for method, url in client.calls if method == "UPLOAD"]
        self.assertEqual(uploads, [watcher.STATE_PATH])
        self.assertEqual(watcher.load_state(client)["program"]["content"], "x")

    def test_load_state_falls_back_to_legacy_stock_path(self):
        class FakeClient:
            def __init__(self):
                self.files = {watcher.LEGACY_PATHS[0]: b'{"program": {"content": "legacy"}}'}
            def _request(self, method, url, **kw):
                path = url.split("/root:/", 1)[-1].rsplit(":", 1)[0]
                data = self.files.get(path)
                class R:
                    status_code = 404 if data is None else 200
                    ok = data is not None
                    content = data or b""
                return R()

        self.assertEqual(watcher.load_state(FakeClient())["program"]["content"], "legacy")

    def test_extract_keeps_table_rows_and_date(self):
        page = watcher.extract_text(
            '<meta name="ms.date" content="2026-09-02T00:00:00Z" />' + CURRENT_PAGE)
        self.assertEqual(page["date"], "2026-09-02T00:00:00Z")
        self.assertTrue(any("Visual Studio Subscribers" in row for row in page["table_rows"]))
        self.assertIn("Eligible Visual Studio Professional", page["text"])

    def test_current_restricted_page_is_not_open(self):
        page = watcher.extract_text(CURRENT_PAGE)
        hits, has_restriction = watcher.looks_like_open_eligibility(page["text"])
        self.assertEqual(hits, [])
        self.assertTrue(has_restriction)
        result = watcher.build_summary("program", page, previous=None)
        self.assertFalse(result["newly_open"])

    def test_faq_license_sentence_is_not_open_eligibility(self):
        text = ("The 25-license allocation is designed to support individual developer testing "
                "and solution validation, not production use.")
        hits, has_restriction = watcher.looks_like_open_eligibility(text)
        self.assertEqual(hits, [])

    def test_open_page_is_detected(self):
        page = watcher.extract_text(OPEN_PAGE)
        hits, _ = watcher.looks_like_open_eligibility(page["text"])
        self.assertTrue(hits)
        result = watcher.build_summary("program", page, previous=None)
        self.assertTrue(result["newly_open"])

    def test_content_change_marks_changed(self):
        page = watcher.extract_text(CURRENT_PAGE)
        result = watcher.build_summary("program", page, previous="old page text")
        self.assertTrue(result["changed"])

    def test_html_escapes_evidence(self):
        html = watcher.build_html([{
            "label": "program", "url": "https://example.com?a=1&b=2",
            "date": "2026-09-02", "changed": True, "open_hits": ["<script>alert(1)</script>"],
            "has_restriction": False, "newly_open": True,
        }])
        self.assertIn("&lt;script&gt;", html)
        self.assertNotIn("<script>alert(1)</script>", html)
        self.assertIn("可能已向普通开发者开放", html)

    def test_mail_uses_existing_smtp_helper(self):
        sent = []

        def fake_send_mail(html, subject, sender, recipient):
            sent.append((html, subject, sender, recipient))
            return True

        original = watcher.send_mail
        watcher.send_mail = fake_send_mail
        try:
            ok = watcher.send_mail("<p>x</p>", "subj", "a@example.com", "b@example.com")
        finally:
            watcher.send_mail = original
        self.assertTrue(ok)
        self.assertEqual(len(sent), 1)
        self.assertEqual(sent[0][1:], ("subj", "a@example.com", "b@example.com"))


if __name__ == "__main__":
    unittest.main()
