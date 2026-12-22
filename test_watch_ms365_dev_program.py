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
