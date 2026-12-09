import datetime as dt
import unittest

import reminders_daily as r


TODAY = dt.date(2026, 12, 3)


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
        self.assertIn("生活提醒 · 2026-12-03", wecom)
        self.assertIn("妈妈生日", wecom)
        self.assertIn("还有 7 天", wecom)
        self.assertIn("记得订蛋糕", wecom)
        groups = r.group_email_entries([e for e in entries if e["channel"] == "email"])
        self.assertEqual(set(groups), {"a@example.com", "b@example.com"})
        subject, text, html_body = r.build_email(groups["a@example.com"], TODAY)
        self.assertIn("生活提醒", subject)
        self.assertIn("还有 7 天", text)
        self.assertIn("记得订蛋糕", html_body)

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
