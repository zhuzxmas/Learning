import datetime as dt
import json
import os
import tempfile
import unittest
from unittest.mock import patch

import summarize


class CollectorTests(unittest.TestCase):
    def setUp(self):
        self.window = summarize.beijing_window(
            dt.datetime(2026, 8, 20, 8, 0, tzinfo=summarize.BEIJING), days=14)
        summarize._SHARE_CACHE.clear()
        summarize._SHARE_FETCH_COUNT["n"] = 0
        summarize.EXCLUDED_EMAILS.clear()
        summarize.SELF_MAIL_MERGED.clear()
        summarize.OWN_ADDRESSES.clear()
        summarize.reset_run_stats()

    def test_forum_includes_new_topic_and_new_reply_only(self):
        index = {
            "topics": [
                {"id": "new", "title": "新主题", "author": "Nathan",
                 "created": "2026-08-18T01:00:00Z", "lastUpdated": "2026-08-18T01:00:00Z"},
                {"id": "old", "title": "旧主题", "author": "Celine",
                 "created": "2026-07-01T01:00:00Z", "lastUpdated": "2026-08-19T02:00:00Z"},
                {"id": "stale", "title": "无活动", "author": "Cloud",
                 "created": "2026-07-01T01:00:00Z", "lastUpdated": "2026-07-02T01:00:00Z"},
            ]
        }
        files = {
            "forum-index.json": json.dumps(index),
            "forum/new.json": json.dumps({"posts": [
                {"author": "Nathan", "content": "首楼", "created": "2026-08-18T01:00:00Z"}
            ]}),
            "forum/old.json": json.dumps({"posts": [
                {"author": "Celine", "content": "旧首楼", "created": "2026-07-01T01:00:00Z"},
                {"author": "Nathan", "content": "本期回复", "created": "2026-08-19T02:00:00Z"},
            ]}),
        }
        with patch.object(summarize, "get_text", side_effect=lambda token, base, path: files.get(path)):
            parts = summarize.collect_forum("token", "base", self.window)
        text = "\n".join(parts)
        self.assertEqual(len(parts), 2)
        self.assertTrue(any(part.startswith("### [贴吧] 旧主题\n") for part in parts))
        self.assertIn("主题：旧主题", text)
        self.assertIn("新主题", text)
        self.assertIn("本期回复", text)
        self.assertNotIn("旧首楼", text)
        self.assertNotIn("无活动", text)

    def test_blog_uses_publication_time_not_modified_time(self):
        index = {"posts": [
            {"id": "2026-08-18-01", "title": "本期发表", "date": "2026-08-18",
             "created": "2026-08-18T01:00:00Z", "tags": ["育儿", "家庭"]},
            {"id": "2026-07-01-01", "title": "旧文修改", "date": "2026-07-01",
             "created": "2026-07-01T01:00:00Z"},
            {"id": "2026-08-10-01", "title": "旧格式本期文章", "date": "2026-08-10"},
        ]}
        files = [
            {"name": "2026-08-18-01.md", "file": {}, "lastModifiedDateTime": "2026-08-18T02:00:00Z"},
            {"name": "2026-07-01-01.md", "file": {}, "lastModifiedDateTime": "2026-08-19T02:00:00Z"},
            {"name": "2026-08-10-01.md", "file": {}, "lastModifiedDateTime": "2026-08-10T02:00:00Z"},
        ]
        texts = {
            "blog-index.json": json.dumps(index),
            "posts/2026-08-18-01.md": "新正文",
            "posts/2026-07-01-01.md": "旧正文被修改",
            "posts/2026-08-10-01.md": "旧格式正文",
        }
        with patch.object(summarize, "resolve_folder", return_value="blog-base"), \
             patch.object(summarize, "list_children", return_value=files), \
             patch.object(summarize, "get_text", side_effect=lambda token, base, path: texts.get(path)):
            _, parts = summarize.collect_blog("token", self.window)
        text = "\n".join(parts)
        self.assertIn("本期发表", text)
        self.assertIn("标签：育儿、家庭", text)
        self.assertIn("旧格式本期文章", text)
        self.assertNotIn("旧文修改", text)

    def test_blog_excludes_annual_bodies_but_comments_remain_independent(self):
        index = {"posts": [
            {"id": "new-kind", "title": "2025 年度总结", "created": "2026-08-18T01:00:00Z",
             "kind": "annual-summary", "tags": ["年度总结"]},
            {"id": "legacy-tag", "title": "旧年度报告", "created": "2026-08-18T02:00:00Z",
             "tags": "年度总结"},
            {"id": "legacy-title", "title": "2024年度总结", "created": "2026-08-18T03:00:00Z"},
            {"id": "ordinary", "title": "1月10日普通文章", "created": "2026-08-18T04:00:00Z",
             "tags": ["家庭"]},
        ]}
        files = [{"name": post["id"] + ".md", "file": {}} for post in index["posts"]]
        texts = {"blog-index.json": json.dumps(index),
                 **{"posts/%s.md" % post["id"]: post["id"] + "正文" for post in index["posts"]}}
        with patch.object(summarize, "resolve_folder", return_value="blog-base"), \
             patch.object(summarize, "list_children", return_value=files), \
             patch.object(summarize, "get_text", side_effect=lambda token, base, path: texts.get(path)):
            _, parts = summarize.collect_blog("token", self.window)
        body = "\n".join(parts)
        self.assertIn("1月10日普通文章", body)
        self.assertNotIn("new-kind正文", body)
        self.assertNotIn("legacy-tag正文", body)
        self.assertNotIn("legacy-title正文", body)
        self.assertEqual(summarize.stat("blog_excluded_annual"), 3)

        comment_texts = {
            "blog-index.json": json.dumps(index),
            "comments/new-kind.json": json.dumps({"comments": [
                {"author": "Celine", "content": "年度报告下的新评论", "created": "2026-08-19T01:00:00Z"},
            ]}),
        }
        with patch.object(summarize, "list_children", return_value=[{"name": "new-kind.json", "file": {}}]), \
             patch.object(summarize, "get_text", side_effect=lambda token, base, path: comment_texts.get(path)):
            comments = summarize.collect_blog_comments("token", "blog-base", self.window)
        self.assertIn("年度报告下的新评论", comments[0])

    def test_annual_summary_classification(self):
        self.assertTrue(summarize.is_annual_summary_post({"kind": "annual-summary"}))
        self.assertTrue(summarize.is_annual_summary_post({"tags": "年度总结"}))
        self.assertTrue(summarize.is_annual_summary_post({"title": "2025 年度总结"}))
        self.assertFalse(summarize.is_annual_summary_post({"title": "年度总结的一些想法"}))
        self.assertEqual(summarize.normalized_tags("家庭"), ["家庭"])

    def test_scheduled_duplicate_skips_but_manual_rerun_does_not(self):
        with patch.dict(os.environ, {"SUMMARY_SCHEDULED": "true"}), \
             patch.object(summarize, "get_text", return_value="# existing") as get_text:
            self.assertTrue(summarize.should_skip_scheduled_summary(
                "token", "base", "summaries/summary-2026-08-20.md"))
            get_text.assert_called_once()
        with patch.dict(os.environ, {"SUMMARY_SCHEDULED": "false"}), \
             patch.object(summarize, "get_text") as get_text:
            self.assertFalse(summarize.should_skip_scheduled_summary(
                "token", "base", "summaries/summary-2026-08-20.md"))
            get_text.assert_not_called()

    def test_travel_uses_visit_date_and_includes_boundaries(self):
        records = {"records": [
            {"title": "起始日", "date": "2026-08-06", "people": ["Nathan"],
             "remark": "边界", "modified": "2026-01-01T00:00:00Z"},
            {"title": "结束日", "date": "2026-08-20", "people": ["Cloud"],
             "remark": "当天", "modified": "2026-01-01T00:00:00Z"},
            {"title": "过早", "date": "2026-08-05", "people": [],
             "modified": "2026-08-19T00:00:00Z"},
        ]}
        with patch.object(summarize, "resolve_folder", return_value="travel-base"), \
             patch.object(summarize, "get_text", return_value=json.dumps(records)):
            parts = summarize.collect_travel("token", self.window)
        self.assertEqual(len(parts), 1)
        self.assertIn("起始日", parts[0])
        self.assertIn("结束日", parts[0])
        self.assertNotIn("过早", parts[0])
        self.assertNotIn("modified", parts[0])

    def test_configured_beijing_now(self):
        with patch.dict("os.environ", {"SUMMARY_END_BEIJING": "2026-08-22 06:11"}):
            end = summarize.configured_beijing_now()
        self.assertEqual(end.isoformat(), "2026-08-22T06:11:00+08:00")

    def test_chat_excludes_files_after_fixed_end(self):
        files = [
            {"name": "inside.json", "file": {}, "lastModifiedDateTime": "2026-08-21T22:10:00Z"},
            {"name": "after.json", "file": {}, "lastModifiedDateTime": "2026-08-21T22:12:00Z"},
        ]
        texts = {
            "chat-index.json": json.dumps({"convs": [
                {"id": "inside", "title": "窗口内"}, {"id": "after", "title": "窗口后"}
            ]}),
            "chats/inside.json": json.dumps({"messages": [
                {"role": "user", "content": "无时间戳历史", "created": None},
                {"role": "user", "content": "窗口前消息", "created": "2026-08-01T01:00:00Z"},
                {"role": "user", "content": "保留", "created": "2026-08-20T01:00:00Z"},
                {"role": "assistant", "content": "保留回答", "created": "2026-08-20T01:01:00Z"},
            ]}),
            "chats/after.json": json.dumps({"messages": [{"role": "user", "content": "排除", "created": "2026-08-21T22:12:00Z"}]}),
        }
        window = summarize.beijing_window(
            dt.datetime(2026, 8, 22, 6, 11, tzinfo=summarize.BEIJING), days=14)
        with patch.object(summarize, "resolve_folder", return_value="chat-base"), \
             patch.object(summarize, "list_children", return_value=files), \
             patch.object(summarize, "get_text", side_effect=lambda token, base, path: texts.get(path)):
            parts = summarize.collect_chats("token", window)
        self.assertEqual(len(parts), 1)
        self.assertIn("窗口内", parts[0])
        self.assertIn("保留回答", parts[0])
        self.assertNotIn("无时间戳历史", parts[0])
        self.assertNotIn("窗口前消息", parts[0])
        self.assertNotIn("窗口后", parts[0])

    def test_summary_model_from_onedrive_and_fallback(self):
        with patch.object(summarize, "DEEPSEEK_MODEL", ""), \
             patch.object(summarize, "get_text", return_value=json.dumps({"model": "deepseek-v4-pro"})):
            self.assertEqual(summarize.load_summary_model("token", "base"), "deepseek-v4-pro")
        with patch.object(summarize, "DEEPSEEK_MODEL", ""), \
             patch.object(summarize, "get_text", return_value=None):
            self.assertEqual(summarize.load_summary_model("token", "base"), "deepseek-v4-flash")
        with patch.object(summarize, "DEEPSEEK_MODEL", "explicit-model"):
            self.assertEqual(summarize.load_summary_model("token", "base"), "explicit-model")

    def test_comments_use_publication_time_without_article_body(self):
        files = [{"name": "old-article.json", "file": {}, "lastModifiedDateTime": "2026-08-19T00:00:00Z"}]
        texts = {
            "blog-index.json": json.dumps({"posts": [{"id": "old-article", "title": "旧文章"}]}),
            "comments/old-article.json": json.dumps({"comments": [
                {"author": "Celine", "content": "本期新评论", "created": "2026-08-19T01:00:00Z"},
                {"author": "Nathan", "content": "旧评论被修改", "created": "2026-07-01T01:00:00Z", "modified": "2026-08-19T02:00:00Z"},
            ]}),
        }
        with patch.object(summarize, "list_children", return_value=files), \
             patch.object(summarize, "get_text", side_effect=lambda token, base, path: texts.get(path)):
            parts = summarize.collect_blog_comments("token", "base", self.window)
        text = "\n".join(parts)
        self.assertIn("[博客评论] 旧文章", text)
        self.assertIn("本期新评论", text)
        self.assertNotIn("旧评论被修改", text)
        self.assertNotIn("文章正文", text)

    def test_summary_comment_uses_original_article_id_from_file(self):
        files = [{"name": "summary_3A_3Asummary-2026-08-22.md.json", "file": {}}]
        texts = {
            "blog-index.json": json.dumps({"posts": []}),
            "comments/summary_3A_3Asummary-2026-08-22.md.json": json.dumps({
                "articleId": "summary::summary-2026-08-22.md",
                "comments": [{"author": "Nathan", "content": "总结评论", "created": "2026-08-19T01:00:00Z"}],
            }),
        }
        with patch.object(summarize, "list_children", return_value=files), \
             patch.object(summarize, "get_text", side_effect=lambda token, base, path: texts.get(path)):
            parts = summarize.collect_blog_comments("token", "base", self.window)
        self.assertIn("[博客评论] 定期总结 · 2026-08-22", parts[0])
        self.assertIn("总结评论", parts[0])


    def test_email_collects_inbox_and_sent_and_skips_excluded(self):
        def mail(subject, when, sender, to=None, body="<p>正文</p>"):
            return {
                "receivedDateTime": when, "subject": subject,
                "from": {"emailAddress": {"address": sender}},
                "toRecipients": [{"emailAddress": {"address": t}} for t in (to or [])],
                "ccRecipients": [], "bodyPreview": "预览",
                "body": {"content": body},
            }

        inbox = {"value": [
            mail("窗口内来信", "2026-08-19T01:00:00Z", "friend@example.com"),
            mail("通知来信", "2026-08-19T02:00:00Z", "PowerAutomateNoReply@microsoft.com"),
            mail("股票筹码排行周报", "2026-08-19T02:30:00Z", "robot@example.com"),
            mail("12306购票提醒", "2026-08-19T02:45:00Z", "12306@rails.com.cn"),
            mail("窗口前来信", "2026-08-01T01:00:00Z", "old@example.com"),
        ]}
        sent = {"value": [
            mail("窗口内回信", "2026-08-19T03:00:00Z", "me@example.com", to=["friend@example.com"]),
        ]}

        class Resp:
            def __init__(self, data):
                self._data = data
                self.ok = True
                self.status_code = 200
                self.text = ""

            def json(self):
                return self._data

        def fake_get(url, **_kwargs):
            if "mailFolders/inbox" in url:
                return Resp(inbox)
            if "mailFolders/sentitems" in url:
                return Resp(sent)
            return Resp({"value": []})

        with patch.object(summarize, "PODCAST_FOLDER_SHARE_URL", ""), \
             patch.object(summarize, "_imap_credentials", return_value=("", "")), \
             patch.object(summarize.requests, "get", side_effect=fake_get):
            parts = summarize.collect_email("token", self.window)
        text = "\n".join(parts)
        self.assertEqual(len(parts), 2)
        self.assertIn("[邮件·收件]", text)
        self.assertIn("[邮件·发件]", text)
        self.assertIn("窗口内来信", text)
        self.assertIn("窗口内回信", text)
        self.assertIn("收件人：friend@example.com", text)
        self.assertNotIn("通知来信", text)
        self.assertNotIn("筹码排行", text)
        self.assertNotIn("12306购票提醒", text)
        self.assertNotIn("窗口前来信", text)

    def test_podcasts_filter_completed_at_and_include_review(self):
        records = {"records": [
            {"title": "本期单集", "showTitle": "节目A", "durationSeconds": 3723,
             "description": "简介文本", "review": "很好听",
             "completedAt": "2026-08-19T01:00:00Z"},
            {"title": "窗口前单集", "showTitle": "节目B", "durationSeconds": 60,
             "completedAt": "2026-08-01T01:00:00Z"},
        ]}
        with patch.object(summarize, "PODCAST_FOLDER_SHARE_URL", ""), \
             patch.object(summarize, "get_text", return_value=json.dumps(records)):
            parts = summarize.collect_podcasts("token", self.window)
        text = "\n".join(parts)
        self.assertEqual(len(parts), 1)
        self.assertIn("本期单集", text)
        self.assertIn("节目A", text)
        self.assertIn("1小时02分", text)
        self.assertIn("简介：简介文本", text)
        self.assertIn("评价：很好听", text)
        self.assertNotIn("窗口前单集", text)


    def test_imap_email_collects_inbox_and_sent_via_alias(self):
        def raw(subject, date, frm, to, body):
            return (
                "From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\n"
                "MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n%s"
                % (frm, to, subject, date, body)
            ).encode("utf-8")

        inbox = {
            b"1": raw("窗口内来信", "Wed, 19 Aug 2026 01:00:00 +0000",
                      "friend@example.com", "alias@example.com", "<p>来信正文</p>"),
            b"2": raw("通知来信", "Wed, 19 Aug 2026 02:00:00 +0000",
                      "PowerAutomateNoReply@microsoft.com", "me@example.com", "<p>x</p>"),
            b"3": raw("窗口前来信", "Sat, 01 Aug 2026 01:00:00 +0000",
                      "old@example.com", "me@example.com", "<p>x</p>"),
            b"5": raw("股票筹码排行周报", "Wed, 19 Aug 2026 04:00:00 +0000",
                      "robot@example.com", "me@example.com", "<p>x</p>"),
            b"6": raw("12306购票提醒", "Wed, 19 Aug 2026 05:00:00 +0000",
                      "12306@rails.com.cn", "me@example.com", "<p>x</p>"),
        }
        sent = {
            b"4": raw("窗口内回信", "Wed, 19 Aug 2026 03:00:00 +0000",
                      "me@example.com", "friend@example.com", "<p>回信正文</p>"),
        }

        class FakeIMAP:
            def __init__(self, *_args, **_kwargs):
                self.box = None

            def login(self, _user, _password):
                return ("OK", [b""])

            def list(self):
                return ("OK", [b'(\\HasNoChildren \\Sent) "/" "Sent Messages"',
                               b'(\\HasNoChildren) "/" "INBOX"'])

            def select(self, box, readonly=False):
                self.box = box
                return ("OK", [b"1"])

            def search(self, _charset, *_criteria):
                return ("OK", [b"1 2 3 5 6"]) if self.box == "INBOX" else ("OK", [b"4"])

            def fetch(self, mid, _spec):
                source = inbox if self.box == "INBOX" else sent
                return ("OK", [(b"1 (RFC822", source[mid]), b")"])

            def logout(self):
                return ("BYE", [b""])

        env = {
            "STOCK_MAIL_FROM": "me@example.com",
            "STOCK_MAIL_SMTP_PASSWORD": "secret",
            "CNMAS_IMAP_USER": "",
            "CNMAS_IMAP_PASSWORD": "",
        }
        with patch.dict("os.environ", env), \
             patch.object(summarize.imaplib, "IMAP4_SSL", FakeIMAP):
            parts = summarize.collect_imap_email(self.window)
        text = "\n".join(parts)
        self.assertEqual(len(parts), 2)
        self.assertIn("[邮件·cnmas·收件]", text)
        self.assertIn("[邮件·cnmas·发件]", text)
        self.assertIn("窗口内来信", text)
        self.assertIn("窗口内回信", text)
        self.assertIn("发件人：friend@example.com", text)
        self.assertIn("收件人：friend@example.com", text)
        self.assertIn("来信正文", text)
        self.assertNotIn("通知来信", text)
        self.assertNotIn("筹码排行", text)
        self.assertNotIn("12306购票提醒", text)
        self.assertNotIn("窗口前来信", text)

    def _gmail(self, subject, when, sender, to, mid=""):
        return {
            "receivedDateTime": when, "subject": subject,
            "from": {"emailAddress": {"address": sender}},
            "toRecipients": [{"emailAddress": {"address": t}} for t in to],
            "ccRecipients": [], "bodyPreview": "预览",
            "body": {"content": "<p>正文</p>"},
            "internetMessageId": mid,
        }

    def _raw_mail(self, subject, date, frm, to, mid="", body="<p>正文</p>"):
        mid_line = ("Message-ID: %s\r\n" % mid) if mid else ""
        return (
            "From: %s\r\nTo: %s\r\nSubject: %s\r\nDate: %s\r\n%s"
            "MIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n%s"
            % (frm, to, subject, date, mid_line, body)
        ).encode("utf-8")

    def _collect_email_with(self, graph_inbox=None, graph_sent=None,
                            imap_inbox=None, imap_sent=None, own=None):
        class Resp:
            def __init__(self, data):
                self._data = data
                self.ok = True
                self.status_code = 200
                self.text = ""

            def json(self):
                return self._data

        def fake_get(url, **_kwargs):
            if "/me?" in url:
                return Resp(own or {})
            if "mailFolders/inbox" in url:
                return Resp({"value": graph_inbox or []})
            if "mailFolders/sentitems" in url:
                return Resp({"value": graph_sent or []})
            return Resp({"value": []})

        class FakeIMAP:
            def __init__(self, *_args, **_kwargs):
                self.box = None

            def login(self, *_args):
                return ("OK", [b""])

            def list(self):
                return ("OK", [b'(\\HasNoChildren \\Sent) "/" "Sent Messages"',
                               b'(\\HasNoChildren) "/" "INBOX"'])

            def select(self, box, readonly=False):
                self.box = box
                return ("OK", [b"1"])

            def search(self, *_args):
                return ("OK", [b"1"]) if self.box == "INBOX" else ("OK", [b"6"])

            def fetch(self, mid, _spec):
                source = (imap_inbox or {}) if self.box == "INBOX" else (imap_sent or {})
                return ("OK", [(b"1 (RFC822", source.get(mid, b"")), b")"])

            def logout(self):
                return ("BYE", [b""])

        env = {
            "STOCK_MAIL_FROM": "me@cnmas.test",
            "STOCK_MAIL_SMTP_PASSWORD": "secret",
            "CNMAS_IMAP_USER": "me@cnmas.test",
            "CNMAS_IMAP_PASSWORD": "secret",
        }
        with patch.dict("os.environ", env), \
             patch.object(summarize, "CNMAS_DOMAIN", "cnmas.test"), \
             patch.object(summarize.imaplib, "IMAP4_SSL", FakeIMAP), \
             patch.object(summarize.requests, "get", side_effect=fake_get):
            return summarize.collect_email("token", self.window)

    def test_self_mail_outlook_to_cnmas_keeps_sent_copy(self):
        graph_sent = [self._gmail("自发自收A", "2026-08-19T03:00:00Z",
                                  "me@example.com", ["me@cnmas.test"], "<m1@x>")]
        imap_inbox = {b"1": self._raw_mail(
            "自发自收A", "Wed, 19 Aug 2026 03:00:00 +0000",
            "me@example.com", "me@cnmas.test", "<m1@x>")}
        parts = self._collect_email_with(
            graph_sent=graph_sent, imap_inbox=imap_inbox,
            own={"mail": "me@example.com"})
        text = "\n".join(parts)
        self.assertEqual(len(parts), 1)
        self.assertIn("[邮件·发件·自发自收]", text)
        self.assertIn("自发自收A", text)
        self.assertEqual(len(summarize.SELF_MAIL_MERGED), 1)
        self.assertEqual(summarize.SELF_MAIL_MERGED[0]["subject"], "自发自收A")
        report = summarize.build_run_report()
        self.assertIn("自发自收邮件", report)
        self.assertIn("自发自收A", report)

    def test_self_mail_cnmas_to_outlook_keeps_cnmas_sent_copy(self):
        graph_inbox = [self._gmail("自发自收B", "2026-08-19T04:00:00Z",
                                   "me@cnmas.test", ["me@example.com"], "<m2@x>")]
        imap_sent = {b"6": self._raw_mail(
            "自发自收B", "Wed, 19 Aug 2026 04:00:00 +0000",
            "me@cnmas.test", "me@example.com", "<m2@x>")}
        parts = self._collect_email_with(
            graph_inbox=graph_inbox, imap_sent=imap_sent,
            own={"mail": "me@example.com"})
        text = "\n".join(parts)
        self.assertEqual(len(parts), 1)
        self.assertIn("[邮件·cnmas·发件·自发自收]", text)

    def test_external_duplicate_is_not_folded(self):
        graph_inbox = [self._gmail("外部来信", "2026-08-19T05:00:00Z",
                                   "friend@example.com", ["me@example.com"], "<m3@x>")]
        imap_inbox = {b"1": self._raw_mail(
            "外部来信", "Wed, 19 Aug 2026 05:00:00 +0000",
            "friend@example.com", "me@example.com", "<m3@x>")}
        parts = self._collect_email_with(
            graph_inbox=graph_inbox, imap_inbox=imap_inbox,
            own={"mail": "me@example.com"})
        self.assertEqual(len(parts), 2)
        self.assertEqual(summarize.SELF_MAIL_MERGED, [])

    def test_self_mail_without_message_id_uses_subject_and_minute(self):
        graph_sent = [self._gmail("无ID自发", "2026-08-19T06:00:00Z",
                                  "me@example.com", ["me@cnmas.test"], "")]
        imap_inbox = {b"1": self._raw_mail(
            "无ID自发", "Wed, 19 Aug 2026 06:00:00 +0000",
            "me@example.com", "me@cnmas.test", "")}
        parts = self._collect_email_with(
            graph_sent=graph_sent, imap_inbox=imap_inbox,
            own={"mail": "me@example.com"})
        self.assertEqual(len(parts), 1)
        self.assertIn("自发自收", parts[0])


    def test_get_text_strips_utf8_bom(self):
        class Resp:
            status_code = 200
            ok = True
            text = "\ufeff{\"records\": []}"

        with patch.object(summarize.requests, "get", return_value=Resp()):
            text = summarize.get_text("token", "base", "podcast-history.json")
        self.assertEqual(text, "{\"records\": []}")


    def test_load_email_filters_merges_defaults_and_settings(self):
        settings = json.dumps({
            "emailExcludeSubjects": ["广告推广"],
            "emailExcludeSenders": ["Spam@Example.com"],
        })
        with patch.object(summarize, "get_text", return_value=settings):
            senders, subjects = summarize.load_email_filters("token", "base")
        self.assertIn("12306@rails.com.cn", senders)
        self.assertIn("powerautomatenoreply@microsoft.com", senders)
        self.assertIn("spam@example.com", senders)
        self.assertIn("筹码排行", subjects)
        self.assertIn("广告推广", subjects)

    def test_email_excluded_matches_subject_and_sender(self):
        self.assertTrue(summarize._email_excluded("a@b.com", "每日广告", set(), {"广告"}))
        self.assertTrue(summarize._email_excluded("A@B.com", "hi", {"a@b.com"}, set()))
        self.assertFalse(summarize._email_excluded("c@d.com", "hello", {"a@b.com"}, {"广告"}))


    def test_deepseek_share_urls_detected(self):
        html = ('<a href="https://chat.deepseek.com/share/abc123">分享</a> '
                'https://chat.deepseek.com/a/chat/s/def456')
        urls = summarize._deepseek_share_urls(html)
        self.assertIn("https://chat.deepseek.com/share/abc123", urls)
        self.assertIn("https://chat.deepseek.com/a/chat/s/def456", urls)

    def test_deepseek_share_text_from_next_data(self):
        html = ('<script id="__NEXT_DATA__" type="application/json">'
                '{"props":{"messages":[{"content":"这是 DeepSeek 分享出来的完整对话内容，用来验证提取逻辑。"}]}}'
                '</script>')
        text = summarize._deepseek_share_text(html)
        self.assertIn("完整对话内容", text)

    def test_append_deepseek_share_extracts_and_caches(self):
        html = ('<script id="__NEXT_DATA__" type="application/json">'
                '{"props":{"messages":[{"content":"这是 DeepSeek 分享出来的完整对话内容，用来验证总结逻辑。"}]}}'
                '</script>')

        class Resp:
            ok = True
            status_code = 200
            content = html.encode("utf-8")

        text = "邮件正文 https://chat.deepseek.com/share/abc123"
        with patch.object(summarize.requests, "get", return_value=Resp()) as fake_get:
            first = summarize._append_deepseek_shares(text)
            second = summarize._append_deepseek_shares(text)
        self.assertIn("【DeepSeek 分享内容】", first)
        self.assertIn("完整对话内容", first)
        self.assertEqual(first, second)
        self.assertEqual(fake_get.call_count, 1)


    def test_email_exclude_reason(self):
        self.assertEqual(
            summarize._email_exclude_reason("a@b.com", "每日广告", set(), {"广告"}),
            "主题关键词“广告”")
        self.assertIn("发件人", summarize._email_exclude_reason("a@b.com", "hi", {"a@b.com"}, set()))
        self.assertEqual(summarize._email_exclude_reason("c@d.com", "hello", set(), set()), "")
        self.assertIn("选股详情", summarize.EMAIL_EXCLUDED_SUBJECT_KEYWORDS)


    def test_get_text_retries_transient_503(self):
        class Resp:
            def __init__(self, status, text=""):
                self.status_code = status
                self.ok = 200 <= status < 300
                self.text = text

        responses = [Resp(503, "busy"), Resp(200, "content")]
        with patch.object(summarize.requests, "get", side_effect=responses) as fake_get, \
             patch.object(summarize.time, "sleep", return_value=None):
            self.assertEqual(summarize.get_text("token", "base", "travel.json"), "content")
        self.assertEqual(fake_get.call_count, 2)


    def test_mask_email_respects_log_email_meta(self):
        with patch.object(summarize, "LOG_EMAIL_META", False):
            self.assertEqual(summarize._mask_email("user@example.com"), "u***@example.com")
        with patch.object(summarize, "LOG_EMAIL_META", True):
            self.assertEqual(summarize._mask_email("user@example.com"), "user@example.com")

    def test_build_run_report_and_step_summary(self):
        summarize.RUN_STATS.update({
            "window": "2026-11-14 06:00 .. 2026-11-28 06:00",
            "model": "deepseek-v4-flash",
            "mailbox": "u***@example.com",
            "blog_scanned": 10, "blog_matched": 2,
            "graph_inbox": 8, "graph_sentitems": 2, "graph_included": 6,
            "graph_excl_sender": 4, "graph_excl_subject": 2,
            "podcast_total": 7, "podcast_matched": 7,
            "corpus_chars": 19621, "output": "summaries/summary-2026-11-28.md",
        })
        summarize.EXCLUDED_EMAILS.append({
            "direction": "收件", "when": "2026-11-19T01:00:00Z",
            "sender": "a@b.com", "subject": "每日广告", "reason": "主题关键词“广告”",
        })
        with patch.object(summarize, "LOG_EMAIL_META", False):
            report = summarize.build_run_report()
        self.assertIn("| Blog | 10 | 2 |", report)
        self.assertIn("Email (Outlook)", report)
        self.assertIn("19621 chars", report)
        self.assertNotIn("每日广告", report)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "summary.md")
            with patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": path}), \
                 patch.object(summarize, "LOG_EMAIL_META", True):
                summarize.write_step_summary()
            with open(path, encoding="utf-8") as fh:
                content = fh.read()
        self.assertIn("OneDrive 14-day summary", content)
        self.assertIn("每日广告", content)


if __name__ == "__main__":
    unittest.main()
