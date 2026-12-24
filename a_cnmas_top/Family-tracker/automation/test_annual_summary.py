#!/usr/bin/env python3
"""Network-free tests for annual_summary.py."""

import unittest
import io
import inspect
import logging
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
        self.assertEqual(stats["expense"]["l2_by_l1"]["生活"], {"交通": 20.0, "吃饭": 10.0})
        self.assertEqual(stats["income"]["total"], 130)
        self.assertEqual(stats["income"]["gross"], 130)
        self.assertEqual(stats["income"]["by_title"]["股票投资收入"], 30)
        self.assertNotIn("generated_stock", stats["income"])

    def test_money_format_uses_wan_and_exact_amount(self):
        # Exact amounts group digits by 4 (万分位).
        self.assertEqual(annual_summary._fmt_money(486200), "48.6万（48,6200元）")
        self.assertEqual(annual_summary._fmt_money(42360.5), "4.2万（4,2360.50元）")
        self.assertEqual(annual_summary._fmt_money(8650), "8650元")
        self.assertEqual(annual_summary._fmt_money(-12345.67), "-1.2万（-1,2345.67元）")
        self.assertEqual(annual_summary._fmt_money(12000, signed=True), "+1.2万（+1,2000元）")
        self.assertEqual(annual_summary._fmt(1234567), "123,4567")
        self.assertEqual(annual_summary._fmt(1234), "1234")

    def test_income_category_uses_net_amount(self):
        stats = annual_summary.compute_stats(2024, {"income": {"records": [
            {"date": "2024-01-01", "title": "工资", "grossTotal": 15000, "netAmount": 12000},
            {"date": "2024-02-01", "title": "股票投资收入", "grossTotal": -2000, "netAmount": -2000},
        ]}})
        self.assertEqual(stats["income"]["by_title"], {"工资": 12000.0, "股票投资收入": -2000.0})

    def test_ai_evidence_keeps_only_top_four_nested_expense_groups(self):
        stats = annual_summary.compute_stats(2024, {"spending": {"records": [
            {"date": "2024-01-01", "i_cat": "分类%d" % index,
             "ii_cat": "明细", "amount": amount}
            for index, amount in enumerate((50, 40, 30, 20, 10), 1)
        ]}})
        evidence = annual_summary._annual_ai_evidence(stats)
        self.assertNotIn("l2_by_l1", evidence["expense"])
        self.assertEqual(list(evidence["expense"]["top4_l2"]),
                         ["分类1", "分类2", "分类3", "分类4"])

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
        self.assertIn("| 账户 | 已实现盈亏 | 分红 | 交易笔数 |", markdown)
        self.assertIn("| 地点 | 本年次数 |", markdown)
        self.assertEqual(len(annual_summary.re.findall(r"^\| ---", markdown, flags=annual_summary.re.M)), 3)
        self.assertNotIn("| 双周总结 |", markdown)
        for removed in ("### 二级支出分类", "### 税后收入类型", "### 收款人",
                        "### 股票代码", "### 年末持仓成本", "### 理财产品本金",
                        "### 理财产品收益", "### 本年逐笔已实现事件", "### 同行人",
                        "### 节目", "### 高频词 Top 20", "### 就诊人", "### 就诊事项"):
            self.assertNotIn(removed, markdown)

    def test_pie_charts_and_markdown_placement(self):
        spending = []
        for index, amount in enumerate((50000, 40000, 30000, 20000, 10000), 1):
            spending.extend([
                {"date": "2024-01-01", "i_cat": "一级%d" % index,
                 "ii_cat": "二级A", "amount": amount * 0.6},
                {"date": "2024-02-01", "i_cat": "一级%d" % index,
                 "ii_cat": "二级B", "amount": amount * 0.4},
            ])
        spending.append({"date": "2024-03-01", "i_cat": "退款", "ii_cat": "退款", "amount": -1000})
        incomes = [
            {"date": "2024-01-01", "title": "工资", "netAmount": 120000},
            {"date": "2024-02-01", "title": "年终奖", "netAmount": 30000},
            {"date": "2024-03-01", "title": "股票投资收入", "netAmount": -2000},
        ]
        current = annual_summary.compute_stats(2024, {"spending": spending, "income": incomes})
        previous = annual_summary.compute_stats(2023, {})
        chart_data = annual_summary.generate_charts(2024, current, previous)
        names = [name for name, image in chart_data[annual_summary.FOLDS[0]]
                 if image.startswith(b"\x89PNG\r\n\x1a\n")]
        self.assertIn("annual-2024-expense-l1-pie.png", names)
        self.assertEqual(len([name for name in names if "expense-l2-rank-" in name]), 4)
        self.assertIn("annual-2024-income-category-pie.png", names)
        self.assertNotIn("annual-2024-expense-l2-rank-05.png", names)
        chart_names = {annual_summary.FOLDS[0]: names}
        markdown = annual_summary.render_markdown(
            2024, current, previous,
            annual_summary._fallback_prose(2024, current, previous), chart_names)
        self.assertIn("annual-2024-expense-l1-pie.png", markdown)
        self.assertIn("annual-2024-income-category-pie.png", markdown)
        self.assertEqual(markdown.count("annual-2024-expense-l1-pie.png"), 1)
        self.assertGreaterEqual(markdown.count("**图表说明**"), len(names))
        self.assertIn("12.0万（12,0000元）", markdown)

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

    def test_annual_post_has_machine_readable_kind(self):
        source = inspect.getsource(annual_summary.publish)
        self.assertIn('"kind": "annual-summary"', source)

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

    def test_stock_account_table_and_chunked_chart_without_event_table(self):
        rows = [
            {"id": "buy", "code": "AAA", "account": "A", "date": "2023-01-01", "shares": -10, "total": -1000},
            {"id": "sell", "code": "AAA", "account": "A", "date": "2024-02-01", "shares": 10, "total": 1200},
        ]
        current = annual_summary.compute_stats(2024, {"stock": rows})
        previous = annual_summary.compute_stats(2023, {"stock": rows})
        self.assertEqual(current["stock"]["events"][0]["kind"], "legacy")
        markdown = annual_summary.render_markdown(
            2024, current, previous, annual_summary._fallback_prose(2024, current, previous), {})
        self.assertIn("| A | 200元 | 0元 | 1 | 0 | 1 | 1 | 0 |", markdown)
        self.assertNotIn("| 日期 | 代码 | 账户 | 类型 | 盈亏 |", markdown)
        self.assertNotIn("买入金额", markdown)
        self.assertNotIn("卖出金额", markdown)
        self.assertNotIn("理财本金", markdown)
        chart_data = annual_summary.generate_charts(2024, current, previous)
        image = chart_data[annual_summary.FOLDS[1]][0][1]
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))

    def test_stock_account_aggregation(self):
        rows = [
            {"id": "a-buy", "code": "AAA", "account": "账户A", "date": "2023-01-01", "shares": -10, "total": -1000},
            {"id": "a-sell", "code": "AAA", "account": "账户A", "date": "2024-02-01", "shares": 10, "total": 1200},
            {"id": "b-div", "code": "BBB", "account": "账户B", "date": "2024-03-01", "shares": 0, "total": 50, "realizationVersion": 2},
        ]
        accounts = annual_summary.compute_stats(2024, {"stock": rows})["stock"]["by_account"]
        self.assertEqual(accounts["账户A"]["pnl"], 200)
        self.assertEqual(accounts["账户A"]["sell_count"], 1)
        self.assertEqual(accounts["账户A"]["event_count"], 1)
        self.assertEqual(accounts["账户B"]["dividends"], 50)

    def test_current_year_places_only(self):
        current = annual_summary.compute_stats(2024, {"travel": [
            {"date": "2024-01-01", "title": "苏州"},
            {"date": "2024-02-01", "title": "苏州"},
        ]})
        previous = annual_summary.compute_stats(2023, {"travel": [
            {"date": "2023-01-01", "title": "南京"},
        ]})
        markdown = annual_summary.render_markdown(
            2024, current, previous, annual_summary._fallback_prose(2024, current, previous), {})
        places = markdown[markdown.index("### 今年地点"):markdown.index(":::", markdown.index("### 今年地点"))]
        self.assertIn("| 苏州 | 2 |", places)
        self.assertNotIn("南京", places)
        self.assertNotIn("上年", places)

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

    def test_category_pie_handles_negative_adjustment(self):
        log = io.StringIO()
        handler = logging.StreamHandler(log)
        font_logger = logging.getLogger("matplotlib.font_manager")
        font_logger.addHandler(handler)
        try:
            image = charts.category_pie({"工资": 120000, "年终奖": 30000, "股票亏损": -2000}, "收入")
        finally:
            font_logger.removeHandler(handler)
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertNotIn("Failed to find font weight bold", log.getvalue())
        self.assertIsNone(charts.category_pie({"退款": -1000, "零": 0}, "支出"))

    def test_income_group_totals_pie_and_markdown(self):
        grouped = charts.group_income_totals({
            "工资收入": 1000, "年终奖(含13薪)": 500, "出差补贴": 20,
            "股票投资收入": -200, "理财收益": 320,
            "看病报销": -30, "闲鱼卖出": 5, "育儿补贴": 7, "自定义X": 1.5,
        })
        self.assertEqual([g[0] for g in grouped], ["工作收入", "投资理财", "育儿补贴", "自定义X", "其他"])
        by_name = {g[0]: (g[1], g[2]) for g in grouped}
        self.assertEqual(by_name["工作收入"][0], 1520)
        self.assertEqual([s[0] for s in by_name["工作收入"][1]], ["工资收入", "年终奖(含13薪)", "出差补贴"])
        self.assertEqual(by_name["投资理财"][0], 120)
        self.assertEqual(by_name["其他"][0], -25)
        self.assertEqual(by_name["育儿补贴"][0], 7)
        image = charts.income_group_pie({"工资收入": 1000, "股票投资收入": -200, "育儿补贴": 7},
                                        "收入大类")
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))
        self.assertIsNone(charts.income_group_pie({"看病报销": -30}, "收入大类"))

        incomes = [
            {"date": "2024-01-01", "title": "工资收入", "netAmount": 1000},
            {"date": "2024-02-01", "title": "出差补贴", "netAmount": 20},
            {"date": "2024-03-01", "title": "股票投资收入", "netAmount": 30},
            {"date": "2024-04-01", "title": "闲鱼卖出", "netAmount": -5},
            {"date": "2024-05-01", "title": "自定义X", "netAmount": 1.5},
        ]
        current = annual_summary.compute_stats(2024, {"income": incomes})
        self.assertEqual([(g["name"], g["val"]) for g in current["income"]["groups"]],
                         [("工作收入", 1020), ("投资理财", 30), ("自定义X", 1.5), ("其他", -5)])
        chart_data = annual_summary.generate_charts(2024, current, annual_summary.compute_stats(2023, {}))
        names = [name for name, _image in chart_data[annual_summary.FOLDS[0]]]
        self.assertIn("annual-2024-income-group-pie.png", names)
        markdown = annual_summary.render_markdown(
            2024, current, annual_summary.compute_stats(2023, {}),
            annual_summary._fallback_prose(2024, current, annual_summary.compute_stats(2023, {})),
            {annual_summary.FOLDS[0]: names})
        self.assertIn("annual-2024-income-group-pie.png", markdown)
        self.assertIn("工作收入 1020元（97.0%）", markdown)
        self.assertIn("工资收入 1000元、出差补贴 20元", markdown)
        self.assertIn("其他 -5元；负值不参与饼图占比。", markdown)

    def test_daily_living_expense_excludes_expat_and_parenting(self):
        spending = [
            {"date": "2024-03-01", "i_cat": "日常生活", "ii_cat": "餐饮", "amount": 1000},
            {"date": "2024-04-01", "i_cat": "南昌外派", "ii_cat": "外派租房", "amount": 300},
            {"date": "2024-05-01", "i_cat": "育儿专项", "ii_cat": "育儿书籍", "amount": 200},
        ]
        current = annual_summary.compute_stats(2024, {"spending": spending})["expense"]
        self.assertEqual(current["total"], 1500)
        self.assertEqual(current["expat"], 300)
        self.assertEqual(current["parenting"], 200)
        self.assertEqual(current["daily_total"], 1000)
        previous = annual_summary.compute_stats(2023, {"spending": [
            {"date": "2023-03-01", "i_cat": "日常生活", "ii_cat": "餐饮", "amount": 900},
            {"date": "2023-04-01", "i_cat": "南昌外派", "ii_cat": "外派租房", "amount": 50},
            {"date": "2023-05-01", "i_cat": "育儿专项", "ii_cat": "育儿书籍", "amount": 100},
        ]})["expense"]
        # 南昌外派 outside 2026-05 ~ 2029-04 is still deducted: records decide.
        self.assertEqual(previous["expat"], 50)
        self.assertEqual(previous["daily_total"], 900)
        markdown = annual_summary.render_markdown(
            2024, annual_summary.compute_stats(2024, {"spending": spending}),
            annual_summary.compute_stats(2023, {"spending": [
                {"date": "2023-03-01", "i_cat": "日常生活", "ii_cat": "餐饮", "amount": 900},
                {"date": "2023-04-01", "i_cat": "南昌外派", "ii_cat": "外派租房", "amount": 50},
                {"date": "2023-05-01", "i_cat": "育儿专项", "ii_cat": "育儿书籍", "amount": 100},
            ]}),
            annual_summary._fallback_prose(2024, annual_summary.compute_stats(2024, {"spending": spending}),
                                           annual_summary.compute_stats(2023, {})), {})
        self.assertIn("日常生活支出（剔除南昌外派与育儿专项） | 1000元 | 900元 | +100元 | +11.1%", markdown)
        self.assertIn("育儿专项支出 | 200元 | 100元 | +100元 | +100.0%", markdown)
        self.assertIn("南昌外派支出 | 300元 | 50元 | +250元 | +500.0%", markdown)
        self.assertIn("**日常生活支出（剔除南昌外派与育儿专项）：** 1000元（上年 900元，+11.1%）", markdown)
        self.assertIn("**育儿专项支出：** 200元（上年 100元，+100.0%）", markdown)
        self.assertIn("**南昌外派支出：** 300元（上年 50元）", markdown)

    def test_word_cloud_is_png_when_dependency_available(self):
        image = charts.word_cloud({"家庭": 3, "成长": 2})
        if image is None:
            self.skipTest("wordcloud dependency or font unavailable")
        self.assertTrue(image.startswith(b"\x89PNG\r\n\x1a\n"))


class AnnualIncomeStockTaxTests(unittest.TestCase):
    """Salary tax/social/housing vs stock buy fees/tax annual statistics."""

    def test_salary_three_and_rates(self):
        data = {"income": {"records": [
            {"date": "2024-01-01", "title": "工资收入", "grossTotal": 100000, "netAmount": 70000,
             "incomeTax": 10000, "socialSecurity": 10000, "housingFund": 10000},
            {"date": "2024-02-01", "title": "年终奖(含13薪)", "grossTotal": 20000, "netAmount": 18000,
             "incomeTax": 2000},
            {"date": "2024-03-01", "title": "股票投资收入", "id": "generated:stock-realized:v2:x",
             "grossTotal": 5000, "netAmount": 5000},
            {"date": "2024-04-01", "title": "理财收益", "grossTotal": 2000, "netAmount": 2000},
            {"date": "2024-05-01", "title": "南京人才安居", "grossTotal": 3000, "netAmount": 3000},
        ]}}
        income = annual_summary.compute_stats(2024, data)["income"]
        self.assertEqual(income["salary_gross"], 120000.0)
        self.assertEqual(income["income_tax"], 12000.0)
        self.assertEqual(income["social_security"], 10000.0)
        self.assertEqual(income["housing_fund"], 10000.0)
        self.assertEqual(income["salary_three_total"], 32000.0)
        self.assertAlmostEqual(income["salary_three_rate"], 32000 / 120000)
        self.assertAlmostEqual(income["income_tax_rate"], 12000 / 120000)
        self.assertAlmostEqual(income["social_security_rate"], 10000 / 120000)
        self.assertAlmostEqual(income["housing_fund_rate"], 10000 / 120000)
        # total gross still includes every income record
        self.assertEqual(income["gross"], 130000.0)

    def test_zero_salary_has_no_rate(self):
        income = annual_summary.compute_stats(2024, {"income": {"records": [
            {"date": "2024-01-01", "title": "理财收益", "grossTotal": 2000, "netAmount": 2000},
        ]}})["income"]
        self.assertEqual(income["salary_gross"], 0.0)
        self.assertIsNone(income["salary_three_rate"])
        self.assertEqual(annual_summary._fmt_pct(income["salary_three_rate"]), "—")

    def test_stock_buy_total_fees_tax_and_rates(self):
        data = {"stock": {"records": [
            {"date": "2024-01-02", "shares": -100, "total": -1005, "commission": -5,
             "transferFee": 0, "stampTax": 0},
            {"date": "2024-02-02", "shares": -200, "total": -2020, "commission": -12,
             "transferFee": -0.2, "stampTax": -7.8},
            {"date": "2024-03-02", "shares": 50, "total": 600, "commission": -1,
             "stampTax": -0.6, "transferFee": 0},
            {"date": "2023-12-31", "shares": -10, "total": -100, "commission": -1,
             "transferFee": 0, "stampTax": 0},
        ]}}
        stock = annual_summary.compute_stats(2024, data)["stock"]
        self.assertEqual(stock["invest_total"], 3025.0)
        self.assertEqual(stock["fee_total"], 17.2)
        self.assertEqual(stock["tax_total"], 7.8)
        self.assertEqual(stock["fee_tax_total"], 25.0)
        self.assertAlmostEqual(stock["fee_rate"], 17.2 / 3025)
        self.assertAlmostEqual(stock["tax_rate"], 7.8 / 3025)
        self.assertAlmostEqual(stock["fee_tax_rate"], 25.0 / 3025)

    def test_comparison_text_and_markdown(self):
        data = {
            "income": {"records": [
                {"date": "2024-01-01", "title": "工资收入", "grossTotal": 100000,
                 "netAmount": 70000, "incomeTax": 10000, "socialSecurity": 10000,
                 "housingFund": 10000},
            ]},
            "stock": {"records": [
                {"date": "2024-01-02", "shares": -100, "total": -1005, "commission": -5,
                 "transferFee": 0, "stampTax": 0},
                {"date": "2024-02-02", "shares": -200, "total": -2010, "commission": -10,
                 "transferFee": 0, "stampTax": 0},
            ]},
        }
        current = annual_summary.compute_stats(2024, data)
        previous = annual_summary.compute_stats(2023, {})
        text = annual_summary.stock_vs_salary_comparison(current, previous)
        self.assertIn("0.5%", text)
        self.assertIn("30.0%", text)
        self.assertIn("低 29.5 个百分点", text)
        markdown = annual_summary.render_markdown(
            2024, current, previous,
            annual_summary._fallback_prose(2024, current, previous), {})
        for needle in ("工资税前总收入（工作收入分类）",
                       "纳税总额", "社保总额", "公积金总额",
                       "纳税 + 社保 + 公积金 三者之和",
                       "股票投资总金额（当年买入总金额，含费用和税）",
                       "费用总额（佣金 + 过户费）",
                       "税总额（印花税）",
                       "费用 + 税 合计", "成本占比对比"):
            self.assertIn(needle, markdown)
        self.assertIn("三者之和占工资税前总收入", markdown)
        # AI evidence carries the new numbers and comparison text
        evidence = annual_summary._annual_ai_evidence(current)
        self.assertEqual(evidence["income"]["salary_gross"], 100000.0)
        self.assertEqual(evidence["stock"]["invest_total"], 3015.0)
        self.assertIn("百分点", evidence["income"]["stock_vs_salary"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
