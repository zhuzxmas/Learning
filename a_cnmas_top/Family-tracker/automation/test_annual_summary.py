#!/usr/bin/env python3
"""Network-free tests for annual_summary.py."""

import unittest
from unittest import mock

import annual_summary
import charts
import stock_realization


class AnnualSummaryTests(unittest.TestCase):
    def test_stock_realization_parity_and_year_boundary(self):
        rows = [
            {"id": "b1", "code": "AAA", "account": "A", "date": "2023-12-31", "shares": -10, "total": -1000, "realizationVersion": 2},
            {"id": "s1", "code": "AAA", "account": "A", "date": "2024-12-31", "shares": 4, "total": 480, "realizationVersion": 2},
            {"id": "d1", "code": "AAA", "account": "A", "date": "2025-01-01", "shares": 0, "total": 20, "realizationVersion": 2},
        ]
        events = stock_realization.derive(rows)
        self.assertEqual(events[0]["pnl"], 80)
        stats_2024 = annual_summary.compute_stats(2024, {"stock": rows})
        stats_2025 = annual_summary.compute_stats(2025, {"stock": rows})
        self.assertEqual(stats_2024["stock"]["pnl"], 80)
        self.assertEqual(stats_2025["stock"]["dividends"], 20)
        self.assertEqual(stats_2024["stock"]["holdings"][0]["shares"], 6)

    def test_legacy_cycle_and_trade_order_parity(self):
        rows = [
            {"id": "sell", "code": "LEG", "account": "A", "date": "2024-01-01",
             "shares": 10, "total": 1200, "tradeOrder": 2},
            {"id": "buy", "code": "LEG", "account": "A", "date": "2024-01-01",
             "shares": -10, "total": -1000, "tradeOrder": None},
        ]
        ordered = stock_realization.sort_trades(rows)
        self.assertEqual([row["id"] for row in ordered], ["buy", "sell"])
        realized = stock_realization.realized_rows(rows)
        self.assertEqual(len(realized), 1)
        self.assertEqual(realized[0]["kind"], "legacy")
        self.assertEqual(realized[0]["pnl"], 200)
        self.assertEqual(annual_summary.compute_stats(2024, {"stock": rows})["stock"]["pnl"], 200)

    def test_kid_detection_uses_whole_history(self):
        data = {"weight": {"records": [
            {"person": "Cloud", "date": "2021-01-01", "height": 88, "weight": 12},
            {"person": "Cloud", "date": "2024-01-01", "height": 100, "weight": 15},
            {"person": "Cloud", "date": "2024-12-31", "height": 106, "weight": 17},
            {"person": "Adult", "date": "2024-01-01", "height": 170, "weight": 60},
        ]}}
        health = annual_summary.compute_stats(2024, data)["health"]
        self.assertEqual(health["kids"], ["Cloud"])
        self.assertEqual(health["kid_growth"]["Cloud"]["height"]["growth"], 6)
        self.assertEqual(health["kid_growth"]["Cloud"]["weight"]["growth"], 2)

    def test_expense_l1_l2_and_generated_income(self):
        data = {
            "spending": {"records": [
                {"id": "1", "date": "2024-01-02", "i_cat": "生活", "ii_cat": "吃饭", "amount": 10},
                {"id": "2", "date": "2024-02-02", "i_cat": "生活", "ii_cat": "交通", "amount": 20},
            ]},
            "income": {"records": [
                {"id": "salary", "date": "2024-01-01", "title": "工资", "payee": "A", "netAmount": 100},
                {"id": "generated:stock-realized:x", "date": "2024-01-02", "title": "股票投资收入", "payee": "投资账户", "netAmount": 30},
            ]},
        }
        stats = annual_summary.compute_stats(2024, data)
        self.assertEqual(stats["expense"]["l1"]["生活"], 30)
        self.assertEqual(stats["expense"]["l2"]["生活 / 吃饭"], 10)
        self.assertEqual(stats["income"]["total"], 130)
        self.assertEqual(stats["income"]["gross"], 130)
        self.assertEqual(stats["income"]["by_title"]["股票投资收入"], 30)
        self.assertNotIn("generated_stock", stats["income"])

    def test_comparison_and_markdown_folds(self):
        self.assertEqual(annual_summary.comparison(5, 0)["change"], "新增")
        self.assertEqual(annual_summary.comparison(0, 0)["change"], "持平")
        self.assertEqual(annual_summary.comparison(120, 100)["change"], "+20.0%")
        self.assertEqual(annual_summary.comparison(120, 100)["delta"], 20)
        data = annual_summary.compute_stats(2024, {})
        previous = annual_summary.compute_stats(2023, {})
        prose = annual_summary._fallback_prose(2024, data, previous)
        markdown = annual_summary.render_markdown(2024, data, previous, prose, {})
        self.assertEqual(markdown.count(":::fold "), 6)
        positions = [markdown.index(":::fold " + title) for title in annual_summary.FOLDS]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("| 指标 | 本年 | 上年 | 变化 | 变化率 |", markdown)
        self.assertNotIn("| 双周总结 |", markdown)

    def test_summary_filename_date_and_rich_metrics(self):
        text = "summary-2024-12-28.md"
        self.assertEqual(annual_summary.re.search(r"(\d{4}-\d{2}-\d{2})", text).group(1), "2024-12-28")
        data = {
            "income": {"records": [{
                "id": "income", "date": "2024-02-01", "grossTotal": 120,
                "netAmount": 90, "socialSecurity": 10, "housingFund": 10,
                "incomeTax": 10, "title": "工资", "payee": "A",
            }]},
            "weight": {"records": [
                {"person": "Child", "date": "2020-01-01", "height": 80, "weight": 10},
                {"person": "Child", "date": "2024-01-01", "height": 100, "weight": 15},
                {"person": "Child", "date": "2024-12-31", "height": 106, "weight": 17},
            ]},
            "bp": {"records": [
                {"person": "Adult", "date": "2024-01-01", "systolic": 120, "diastolic": 80},
                {"person": "Adult", "date": "2024-02-01", "systolic": 130, "diastolic": 90},
            ]},
        }
        stats = annual_summary.compute_stats(2024, data)
        self.assertEqual(stats["income"]["gross"], 120)
        self.assertEqual(stats["income"]["deductions"], 30)
        self.assertEqual(stats["health"]["weight_change"]["Child"], 2)
        self.assertEqual(stats["health"]["bp_systolic"]["Adult"], 125)

    def test_income_gross_falls_back_to_net_plus_deductions(self):
        data = {"income": {"records": [{
            "id": "income", "date": "2024-01-01", "netAmount": 80,
            "socialSecurity": 5, "housingFund": 10, "incomeTax": 5,
            "title": "工资", "payee": "A",
        }]}}
        income = annual_summary.compute_stats(2024, data)["income"]
        self.assertEqual(income["total"], 80)
        self.assertEqual(income["gross"], 100)

    def test_beijing_podcast_boundary_and_travel_people(self):
        data = {
            "podcast": {"records": [{
                "id": "p", "completedAt": "2024-12-31T16:30:00Z",
                "durationSeconds": 3600, "showTitle": "Show",
            }]},
            "travel": {"records": [{
                "id": "t", "date": "2025-01-01", "title": "Place",
                "people": ["Nathan Zhu CN", "Nathan Zhu"],
            }]},
        }
        stats_2024 = annual_summary.compute_stats(2024, data)
        stats_2025 = annual_summary.compute_stats(2025, data)
        self.assertEqual(stats_2024["podcast"]["count"], 0)
        self.assertEqual(stats_2025["podcast"]["count"], 1)
        self.assertEqual(stats_2025["travel"]["by_person"], {"Nathan Zhu": 2.0})

    def test_podcast_word_frequencies_use_episode_text_not_show(self):
        data = {"podcast": {"records": [{
            "completedAt": "2024-05-01T10:00:00Z", "showTitle": "不应统计",
            "title": "AI AI 与家庭", "description": "家庭 分享 2024 https://x.test",
            "review": "Practical practical 内容",
        }]}}
        freq = annual_summary.compute_stats(2024, data)["podcast"]["word_freq"]
        self.assertEqual(freq["ai"], 2)
        self.assertEqual(freq["practical"], 2)
        self.assertNotIn("分享", freq)
        self.assertNotIn("不应统计", freq)
        self.assertEqual(list(freq.items()), sorted(freq.items(), key=lambda item: (-item[1], item[0])))

    def test_life_generation_uses_quarters_then_target_only_editor(self):
        current = annual_summary.compute_stats(2024, {
            "summaries": [{"date": "2024-02-01", "text": "2月1日全家去了公园。"}],
            "travel": [{"date": "2024-03-01", "title": "苏州"}],
        })
        previous = annual_summary.compute_stats(2023, {
            "summaries": [{"date": "2023-02-01", "text": "PREVIOUS_SECRET"}],
        })
        calls = []
        def fake_deepseek(key, model, system, user, max_tokens=None):
            calls.append((system, user))
            if "最终编辑" in system:
                return "\n\n".join(heading + "\n事实。" for heading in annual_summary.LIFE_HEADINGS)
            return "草稿"
        with mock.patch.object(annual_summary, "_deepseek", side_effect=fake_deepseek):
            prose = annual_summary.generate_prose(2024, current, previous, "key", "model")
        self.assertIn("### 年度开篇", prose["生活记录（双周总结 + 旅行）"])
        life_system, life_user = next(call for call in calls if "最终编辑" in call[0])
        self.assertIn("最终编辑", life_system)
        self.assertIn("第一季度", life_user)
        self.assertIn("苏州", life_user)
        self.assertIn("2024-03-01", life_user)
        self.assertNotIn("PREVIOUS_SECRET", life_user)
        self.assertIn("日期、人物、地点", calls[0][0])

    def test_life_generation_does_not_drop_late_evidence(self):
        late_marker = "年末不可遗漏标记"
        large_text = "春季记录。\n\n" + ("中段事实。" * 5000) + "\n\n" + late_marker
        current = annual_summary.compute_stats(2024, {
            "summaries": [{"date": "2024-03-01", "text": large_text}],
        })
        previous = annual_summary.compute_stats(2023, {})
        calls = []
        def fake_deepseek(key, model, system, user, max_tokens=None):
            calls.append(user)
            if "最终编辑" in system:
                return "\n\n".join(heading + "\n" + ("事实记录。" * 180)
                                     for heading in annual_summary.LIFE_HEADINGS)
            return "含事实的章节草稿"
        with mock.patch.object(annual_summary, "_deepseek", side_effect=fake_deepseek):
            annual_summary.generate_prose(2024, current, previous, "key", "model")
        self.assertTrue(any(late_marker in user for user in calls))

    def test_stock_events_table_and_chunked_chart(self):
        rows = [
            {"id": "buy", "code": "AAA", "account": "A", "date": "2023-01-01", "shares": -10, "total": -1000},
            {"id": "sell", "code": "AAA", "account": "A", "date": "2024-02-01", "shares": 10, "total": 1200},
        ]
        current = annual_summary.compute_stats(2024, {"stock": rows})
        previous = annual_summary.compute_stats(2023, {"stock": rows})
        self.assertEqual(current["stock"]["events"][0]["kind"], "legacy")
        markdown = annual_summary.render_markdown(
            2024, current, previous, annual_summary._fallback_prose(2024, current, previous), {})
        self.assertIn("| 2024-02-01 | AAA | A | 旧版清仓 | 200 | 1,000 | 1,200 | 0 |", markdown)
        chart_data = annual_summary.generate_charts(2024, current, previous)
        image = chart_data[annual_summary.FOLDS[1]][0][1]
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))

    def test_legacy_dividend_is_a_separate_event_without_double_counting(self):
        rows = [
            {"id": "buy", "code": "AAA", "account": "A", "date": "2024-01-01",
             "shares": -10, "total": -1000},
            {"id": "dividend", "code": "AAA", "account": "A", "date": "2024-06-01",
             "shares": 0, "total": 50},
            {"id": "sell", "code": "AAA", "account": "A", "date": "2024-12-01",
             "shares": 10, "total": 1200},
        ]
        stock = annual_summary.compute_stats(2024, {"stock": rows})["stock"]
        self.assertEqual([(row["kind"], row["pnl"]) for row in stock["events"]],
                         [("dividend", 50), ("legacy", 200)])
        self.assertEqual(stock["pnl"], 250)
        self.assertEqual(stock["dividends"], 50)

    def test_podcast_top_words_only_uses_current_year_keys(self):
        rows = annual_summary._word_yoy_rows(
            {"本年词": 2}, {"上年词": 9, "本年词": 1})
        self.assertEqual(rows, [("本年词", 2, 1, "次")])

    def test_deepseek_rejects_truncated_completion(self):
        response = mock.Mock()
        response.raise_for_status.return_value = None
        response.json.return_value = {"choices": [{
            "finish_reason": "length", "message": {"content": "partial"},
        }]}
        with mock.patch.object(annual_summary.requests, "post", return_value=response):
            with self.assertRaisesRegex(RuntimeError, "truncated"):
                annual_summary._deepseek("key", "model", "system", "user", max_tokens=10)

    def test_chart_is_png(self):
        image = charts.simple_monthly([1] + [0] * 11, [0] * 12, "Test", "Count")
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))

    def test_word_cloud_is_png_when_dependency_available(self):
        image = charts.word_cloud({"家庭": 3, "成长": 2})
        if image is None:
            self.skipTest("wordcloud dependency or font unavailable")
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
