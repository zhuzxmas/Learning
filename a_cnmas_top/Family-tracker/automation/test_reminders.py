import datetime as dt
import unittest
from types import SimpleNamespace
from unittest import mock

try:
    import reminders_daily as r
except ModuleNotFoundError:
    from automation import reminders_daily as r


TODAY = dt.date(2026, 12, 3)
SATURDAY = dt.date(2026, 12, 5)


class ReminderDateTests(unittest.TestCase):
    def test_solar_recurrence(self):
        def occ(record, today=TODAY):
            n = r.next_occurrence(record, today)
            return n["date"].isoformat() if n else None

        self.assertEqual(occ({"date": "1990-12-04", "repeat": "yearly"}), "2026-12-04")
        self.assertEqual(occ({"date": "1990-12-04", "repeat": "yearly"}, dt.date(2026, 12, 5)), "2027-12-04")
        self.assertEqual(occ({"date": "2024-02-29", "repeat": "yearly"}, dt.date(2026, 2, 1)), "2026-02-28")
        self.assertEqual(occ({"date": "2026-01-31", "repeat": "monthly"}, dt.date(2026, 2, 1)), "2026-02-28")
        self.assertEqual(occ({"date": "2026-01-15", "repeat": "monthly"}, dt.date(2026, 12, 20)), "2027-01-15")
        self.assertEqual(occ({"date": "2026-01-05", "repeat": "weekly"}), "2026-12-07")
        self.assertEqual(occ({"date": "2026-01-31", "repeat": "everyNMonths", "repeatN": 1}), "2026-12-31")
        self.assertEqual(
            occ({"date": "2026-01-01", "repeat": "everyNDays", "repeatN": 10}),
            "2026-12-07",
        )
        self.assertEqual(occ({"date": "2027-05-01", "repeat": "once"}), "2027-05-01")
        self.assertEqual(occ({"date": "2026-01-01", "repeat": "once"}), "2026-01-01")

    def test_lunar_conversion(self):
        self.assertEqual(r.lunar_to_solar(2024, 1, 1, False), dt.date(2024, 2, 10))
        self.assertEqual(r.lunar_to_solar(2023, 2, 1, True), dt.date(2023, 3, 22))
        self.assertEqual(r.lunar_to_solar(2024, 2, 1, True), dt.date(2024, 3, 10))
        self.assertEqual(r.solar_to_lunar(dt.date(2024, 2, 10))["month"], 1)
        self.assertTrue(r.solar_to_lunar(dt.date(2023, 3, 22))["isLeap"])

    def test_lunar_next_occurrence(self):
        record = {"calendar": "lunar", "lunarMonth": 1, "lunarDay": 1, "repeat": "yearly"}
        n = r.next_occurrence(record, TODAY)
        self.assertIsNotNone(n)
        self.assertEqual(n["date"].isoformat(), "2027-02-06")
        self.assertEqual(n["label"], "农历正月初一")

    def test_countdown_and_advance_days(self):
        self.assertEqual(r.format_countdown(0), "今天")
        self.assertEqual(r.format_countdown(1), "明天")
        self.assertEqual(r.format_countdown(7), "还有 7 天")
        self.assertEqual(r.format_countdown(-2), "已过期 2 天")
        self.assertEqual(r.parse_advance_days("30,7,1,0"), [30, 7, 1, 0])
        self.assertEqual(r.parse_advance_days(None), [7, 1, 0])

    def test_week_day_countdown(self):
        self.assertEqual(r.format_weeks_days(0), "今天")
        self.assertEqual(r.format_weeks_days(6), "剩 6 天")
        self.assertEqual(r.format_weeks_days(7), "剩 1 周")
        self.assertEqual(r.format_weeks_days(9), "剩 1 周 2 天")

    def test_qingming_formula_known_dates(self):
        expected = {
            2024: "2024-04-04",
            2025: "2025-04-04",
            2026: "2026-04-05",
            2027: "2027-04-05",
            2028: "2028-04-04",
        }
        for year, date in expected.items():
            with self.subTest(year=year):
                self.assertEqual(r.qingming_date(year).isoformat(), date)

    def test_important_dates_include_today_merge_and_expiry(self):
        holidays, special = r.important_dates(dt.date(2020, 10, 1))
        names = next(names for date, names in holidays if date == dt.date(2020, 10, 1))
        self.assertEqual(set(names), {"中秋节（农历八月十五）", "国庆节"})
        self.assertEqual(len(holidays), 1)
        self.assertEqual(special, list(r.SPECIAL_DATES))

        _, on_date = r.important_dates(dt.date(2027, 4, 30))
        self.assertEqual(on_date[0], dt.date(2027, 4, 30))
        _, after_date = r.important_dates(dt.date(2027, 5, 1))
        self.assertNotIn(dt.date(2027, 4, 30), after_date)

    def test_important_summary_and_daily_key(self):
        today = dt.date(2027, 4, 30)
        block = r.build_important_block(today)
        self.assertIn("#### 下一个法定节假日 劳动节\n- 2027-05-01 剩 1 天", block)
        self.assertIn("固定重要日期", block)
        self.assertIn("2027-04-30 · 今天", block)
        self.assertNotIn("2028-04-30", block)
        self.assertNotIn("2029-04-30", block)
        after_first = r.build_important_block(dt.date(2027, 5, 1))
        self.assertIn("2028-04-30 ·", after_first)
        self.assertNotIn("2027-04-30", after_first)
        self.assertNotIn("2029-04-30", after_first)
        self.assertIn("- 2029-04-30 ·", r.build_important_block(dt.date(2028, 5, 1)))
        self.assertIn("- 无尚未过期日期", r.build_important_block(dt.date(2029, 5, 1)))
        self.assertTrue(r.fixed_dates_exhausted(dt.date(2029, 5, 1)))
        self.assertFalse(r.fixed_dates_exhausted(dt.date(2029, 4, 30)))
        holiday_today = r.build_important_block(dt.date(2027, 1, 1))
        self.assertIn("#### 下一个法定节假日 元旦\n- 2027-01-01 今天", holiday_today)
        self.assertEqual(
            r.important_countdown_key(today),
            "important-countdown-v1|2027-04-30|wecom",
        )
        self.assertFalse(r.should_send_important_countdown(TODAY))
        self.assertTrue(r.should_send_important_countdown(SATURDAY))


class ReminderDeliveryTests(unittest.TestCase):
    def make_record(self, **overrides):
        record = {
            "id": "r1",
            "title": "妈妈生日",
            "category": "birthday",
            "calendar": "solar",
            "date": "1990-12-10",
            "repeat": "yearly",
            "advanceDays": [7, 1, 0],
            "emailTo": ["a@example.com", "b@example.com"],
            "wecom": True,
            "note": "记得订蛋糕",
        }
        record.update(overrides)
        return record

    def test_due_entries_channels_and_idempotency(self):
        record = self.make_record()
        entries = r.due_entries([record], TODAY, {"sent": {}})
        self.assertEqual({e["channel"] for e in entries}, {"wecom", "email"})
        self.assertEqual(len(entries), 3)
        sent = {"sent": {e["key"]: "2026-12-03T04:00:00+08:00" for e in entries}}
        self.assertEqual(r.due_entries([record], TODAY, sent), [])

    def test_missed_day_uses_latest_milestone(self):
        record = self.make_record()
        day6 = dt.date(2026, 12, 4)
        entries = r.due_entries([record], day6, {"sent": {}})
        self.assertEqual(len(entries), 3)
        self.assertTrue(entries[0]["key"].endswith("|7|wecom"))
        sent = {"sent": {e["key"]: "2026-12-04T04:00:00+08:00" for e in entries}}
        self.assertEqual(r.due_entries([record], day6, sent), [])
        day1 = dt.date(2026, 12, 9)
        next_entries = r.due_entries([record], day1, sent)
        self.assertEqual(len(next_entries), 3)
        self.assertTrue(next_entries[0]["key"].endswith("|1|wecom"))

    def test_not_due_outside_window(self):
        record = self.make_record(advanceDays=[3])
        self.assertEqual(r.due_entries([record], TODAY, {"sent": {}}), [])

    def test_expired_reminder_is_skipped(self):
        record = self.make_record(expireDate="2026-12-06")
        nxt = r.next_occurrence(record, TODAY)
        self.assertTrue(nxt["expired"])
        self.assertEqual(r.due_entries([record], TODAY, {"sent": {}}), [])

    def test_done_and_invalid_date_are_skipped(self):
        self.assertEqual(r.due_entries([self.make_record(done=True)], TODAY, {"sent": {}}), [])
        bad = self.make_record(date="not-a-date")
        self.assertEqual(r.due_entries([bad], TODAY, {"sent": {}}), [])

    def test_email_validation_and_masking(self):
        self.assertTrue(r.valid_email("a@example.com"))
        self.assertFalse(r.valid_email("bad"))
        self.assertFalse(r.valid_email("a b@example.com"))
        self.assertEqual(r.mask_email("alice@example.com"), "al***@example.com")

    def test_wecom_and_email_messages(self):
        record = self.make_record()
        entries = r.due_entries([record], TODAY, {"sent": {}})
        wecom = r.build_wecom_message([e for e in entries if e["channel"] == "wecom"], TODAY)
        self.assertIn("重要日期摘要", wecom)
        self.assertIn("生活提醒 · 2026-12-03", wecom)
        self.assertIn("妈妈生日", wecom)
        self.assertIn("剩 7 天", wecom)
        self.assertNotIn("还有 7 天", wecom)
        self.assertIn("记得订蛋糕", wecom)
        groups = r.group_email_entries([e for e in entries if e["channel"] == "email"])
        self.assertEqual(set(groups), {"a@example.com", "b@example.com"})
        subject, text, html_body = r.build_email(groups["a@example.com"], TODAY)
        self.assertIn("生活提醒", subject)
        self.assertIn("还有 7 天", text)
        self.assertNotIn("重要日期摘要", text)
        self.assertIn("记得订蛋糕", html_body)

    def test_wecom_packing_uses_utf8_bytes_and_whole_items(self):
        entries = []
        for index in range(3):
            record = self.make_record(id="r%d" % index, title="提醒%d" % index, note="中" * 500)
            entries.extend(e for e in r.due_entries([record], TODAY, {"sent": {}}) if e["channel"] == "wecom")
        fixed = r.build_important_block(TODAY)
        content, included = r.pack_wecom_message(entries, TODAY, True, len(fixed.encode("utf-8")) + 1700)
        self.assertLessEqual(len(content.encode("utf-8")), len(fixed.encode("utf-8")) + 1700)
        self.assertIn(fixed, content)
        self.assertGreater(len(included), 0)
        self.assertLess(len(included), len(entries))
        for entry in included:
            self.assertIn(r.item_title(entry["record"]), content)
        omitted_titles = [r.item_title(e["record"]) for e in entries if e not in included]
        self.assertTrue(all(title not in content for title in omitted_titles))

    def test_send_wecom_rejects_oversize_utf8_without_truncating(self):
        with mock.patch.dict("os.environ", {"QY_WECHAT_API_KEY": "key"}):
            with self.assertRaises(ValueError):
                r.send_wecom("中" * 1366)

    def test_run_without_reminders_sends_fixed_summary_and_is_idempotent(self):
        class Summary:
            def get_text(self, token, folder, name):
                return None

        sent = {"sent": {}}
        args = SimpleNamespace(test_email=None, today=SATURDAY.isoformat(), dry_run=False)
        with mock.patch.object(r, "authenticate", return_value=("token", "folder", Summary())), \
                mock.patch.object(r, "load_sent", return_value=sent), \
                mock.patch.object(r, "send_wecom") as send_wecom, \
                mock.patch.object(r, "put_json") as put_json, \
                mock.patch("builtins.print"):
            self.assertEqual(r.run(args), 0)
            send_wecom.assert_called_once()
            self.assertIn(r.important_countdown_key(SATURDAY), sent["sent"])
            put_json.assert_called_once()

            send_wecom.reset_mock()
            put_json.reset_mock()
            self.assertEqual(r.run(args), 0)
            send_wecom.assert_not_called()
            put_json.assert_not_called()

    def test_fixed_dates_exhausted_emails_admin_once(self):
        class Summary:
            def get_text(self, token, folder, name):
                return None

        saturday_after = dt.date(2029, 5, 5)
        self.assertEqual(saturday_after.weekday(), 5)
        sent = {"sent": {}}
        args = SimpleNamespace(test_email=None, today=saturday_after.isoformat(), dry_run=False)
        with mock.patch.dict("os.environ", {"STOCK_MAIL_TO": "owner@example.com"}), \
                mock.patch.object(r, "authenticate", return_value=("token", "folder", Summary())), \
                mock.patch.object(r, "load_sent", return_value=sent), \
                mock.patch.object(r, "send_wecom") as send_wecom, \
                mock.patch.object(r, "send_email") as send_email, \
                mock.patch.object(r, "put_json") as put_json, \
                mock.patch.object(r, "prune_sent"), \
                mock.patch("builtins.print"):
            rc = r.run(args)
            self.assertEqual(rc, 0)
            send_wecom.assert_called_once()
            send_email.assert_called_once()
            to_addr, subject, text, _html = send_email.call_args[0]
            self.assertEqual(to_addr, "owner@example.com")
            self.assertIn("固定重要日期", subject)
            self.assertIn("2029-04-30", text)
            saved = put_json.call_args[0][3]
            self.assertIn(r.FIXED_DATES_EXHAUSTED_KEY, saved["sent"])
            wecom_content = send_wecom.call_args[0][0]
            self.assertIn("- 无尚未过期日期", wecom_content)

            # Next Saturday: no repeat notice, fixed summary still sent without fixed dates.
            next_week = dt.date(2029, 5, 12)
            args = SimpleNamespace(test_email=None, today=next_week.isoformat(), dry_run=False)
            send_email.reset_mock()
            send_wecom.reset_mock()
            self.assertEqual(r.run(args), 0)
            send_email.assert_not_called()
            send_wecom.assert_called_once()

    def test_fixed_dates_exhausted_email_failure_retries(self):
        class Summary:
            def get_text(self, token, folder, name):
                return None

        saturday_after = dt.date(2029, 5, 5)
        sent = {"sent": {}}
        args = SimpleNamespace(test_email=None, today=saturday_after.isoformat(), dry_run=False)
        with mock.patch.dict("os.environ", {"STOCK_MAIL_TO": "owner@example.com"}), \
                mock.patch.object(r, "authenticate", return_value=("token", "folder", Summary())), \
                mock.patch.object(r, "load_sent", return_value=sent), \
                mock.patch.object(r, "send_wecom"), \
                mock.patch.object(r, "send_email", side_effect=RuntimeError("failed")), \
                mock.patch.object(r, "put_json") as put_json, \
                mock.patch.object(r, "prune_sent"), \
                mock.patch("builtins.print"):
            self.assertEqual(r.run(args), 1)
            saved = put_json.call_args[0][3]
        self.assertNotIn(r.FIXED_DATES_EXHAUSTED_KEY, saved["sent"])

    def test_run_failure_does_not_mark_fixed_summary(self):
        class Summary:
            def get_text(self, token, folder, name):
                return None

        sent = {"sent": {}}
        args = SimpleNamespace(test_email=None, today=SATURDAY.isoformat(), dry_run=False)
        with mock.patch.object(r, "authenticate", return_value=("token", "folder", Summary())), \
                mock.patch.object(r, "load_sent", return_value=sent), \
                mock.patch.object(r, "send_wecom", side_effect=RuntimeError("failed")), \
                mock.patch.object(r, "put_json"), \
                mock.patch("builtins.print"):
            self.assertEqual(r.run(args), 1)
        self.assertNotIn(r.important_countdown_key(SATURDAY), sent["sent"])

    def test_non_saturday_without_due_reminders_does_not_send_important_summary(self):
        class Summary:
            def get_text(self, token, folder, name):
                return None

        args = SimpleNamespace(test_email=None, today=TODAY.isoformat(), dry_run=False)
        with mock.patch.object(r, "authenticate", return_value=("token", "folder", Summary())), \
                mock.patch.object(r, "load_sent", return_value={"sent": {}}), \
                mock.patch.object(r, "send_wecom") as send_wecom, \
                mock.patch.object(r, "put_json") as put_json, \
                mock.patch("builtins.print"):
            self.assertEqual(r.run(args), 0)
        send_wecom.assert_not_called()
        put_json.assert_not_called()

    def test_resend_important_only_skips_reminders_email_and_idempotency(self):
        class Summary:
            def get_text(self, token, folder, name):
                self.fail("resend should not read reminder files")

        summary = Summary()
        sent = {"sent": {r.important_countdown_key(TODAY): "already"}}
        args = SimpleNamespace(
            test_email=None,
            today=TODAY.isoformat(),
            dry_run=False,
            resend_important_only=True,
        )
        with mock.patch.object(r, "authenticate", return_value=("token", "folder", summary)), \
                mock.patch.object(r, "load_sent") as load_sent, \
                mock.patch.object(r, "send_wecom") as send_wecom, \
                mock.patch.object(r, "send_email") as send_email, \
                mock.patch.object(r, "put_json") as put_json, \
                mock.patch("builtins.print"):
            self.assertEqual(r.run(args), 0)
        send_wecom.assert_called_once()
        self.assertIn("重要日期摘要", send_wecom.call_args.args[0])
        self.assertNotIn("生活提醒", send_wecom.call_args.args[0])
        load_sent.assert_not_called()
        send_email.assert_not_called()
        put_json.assert_not_called()
        self.assertEqual(sent["sent"], {r.important_countdown_key(TODAY): "already"})

    def test_only_packed_wecom_entries_are_marked_email_still_sends(self):
        records = [
            self.make_record(id="small", title="短提醒", note="简短"),
            self.make_record(id="large", title="长提醒", note="中" * 1400),
        ]
        data = {"records": records}

        class Summary:
            def get_text(self, token, folder, name):
                return __import__("json").dumps(data) if name == r.REMINDERS_FILE else None

        sent = {"sent": {r.important_countdown_key(TODAY): "already"}}
        args = SimpleNamespace(test_email=None, today=TODAY.isoformat(), dry_run=False)
        with mock.patch.object(r, "authenticate", return_value=("token", "folder", Summary())), \
                mock.patch.object(r, "load_sent", return_value=sent), \
                mock.patch.object(r, "send_wecom") as send_wecom, \
                mock.patch.object(r, "send_email") as send_email, \
                mock.patch.object(r, "put_json"), \
                mock.patch("builtins.print"):
            self.assertEqual(r.run(args), 0)
        send_wecom.assert_called_once()
        self.assertIn("短提醒", send_wecom.call_args.args[0])
        self.assertNotIn("长提醒", send_wecom.call_args.args[0])
        self.assertEqual(send_email.call_count, 2)
        wecom_keys = [key for key in sent["sent"] if key.endswith("|wecom") and key != r.important_countdown_key(TODAY)]
        self.assertEqual(len(wecom_keys), 1)
        self.assertTrue(wecom_keys[0].startswith("small|"))
        self.assertEqual(len([key for key in sent["sent"] if "|email|" in key]), 4)

    def test_sent_log_pruning(self):
        sent = {"sent": {"old": "2024-01-01T00:00:00+08:00", "new": "2026-12-03T00:00:00+08:00"}}
        r.prune_sent(sent, TODAY)
        self.assertNotIn("old", sent["sent"])
        self.assertIn("new", sent["sent"])

    def test_category_label_legacy_and_custom(self):
        self.assertEqual(r.category_label("birthday"), "生日")
        self.assertEqual(r.category_label("宠物"), "宠物")
        self.assertEqual(r.category_label(""), "其他")
        self.assertEqual(r.category_label(None), "其他")


if __name__ == "__main__":
    unittest.main()
