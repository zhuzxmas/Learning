#!/usr/bin/env python3
"""Network-free tests for annual_summary.py."""

import unittest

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
                {"id": "generated:stock-realized:x", "date": "2024-01-02", "title": "股票投资收入", "netAmount": 30},
            ]},
        }
        stats = annual_summary.compute_stats(2024, data)
        self.assertEqual(stats["expense"]["l1"]["生活"], 30)
        self.assertEqual(stats["expense"]["l2"]["生活 / 吃饭"], 10)
        self.assertEqual(stats["income"]["total"], 100)
        self.assertEqual(stats["income"]["generated_stock"], 30)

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

    def test_chart_is_png(self):
        image = charts.simple_monthly([1] + [0] * 11, [0] * 12, "Test", "Count")
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
