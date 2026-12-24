#!/usr/bin/env python3
"""Build and publish the previous calendar year's Family Tracker summary."""

import argparse
import datetime as dt
import json
import os
import re
import sys
import time
from collections import Counter, defaultdict

import requests
from cryptography.fernet import Fernet

import charts
import stock_realization
import summarize


SPENDING_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgCGdH0TNLOIQInfHmoTAnSYAanpUnbuXtyJrp43lNZa8Dw"
INCOME_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgDkv42DfbuDTJfM1C3hWX1FAXlv1jCiXLSpnrL-BqpZhQU"
MEDICAL_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgBiVoPS0SYBSbfbXr-vtMdnAUqsXIOMJFgfPigTUBFY4Ok"
EXTRA_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgCbS1q24rUkSajMLkNxkDtLAcWbFicegxxe-3yOfzGATqc"
PODCAST_FOLDER_SHARE_URL = os.environ.get("PODCAST_FOLDER_SHARE_URL", "").strip() or "https://1drv.ms/f/c/7f804b34b24d36bb/IgAJ-dsthXBsT5hnIGnbNL-CAcBnA74C_DXvRDqm14gQ7wI?e=YMq36B"
BLOG_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgD_C9X6ML7pSIzB8ZAu2f_4ARA-fo_-qD1BfUXva3Tcegg"

FOLDS = ["支出与收入", "投资（股票 / 理财）", "Celine 存钱罐", "生活记录（双周总结 + 旅行）", "播客", "看病与健康（含孩子成长）"]
PODCAST_STOPWORDS = {
    "播客", "节目", "本期", "一个", "我们", "就是", "可以", "这个", "那个",
    "以及", "进行", "内容", "分享", "自己", "没有", "什么", "非常", "因为",
    "所以", "但是", "然后", "如果", "已经", "他们", "你们", "关于", "通过",
    "对于", "其中", "可能", "更多", "一些",
}


def _num(value):
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def _records(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        for key in ("records", "items", "posts"):
            if isinstance(value.get(key), list):
                return value[key]
    return []


# Income titles that count as salary/work income (same grouping as
# charts.INCOME_GROUPS / INC_GROUP_MAP in public/app.js).
WORK_INCOME_TITLES = ("工资收入", "年终奖(含13薪)", "南昌外派补贴",
                      "Ford储蓄计划", "项目奖金收入", "出差补贴")
_STOCK_INCOME_TITLE = "股票投资收入"


def _income_gross(row):
    """Gross amount of one income record, with the same fallback as before."""
    gross = _num(row.get("grossTotal"))
    if not gross:
        gross = sum(_num(row.get(key)) for key in
                    ("baseSalary", "overtime", "bonus", "otherIncome"))
    return gross


def _pct(part, whole):
    """Part / whole as a fraction (0..1), or None when whole is 0."""
    whole = _num(whole)
    return (_num(part) / whole) if whole else None


def _fmt_pct(value):
    """Format a 0..1 fraction as a one-decimal percentage."""
    return "—" if value is None else "%.1f%%" % (value * 100.0)


def _date(record, *keys):
    for key in keys or ("date",):
        value = str((record or {}).get(key) or "")
        match = re.match(r"(\d{4})-(\d{2})-(\d{2})", value)
        if match:
            return value[:10]
    return ""


def _in_year(record, year, *keys):
    return _date(record, *(keys or ("date",))).startswith(str(year) + "-")


def _month(record, *keys):
    value = _date(record, *(keys or ("date",)))
    try:
        return int(value[5:7])
    except (TypeError, ValueError):
        return 0


def _beijing_date(value):
    raw = str(value or "").strip()
    if not raw:
        return ""
    try:
        parsed = dt.datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.astimezone(summarize.BEIJING).date().isoformat()
    except ValueError:
        return raw[:10] if re.match(r"\d{4}-\d{2}-\d{2}", raw) else ""


def _travel_name(value):
    return re.sub(r"\s+[A-Za-z]{2}$", "", str(value or "").strip())


def _add(group, key, value=1):
    key = str(key or "未分类").strip() or "未分类"
    group[key] += value


def _plain(group):
    return dict(sorted(group.items(), key=lambda item: (-item[1], item[0])))


def _podcast_word_freq(text):
    clean = re.sub(r"https?://\S+|www\.\S+", " ", str(text or ""), flags=re.I)
    clean = re.sub(r"<[^>]+>|!?\[[^]]*\]\([^)]*\)|[`#>*_~]", " ", clean)
    clean = re.sub(r"\d+(?:[.,:]\d+)*", " ", clean)
    clean = re.sub(r"[^A-Za-z\u4e00-\u9fff]+", " ", clean)
    try:
        import jieba
        raw_tokens = jieba.cut(clean, cut_all=False)
    except ImportError:
        raw_tokens = re.findall(r"[A-Za-z]+|[\u4e00-\u9fff]{2,}", clean)
    words = []
    for token in raw_tokens:
        token = str(token).strip()
        if re.fullmatch(r"[A-Za-z]+", token):
            token = token.lower()
        if (len(token) < 2 or token in PODCAST_STOPWORDS or
                not re.fullmatch(r"[A-Za-z]+|[\u4e00-\u9fff]+", token)):
            continue
        words.append(token)
    counts = Counter(words)
    return dict(sorted(counts.items(), key=lambda item: (-item[1], item[0])))


def _expanded_stock_events(records):
    """Split legacy dividends into rows while preserving SPA total P&L."""
    by_id = {str(row.get("id") or ""): row for row in records if row.get("id")}
    output = []
    for event in stock_realization.realized_rows(records):
        if event.get("kind") != "legacy":
            output.append(event)
            continue
        dividends = []
        for transaction_id in event.get("transactionIds") or []:
            row = by_id.get(str(transaction_id or ""))
            if (row and _num(row.get("shares")) == 0 and
                    _num(row.get("realizationVersion")) < 2):
                dividends.append(row)
        dividend_total = sum(stock_realization.cash_event_total(row) for row in dividends)
        close_event = dict(event)
        close_event["pnl"] = stock_realization.round2(_num(event.get("pnl")) - dividend_total)
        output.append(close_event)
        for row in dividends:
            amount = stock_realization.cash_event_total(row)
            output.append({
                "kind": "dividend", "legacyDividend": True,
                "transactionId": row.get("id"), "code": event.get("code"),
                "account": event.get("account"), "date": _date(row, "date"),
                "realizationOrder": _num(row.get("tradeOrder")),
                "pnl": amount, "costBasis": 0, "proceeds": amount,
                "remainingShares": None,
            })
    output.sort(key=lambda event: (
        str(event.get("date") or ""), _num(event.get("realizationOrder")),
        str(event.get("transactionId") or event.get("closingTransactionId") or "")))
    return output


def _first_last(rows, field):
    points = []
    for row in rows:
        value = row.get(field)
        if value not in (None, "") and _num(value) > 0:
            points.append((_date(row, "date"), _num(value)))
    points.sort()
    if not points:
        return None
    return {"first": points[0][1], "last": points[-1][1],
            "growth": round(points[-1][1] - points[0][1], 2), "points": points}


def compute_stats(year, data):
    """Return one annual snapshot using full history supplied in ``data``."""
    year = int(year)
    spending = _records(data.get("spending"))
    incomes = _records(data.get("income"))
    stocks = _records(data.get("stock"))
    invests = _records(data.get("invest"))
    celine = _records(data.get("celine"))
    medical = _records(data.get("medical"))
    weights = _records(data.get("weight"))
    bp_rows = _records(data.get("bp"))
    travel = _records(data.get("travel"))
    podcasts = _records(data.get("podcast"))

    expense = {"total": 0.0, "count": 0, "monthly": [0.0] * 12,
               "expat": 0.0, "parenting": 0.0}
    l1, l2 = defaultdict(float), defaultdict(float)
    l2_by_l1 = defaultdict(lambda: defaultdict(float))
    for row in spending:
        if not _in_year(row, year, "date"):
            continue
        amount = _num(row.get("amount"))
        expense["total"] += amount
        expense["count"] += 1
        month = _month(row, "date")
        if month:
            expense["monthly"][month - 1] += amount
        cat1 = str(row.get("i_cat") or "").strip() or "未分类"
        cat2 = str(row.get("ii_cat") or "").strip() or "未分类"
        # Special-purpose categories excluded from everyday living cost.
        # Counted from the records themselves; no date window is applied.
        if cat1 == "南昌外派":
            expense["expat"] += amount
        elif cat1 == "育儿专项":
            expense["parenting"] += amount
        _add(l1, cat1, amount)
        _add(l2, "%s / %s" % (cat1, cat2), amount)
        _add(l2_by_l1[cat1], cat2, amount)
    expense["daily_total"] = expense["total"] - expense["expat"] - expense["parenting"]
    expense.update({
        "l1": _plain(l1),
        "l2": _plain(l2),
        "l2_by_l1": {cat1: _plain(children) for cat1, children in
                     sorted(l2_by_l1.items())},
    })

    income = {"total": 0.0, "gross": 0.0, "deductions": 0.0, "count": 0,
              "monthly": [0.0] * 12,
              "salary_gross": 0.0, "income_tax": 0.0, "social_security": 0.0,
              "housing_fund": 0.0}
    by_title, by_payee = defaultdict(float), defaultdict(float)
    for row in incomes:
        if not _in_year(row, year, "date"):
            continue
        title = str(row.get("title") or "")
        generated_stock = (title == _STOCK_INCOME_TITLE and
                           str(row.get("id") or "").startswith("generated:"))
        amount = _num(row.get("netAmount") if row.get("netAmount") is not None else row.get("amount"))
        gross = _income_gross(row)
        tax = _num(row.get("incomeTax"))
        social = _num(row.get("socialSecurity"))
        housing = _num(row.get("housingFund"))
        deductions = tax + social + housing
        income["total"] += amount
        income["gross"] += gross or amount + deductions
        income["deductions"] += deductions
        income["count"] += 1
        if not generated_stock and title in WORK_INCOME_TITLES:
            income["salary_gross"] += gross or (amount + deductions)
            income["income_tax"] += tax
            income["social_security"] += social
            income["housing_fund"] += housing
        month = _month(row, "date")
        if month:
            income["monthly"][month - 1] += amount
        _add(by_title, title, amount)
        _add(by_payee, row.get("payee"), amount)
    income["salary_three_total"] = (income["income_tax"] + income["social_security"]
                                    + income["housing_fund"])
    income["salary_three_rate"] = _pct(income["salary_three_total"], income["salary_gross"])
    income["income_tax_rate"] = _pct(income["income_tax"], income["salary_gross"])
    income["social_security_rate"] = _pct(income["social_security"], income["salary_gross"])
    income["housing_fund_rate"] = _pct(income["housing_fund"], income["salary_gross"])
    income.update({"by_title": _plain(by_title), "by_payee": _plain(by_payee)})
    income["groups"] = [{"name": group, "val": value, "slices": dict(slices)}
                        for group, value, slices in charts.group_income_totals(income["by_title"])]

    realized = [event for event in _expanded_stock_events(stocks)
                if str(event.get("date") or "").startswith(str(year) + "-")]
    stock = {"pnl": 0.0, "sales": 0, "dividends": 0.0,
              "trade_count": 0, "buy_count": 0, "buy_cash": 0.0,
              "invest_total": 0.0, "fee_total": 0.0, "tax_total": 0.0,
              "sell_count": 0, "sell_cash": 0.0,
              "events": realized, "by_code": {}, "by_account": {},
              "holdings": stock_realization.derive_holdings(stocks, "%d-12-31" % year)}
    accounts = defaultdict(lambda: {"pnl": 0.0, "dividends": 0.0,
                                    "trade_count": 0, "buy_count": 0,
                                    "sell_count": 0, "event_count": 0,
                                    "holding_count": 0})
    for row in stocks:
        if not _in_year(row, year, "date"):
            continue
        shares = _num(row.get("shares"))
        account_name = str(row.get("account") or "").strip() or "未指定账户"
        accounts[account_name]["trade_count"] += 1
        stock["trade_count"] += 1
        if shares < 0:
            accounts[account_name]["buy_count"] += 1
            stock["buy_count"] += 1
            buy_total = abs(_num(row.get("total")))
            stock["buy_cash"] += buy_total
            stock["invest_total"] += buy_total
            stock["fee_total"] += (abs(_num(row.get("commission")))
                                   + abs(_num(row.get("transferFee"))))
            stock["tax_total"] += abs(_num(row.get("stampTax")))
        elif shares > 0:
            accounts[account_name]["sell_count"] += 1
            stock["sell_count"] += 1
            stock["sell_cash"] += _num(row.get("total"))
    by_code = defaultdict(float)
    for event in realized:
        pnl = _num(event.get("pnl"))
        account_name = str(event.get("account") or "").strip() or "未指定账户"
        accounts[account_name]["pnl"] += pnl
        accounts[account_name]["event_count"] += 1
        stock["pnl"] += pnl
        if event.get("kind") in ("sale", "legacy"):
            stock["sales"] += 1
        elif event.get("kind") == "dividend":
            dividend = _num(event.get("proceeds"))
            stock["dividends"] += dividend
            accounts[account_name]["dividends"] += dividend
        _add(by_code, event.get("code"), pnl)
    for holding in stock["holdings"]:
        account_name = str(holding.get("account") or "").strip() or "未指定账户"
        accounts[account_name]["holding_count"] += 1
    stock["fee_tax_total"] = stock["fee_total"] + stock["tax_total"]
    stock["fee_rate"] = _pct(stock["fee_total"], stock["invest_total"])
    stock["tax_rate"] = _pct(stock["tax_total"], stock["invest_total"])
    stock["fee_tax_rate"] = _pct(stock["fee_tax_total"], stock["invest_total"])
    stock["by_code"] = _plain(by_code)
    stock["by_account"] = dict(sorted(
        ((name, dict(values)) for name, values in accounts.items()),
        key=lambda item: (-item[1]["pnl"], item[0])))

    invest = {"principal": 0.0, "earn": 0.0, "count": 0,
              "monthly": [0.0] * 12, "by_product": {}}
    products = defaultdict(lambda: {"principal": 0.0, "earn": 0.0, "count": 0})
    for row in invests:
        if not _in_year(row, year, "date"):
            continue
        amount, earn = _num(row.get("amount")), _num(row.get("earn"))
        invest["principal"] += amount
        invest["earn"] += earn
        invest["count"] += 1
        month = _month(row, "date")
        if month:
            invest["monthly"][month - 1] += earn
        product = str(row.get("name") or row.get("product") or "未分类")
        products[product]["principal"] += amount
        products[product]["earn"] += earn
        products[product]["count"] += 1
    invest["by_product"] = dict(products)

    celine_stats = {"deposits": 0.0, "withdrawals": 0.0, "net": 0.0,
                    "count": 0,
                    "balance": 0.0, "monthly": [0.0] * 12, "balance_points": []}
    running = 0.0
    for row in sorted(celine, key=lambda item: _date(item, "date")):
        date, amount = _date(row, "date"), _num(row.get("amount"))
        if date and date <= "%d-12-31" % year:
            running += amount
        if date.startswith(str(year) + "-"):
            celine_stats["count"] += 1
            if amount >= 0:
                celine_stats["deposits"] += amount
            else:
                celine_stats["withdrawals"] += abs(amount)
            celine_stats["net"] += amount
            month = _month(row, "date")
            if month:
                celine_stats["monthly"][month - 1] += amount
            celine_stats["balance_points"].append((date, round(running, 2)))
    celine_stats["balance"] = round(running, 2)

    med = {"count": 0, "cost": 0.0, "personal": 0.0, "reimbursed": 0.0,
           "monthly": [0.0] * 12, "by_person": {}, "by_title": {}}
    med_people, med_titles = defaultdict(float), defaultdict(float)
    for row in medical:
        if not _in_year(row, year, "date"):
            continue
        total = _num(row.get("amount") if row.get("amount") is not None else row.get("total"))
        personal = _num(row.get("personal"))
        reimbursed = _num(row.get("reimbursed") if row.get("reimbursed") is not None else row.get("insurance"))
        if not total:
            total = personal + reimbursed
        med["count"] += 1
        med["cost"] += total
        med["personal"] += personal
        med["reimbursed"] += reimbursed
        month = _month(row, "date")
        if month:
            med["monthly"][month - 1] += total
        _add(med_people, row.get("person"), total)
        _add(med_titles, row.get("title"), total)
    med["by_person"], med["by_title"] = _plain(med_people), _plain(med_titles)

    kids = sorted({str(row.get("person") or "").strip() for row in weights
                   if str(row.get("person") or "").strip()
                   and 0 < _num(row.get("height")) < 90})
    health = {"weight_count": 0, "bp_count": 0, "by_person": {},
              "kids": kids, "kid_growth": {}, "weight_change": {},
              "bp_systolic": {}, "bp_diastolic": {}, "weight_series": {},
              "kid_height_series": {}, "monthly": [0.0] * 12}
    people = defaultdict(lambda: {"weight": 0, "bp": 0})
    for row in weights:
        if _in_year(row, year, "date"):
            health["weight_count"] += 1
            people[str(row.get("person") or "未分类")]["weight"] += 1
            month = _month(row, "date")
            if month:
                health["monthly"][month - 1] += 1
    for row in bp_rows:
        if _in_year(row, year, "date"):
            health["bp_count"] += 1
            people[str(row.get("person") or "未分类")]["bp"] += 1
    health["by_person"] = dict(people)
    annual_people = sorted({str(row.get("person") or "").strip() for row in weights
                            if str(row.get("person") or "").strip()
                            and _in_year(row, year, "date")})
    for person in annual_people:
        annual = [row for row in weights if str(row.get("person") or "").strip() == person
                  and _in_year(row, year, "date")]
        weight_summary = _first_last(annual, "weight")
        if weight_summary:
            health["weight_change"][person] = weight_summary["growth"]
            health["weight_series"][person] = weight_summary["points"]
    bp_by_person = defaultdict(list)
    for row in bp_rows:
        person = str(row.get("person") or "").strip()
        if person and _in_year(row, year, "date"):
            bp_by_person[person].append(row)
    for person, rows in bp_by_person.items():
        systolic = [_num(row.get("systolic")) for row in rows if _num(row.get("systolic")) > 0]
        diastolic = [_num(row.get("diastolic")) for row in rows if _num(row.get("diastolic")) > 0]
        if systolic:
            health["bp_systolic"][person] = round(sum(systolic) / len(systolic), 1)
        if diastolic:
            health["bp_diastolic"][person] = round(sum(diastolic) / len(diastolic), 1)
    for kid in kids:
        annual = [row for row in weights if str(row.get("person") or "").strip() == kid
                  and _in_year(row, year, "date")]
        health["kid_growth"][kid] = {
            "height": _first_last(annual, "height"),
            "weight": _first_last(annual, "weight"),
        }
        if health["kid_growth"][kid]["height"]:
            health["kid_height_series"][kid] = health["kid_growth"][kid]["height"]["points"]

    travel_stats = {"count": 0, "monthly": [0.0] * 12,
                    "by_place": {}, "by_person": {}, "events": []}
    places, travel_people = defaultdict(float), defaultdict(float)
    for row in travel:
        if not _in_year(row, year, "date"):
            continue
        travel_stats["count"] += 1
        travel_stats["events"].append(row)
        month = _month(row, "date")
        if month:
            travel_stats["monthly"][month - 1] += 1
        _add(places, row.get("title") or row.get("place"), 1)
        for person in row.get("people") or []:
            name = _travel_name(person)
            if name:
                _add(travel_people, name, 1)
    travel_stats["by_place"] = _plain(places)
    travel_stats["by_person"] = _plain(travel_people)
    travel_stats["events"].sort(key=lambda row: (_date(row, "date"), str(row.get("id") or "")))

    podcast = {"count": 0, "hours": 0.0, "reviews": 0,
               "monthly": [0.0] * 12, "by_show": {}, "word_freq": {}}
    shows = defaultdict(float)
    podcast_text = []
    for row in podcasts:
        completed_date = _beijing_date(row.get("completedAt")) or _date(row, "date")
        if not completed_date.startswith(str(year) + "-"):
            continue
        podcast["count"] += 1
        podcast["hours"] += _num(row.get("durationSeconds")) / 3600.0
        podcast["reviews"] += bool(str(row.get("review") or "").strip())
        try:
            month = int(completed_date[5:7])
        except (ValueError, IndexError):
            month = 0
        if month:
            podcast["monthly"][month - 1] += 1
        _add(shows, row.get("showTitle"), 1)
        podcast_text.extend([
            str(row.get("episodeTitle") or row.get("title") or ""),
            str(row.get("description") or ""),
            str(row.get("review") or ""),
        ])
    podcast["by_show"] = _plain(shows)
    podcast["word_freq"] = _podcast_word_freq("\n".join(podcast_text))

    summaries = [item for item in data.get("summaries", [])
                 if str(item.get("date") or item.get("name") or "").startswith(str(year))]
    return {"year": year, "expense": expense, "income": income, "stock": stock,
            "invest": invest, "celine": celine_stats, "medical": med,
            "health": health, "travel": travel_stats, "podcast": podcast,
            "summaries": summaries}


def comparison(current, previous, unit=""):
    current, previous = _num(current), _num(previous)
    delta = current - previous
    if previous == 0:
        change = "新增" if current else "持平"
    else:
        pct = (current - previous) / abs(previous) * 100
        change = "%+.1f%%" % pct
    return {"current": current, "previous": previous, "delta": delta,
            "change": change, "unit": unit}


def format_comparison(current, previous, unit=""):
    item = comparison(current, previous, unit)
    if unit == "元":
        return "%s（上年 %s，%s）" % (
            _fmt_money(item["current"]), _fmt_money(item["previous"]), item["change"])
    return "%s%s（上年 %s%s，%s）" % (
        _fmt(item["current"]), unit, _fmt(item["previous"]), unit, item["change"])


def markdown_table(headers, rows):
    def safe(value):
        return str(value if value is not None else "-").replace("|", "\\|").replace("\n", " ")
    return "\n".join(["| " + " | ".join(map(safe, headers)) + " |",
                       "| " + " | ".join(["---"] * len(headers)) + " |"] +
                      ["| " + " | ".join(map(safe, row)) + " |" for row in rows])


def yoy_table(rows):
    def formatted(value, unit, signed=False):
        if unit == "元":
            return _fmt_money(value, signed=signed)
        return (_fmt_signed(value) if signed else _fmt(value)) + unit
    return markdown_table(["指标", "本年", "上年", "变化", "变化率"], [
        [label, formatted(cur, unit), formatted(prev, unit),
         formatted(_num(cur) - _num(prev), unit, signed=True), comparison(cur, prev)["change"]]
        for label, cur, prev, unit in rows
    ])


def _group_by_4(text):
    """Group digits by 4 (万分位): 1234567 -> "123,4567"."""
    negative = text.startswith("-")
    body = text[1:] if negative else text
    whole, dot, frac = body.partition(".")
    groups = []
    while len(whole) > 4:
        groups.insert(0, whole[-4:])
        whole = whole[:-4]
    groups.insert(0, whole)
    return ("-" if negative else "") + ",".join(groups) + dot + frac


def _fmt(value):
    number = _num(value)
    if abs(number - round(number)) < 0.00001:
        return _group_by_4(str(int(round(number))))
    return _group_by_4(format(number, ".2f"))


def _fmt_signed(value):
    number = _num(value)
    if number == 0:
        return "0"
    return ("+" if number > 0 else "-") + _fmt(abs(number))


def _fmt_money(value, signed=False):
    number = _num(value)
    sign = "+" if signed and number > 0 else ""
    exact = _fmt(abs(number))
    if number < 0:
        sign = "-"
    if abs(number) >= 10000:
        return "%s%.1f万（%s%s元）" % (sign, abs(number) / 10000, sign, exact)
    return "%s%s元" % (sign, exact)


def _group_yoy(current, previous, value=lambda item: item, unit=""):
    keys = list(dict.fromkeys(list(current) + list(previous)))
    keys.sort(key=lambda key: -abs(_num(value(current.get(key, 0)))))
    return [(key, value(current.get(key, 0)), value(previous.get(key, 0)), unit) for key in keys]


def _bullet(label, value):
    return "- **%s：** %s" % (label, value)


def _month_name(index):
    return "%d 月" % (index + 1)


def _extreme_month(values, largest=True):
    if not values:
        return None
    index = (max if largest else min)(range(len(values)), key=lambda idx: values[idx])
    return index, _num(values[index])


def _top_positive(group, limit=3):
    return [(name, _num(value)) for name, value in (group or {}).items()
            if _num(value) > 0][:limit]


def _chart_explanation(slug, current, previous, index=0):
    """Return deterministic Markdown bullets for one retained annual chart."""
    lines = ["**图表说明**", ""]
    if slug == "cashflow":
        income, expense = current["income"]["monthly"], current["expense"]["monthly"]
        net = [a - b for a, b in zip(income, expense)]
        hi_income, hi_expense = _extreme_month(income), _extreme_month(expense)
        lines += [
            _bullet("读图口径", "柱形为每月税后收入与支出，折线为税后收入减支出后的月度结余。"),
            _bullet("收入最高月", "%s，%s" % (_month_name(hi_income[0]), _fmt_money(hi_income[1]))),
            _bullet("支出最高月", "%s，%s" % (_month_name(hi_expense[0]), _fmt_money(hi_expense[1]))),
            _bullet("负结余月份", "、".join(_month_name(i) for i, value in enumerate(net) if value < 0) or "无"),
        ]
    elif slug == "expense-monthly":
        current_values, old_values = current["expense"]["monthly"], previous["expense"]["monthly"]
        high = _extreme_month(current_values)
        deltas = [a - b for a, b in zip(current_values, old_values)]
        up, down = _extreme_month(deltas), _extreme_month(deltas, largest=False)
        lines += [
            _bullet("本年峰值", "%s，%s" % (_month_name(high[0]), _fmt_money(high[1]))),
            _bullet("同比增加最多", "%s，%s" % (_month_name(up[0]), _fmt_money(up[1], signed=True))),
            _bullet("同比减少最多", "%s，%s" % (_month_name(down[0]), _fmt_money(down[1], signed=True))),
            _bullet("口径", "负值表示退款或调整，保持原符号。"),
        ]
    elif slug in ("expense-l1", "expense-l2"):
        group = current["expense"]["l1" if slug == "expense-l1" else "l2"]
        old = previous["expense"]["l1" if slug == "expense-l1" else "l2"]
        top = _top_positive(group)
        deltas = {key: _num(group.get(key)) - _num(old.get(key)) for key in set(group) | set(old)}
        increase = max(deltas.items(), key=lambda item: item[1]) if deltas else ("无", 0)
        decrease = min(deltas.items(), key=lambda item: item[1]) if deltas else ("无", 0)
        lines += [
            _bullet("主要分类", "；".join("%s %s" % (name, _fmt_money(value)) for name, value in top) or "无正值分类"),
            _bullet("同比增加最多", "%s，%s" % (increase[0], _fmt_money(increase[1], signed=True))),
            _bullet("同比减少最多", "%s，%s" % (decrease[0], _fmt_money(decrease[1], signed=True))),
            _bullet("范围", "一级分类最多显示 12 项。" if slug == "expense-l1" else "二级分类图只显示当年金额最高的 10 个组合。"),
        ]
    elif slug == "expense-l1-pie":
        group = current["expense"]["l1"]
        positive = _top_positive(group)
        total = sum(max(_num(value), 0) for value in group.values()) or 1
        lines += [
            _bullet("主要构成", "；".join("%s %s（%.1f%%）" % (name, _fmt_money(value), value / total * 100) for name, value in positive)),
            _bullet("口径", "饼图只将正值支出计入扇区；退款等负值调整不占面积。"),
        ]
    elif slug.startswith("expense-l2-rank-"):
        parents = [(name, value) for name, value in current["expense"]["l1"].items() if _num(value) > 0][:4]
        parent = parents[index] if index < len(parents) else ("未分类", 0)
        children = current["expense"]["l2_by_l1"].get(parent[0], {})
        total = sum(max(_num(value), 0) for value in children.values()) or 1
        lines += [
            _bullet("分类", "%s，一级支出合计 %s。" % (parent[0], _fmt_money(parent[1]))),
            _bullet("二级构成", "；".join("%s %s（%.1f%%）" % (name, _fmt_money(value), value / total * 100) for name, value in _top_positive(children)) or "无正值二级分类"),
            _bullet("口径", "负值二级分类作为调整保留，但不计入饼图面积。"),
        ]
    elif slug == "income-category-pie":
        group = current["income"]["by_title"]
        total = sum(max(_num(value), 0) for value in group.values()) or 1
        lines += [
            _bullet("税后收入来源", "；".join("%s %s（%.1f%%）" % (name, _fmt_money(value), value / total * 100) for name, value in _top_positive(group))),
            _bullet("口径", "使用 netAmount 汇总；股票亏损等负收入单独作为调整，不占饼图面积。"),
        ]
    elif slug == "income-group-pie":
        groups = current["income"].get("groups", [])
        positive = [g for g in groups if _num(g.get("val")) > 0]
        negative = [g for g in groups if _num(g.get("val")) < 0]
        total = sum(_num(g.get("val")) for g in positive) or 1
        lines += [
            _bullet("收入大类", "；".join(
                "%s %s（%.1f%%）：%s" % (
                    g["name"], _fmt_money(g["val"]), _num(g["val"]) / total * 100,
                    "、".join("%s %s" % (name, _fmt_money(value))
                             for name, value in sorted(g.get("slices", {}).items(),
                                                       key=lambda kv: -_num(kv[1]))))
                for g in positive) or "无正值大类"),
            _bullet("分组口径",
                    "工作收入 = 工资收入、年终奖(含13薪)、南昌外派补贴、Ford储蓄计划、项目奖金收入、出差补贴；"
                    "投资理财 = 股票投资收入、理财收益；其他 = 看病报销、闲鱼卖出；其余分类各自单独成类。"),
            _bullet("负值", "；".join("%s %s" % (g["name"], _fmt_money(g["val"])) for g in negative)
                    + "；负值不参与饼图占比。" if negative else "无负值大类。"),
        ]
    elif slug.startswith("stock-events-"):
        events = current["stock"]["events"][index * 25:(index + 1) * 25]
        values = [_num(event.get("pnl")) for event in events]
        best = max(events, key=lambda event: _num(event.get("pnl"))) if events else {}
        worst = min(events, key=lambda event: _num(event.get("pnl"))) if events else {}
        lines += [
            _bullet("事件范围", "第 %d–%d 项，共 %d 项。" % (index * 25 + 1, index * 25 + len(events), len(events))),
            _bullet("本图合计", _fmt_money(sum(values))),
            _bullet("最大盈利", "%s %s" % (best.get("code") or "—", _fmt_money(best.get("pnl")))),
            _bullet("最大亏损", "%s %s" % (worst.get("code") or "—", _fmt_money(worst.get("pnl")))),
            _bullet("口径", "仅表示已实现的卖出、股息或旧版清仓盈亏，不包含未实现持仓收益。"),
        ]
    elif slug == "celine":
        points = current["celine"]["balance_points"]
        highest = max(points, key=lambda point: point[1]) if points else ("—", 0)
        lowest = min(points, key=lambda point: point[1]) if points else ("—", 0)
        lines += [_bullet("年末余额", _fmt_money(current["celine"]["balance"])),
                  _bullet("年度净变化", _fmt_money(current["celine"]["net"], signed=True)),
                  _bullet("年内最高", "%s，%s" % (highest[0], _fmt_money(highest[1]))),
                  _bullet("年内最低", "%s，%s" % (lowest[0], _fmt_money(lowest[1])))]
    elif slug == "travel":
        high = _extreme_month(current["travel"]["monthly"])
        lines += [_bullet("全年记录", "%s 次，覆盖 %s 个地点。" % (_fmt(current["travel"]["count"]), _fmt(len(current["travel"]["by_place"])))),
                  _bullet("记录最多月份", "%s，共 %s 次。" % (_month_name(high[0]), _fmt(high[1]))),
                  _bullet("口径", "柱形比较本年与上年每月旅行记录次数；地点表仅列本年。")]
    elif slug == "podcast":
        high = _extreme_month(current["podcast"]["monthly"])
        lines += [_bullet("全年收听", "%s 集，已记录时长 %s 小时，评价 %s 篇。" % (_fmt(current["podcast"]["count"]), _fmt(current["podcast"]["hours"]), _fmt(current["podcast"]["reviews"]))),
                  _bullet("收听最多月份", "%s，共 %s 集。" % (_month_name(high[0]), _fmt(high[1]))),
                  _bullet("口径", "未记录时长的单集不推测时长。")]
    elif slug == "podcast-word-cloud":
        words = list(current["podcast"]["word_freq"].items())[:5]
        lines += [_bullet("语料", "目标年度单集标题、简介和个人评价，不使用节目名。"),
                  _bullet("高频词", "；".join("%s %s 次" % (word, _fmt(count)) for word, count in words) or "数据不足"),
                  _bullet("口径", "字号表示出现频率，不代表情感倾向或重要性。")]
    elif slug == "health":
        high = _extreme_month(current["medical"]["monthly"])
        lines += [_bullet("全年医疗费用", "%s；个人支付 %s；医保支付 %s。" % (_fmt_money(current["medical"]["cost"]), _fmt_money(current["medical"]["personal"]), _fmt_money(current["medical"]["reimbursed"]))),
                  _bullet("费用最高月份", "%s，%s" % (_month_name(high[0]), _fmt_money(high[1]))),
                  _bullet("口径", "图中比较本年和上年各月医疗总费用。")]
    elif slug in ("kid-height", "weight"):
        series = current["health"]["kid_height_series" if slug == "kid-height" else "weight_series"]
        summaries = []
        for person, points in series.items():
            if points:
                summaries.append("%s %s→%s（变化 %s）" %
                                 (person, _fmt(points[0][1]), _fmt(points[-1][1]),
                                  _fmt_signed(points[-1][1] - points[0][1])))
        lines += [_bullet("记录变化", "；".join(summaries) or "无可用记录"),
                  _bullet("口径", "只描述已记录点之间的变化，不插值，也不作医学判断。")]
    else:
        lines.append(_bullet("说明", "本图按年度已记录数据生成。"))
    return "\n".join(lines)


def _render_chart_group(names, current, previous):
    parts = []
    counters = defaultdict(int)
    for name in names:
        slug = re.sub(r"^annual-\d+-|\.png$", "", name)
        family = "expense-l2-rank" if slug.startswith("expense-l2-rank-") else (
            "stock-events" if slug.startswith("stock-events-") else slug)
        index = counters[family]
        counters[family] += 1
        parts.extend(["![](images/%s)" % name, "", _chart_explanation(slug, current, previous, index)])
    return "\n\n".join(parts)


def _stock_account_table(stock):
    return markdown_table(
        ["账户", "已实现盈亏", "分红", "交易笔数", "买入笔数", "卖出笔数", "已实现事件数", "年末持仓项数"],
        [[name, _fmt_money(values["pnl"]), _fmt_money(values["dividends"]),
          _fmt(values["trade_count"]), _fmt(values["buy_count"]), _fmt(values["sell_count"]),
          _fmt(values["event_count"]), _fmt(values["holding_count"])]
         for name, values in stock.get("by_account", {}).items()])


def _current_places_table(travel):
    return markdown_table(["地点", "本年次数"],
                          [[name, _fmt(count)] for name, count in travel.get("by_place", {}).items()])


def _structured_prose(text):
    """Normalize short AI section prose to readable Markdown bullet points."""
    raw = str(text or "").strip()
    if not raw:
        return "- 暂无可用说明。"
    existing = [line.strip() for line in raw.splitlines()
                if re.match(r"^[-*•]\s+", line.strip())]
    if len(existing) >= 2:
        return "\n".join("- " + re.sub(r"^[-*•]\s+", "", line) for line in existing)
    sentences = [item.strip() for item in re.split(r"(?<=[。！？；])\s*|\n+", raw)
                 if item.strip()]
    return "\n".join("- " + sentence for sentence in sentences[:10])


def _pct_diff_text(diff):
    if abs(diff) < 0.0005:
        return "持平"
    return ("高 %.1f 个百分点" % diff) if diff > 0 else ("低 %.1f 个百分点" % abs(diff))


def stock_vs_salary_comparison(current, previous=None):
    """Compare salary tax/social/housing share vs stock fee+tax share (pp)."""
    income = current.get("income") or {}
    stock = current.get("stock") or {}
    salary_rate = income.get("salary_three_rate")
    stock_rate = stock.get("fee_tax_rate")
    if salary_rate is None or stock_rate is None:
        return "薪酬三险一金与个税占比 %s；股票费用与税占比 %s，无法比较。" % (
            _fmt_pct(salary_rate), _fmt_pct(stock_rate))
    diff = (stock_rate - salary_rate) * 100.0
    prev_text = ""
    if previous:
        prev_income = previous.get("income") or {}
        prev_stock = previous.get("stock") or {}
        prev_salary = prev_income.get("salary_three_rate")
        prev_stock_rate = prev_stock.get("fee_tax_rate")
        if prev_salary is not None and prev_stock_rate is not None:
            prev_text = "（上年工资占比 %s、股票占比 %s）" % (
                _fmt_pct(prev_salary), _fmt_pct(prev_stock_rate))
    return ("股票费用+税占股票投资总金额 %s，比工资纳税+社保+公积金占工资税前总收入 %s %s%s。" %
            (_fmt_pct(stock_rate), _fmt_pct(salary_rate), _pct_diff_text(diff), prev_text))


def _section_facts(title, current, previous):
    net = current["income"]["total"] - current["expense"]["total"]
    savings = net / current["income"]["total"] * 100 if current["income"]["total"] else 0
    if title == FOLDS[0]:
        top_expense = _top_positive(current["expense"]["l1"])
        top_income = _top_positive(current["income"]["by_title"])
        return "\n".join([
            _bullet("家庭税前总收入（含投资收益）", _fmt_money(current["income"]["gross"])),
            _bullet("家庭税后总收入（含投资收益）", _fmt_money(current["income"]["total"])),
            _bullet("扣除项", _fmt_money(current["income"]["deductions"])),
            _bullet("工资税前总收入（工作收入分类合计）",
                    "%s（%s）" % (_fmt_money(current["income"]["salary_gross"]),
                                 "、".join(WORK_INCOME_TITLES))),
            _bullet("纳税总额", "%s（占工资税前 %s）" % (
                _fmt_money(current["income"]["income_tax"]),
                _fmt_pct(current["income"]["income_tax_rate"]))),
            _bullet("社保总额", "%s（占工资税前 %s）" % (
                _fmt_money(current["income"]["social_security"]),
                _fmt_pct(current["income"]["social_security_rate"]))),
            _bullet("公积金总额", "%s（占工资税前 %s）" % (
                _fmt_money(current["income"]["housing_fund"]),
                _fmt_pct(current["income"]["housing_fund_rate"]))),
            _bullet("纳税 + 社保 + 公积金 三者之和", "%s（占工资税前 %s）" % (
                _fmt_money(current["income"]["salary_three_total"]),
                _fmt_pct(current["income"]["salary_three_rate"]))),
            _bullet("家庭支出", _fmt_money(current["expense"]["total"])),
            _bullet("日常生活支出（剔除南昌外派与育儿专项）",
                    "%s（上年 %s，%s）" % (
                        _fmt_money(current["expense"]["daily_total"]),
                        _fmt_money(previous["expense"]["daily_total"]),
                        comparison(current["expense"]["daily_total"],
                                   previous["expense"]["daily_total"])["change"])),
            _bullet("南昌外派支出", "%s（上年 %s）" % (
                _fmt_money(current["expense"]["expat"]),
                _fmt_money(previous["expense"]["expat"]))),
            _bullet("育儿专项支出", "%s（上年 %s，%s）" % (
                _fmt_money(current["expense"]["parenting"]),
                _fmt_money(previous["expense"]["parenting"]),
                comparison(current["expense"]["parenting"],
                           previous["expense"]["parenting"])["change"])),
            _bullet("年度结余", "%s，结余率 %.1f%%。" % (_fmt_money(net), savings)),
            _bullet("主要一级支出", "；".join("%s %s" % (name, _fmt_money(value)) for name, value in top_expense) or "无正值分类"),
            _bullet("主要税后收入来源", "；".join("%s %s" % (name, _fmt_money(value)) for name, value in top_income) or "无正值分类"),
            _bullet("口径", "结余按税后收入减支出计算；退款、亏损等负值保持原符号。"
                    "日常生活支出 = 家庭支出 − 一级分类“南昌外派” − 一级分类“育儿专项”，代表一家人日常生活的总支出。"),
        ])
    if title == FOLDS[1]:
        return "\n".join([
            _bullet("股票已实现盈亏", _fmt_money(current["stock"]["pnl"])),
            _bullet("股票分红", _fmt_money(current["stock"]["dividends"])),
            _bullet("交易活动", "%s 笔交易，其中买入 %s 笔、卖出 %s 笔、已实现事件 %s 项。" %
                    tuple(_fmt(value) for value in (current["stock"]["trade_count"], current["stock"]["buy_count"], current["stock"]["sell_count"], len(current["stock"]["events"])))),
            _bullet("理财", "%s 笔记录，到期收益 %s。" % (_fmt(current["invest"]["count"]), _fmt_money(current["invest"]["earn"]))),
            _bullet("股票投资总金额（当年买入总金额，含费用和税）",
                    _fmt_money(current["stock"]["invest_total"])),
            _bullet("费用总额（佣金 + 过户费）", "%s（占股票投资总金额 %s）" % (
                _fmt_money(current["stock"]["fee_total"]),
                _fmt_pct(current["stock"]["fee_rate"]))),
            _bullet("税总额（印花税）", "%s（占股票投资总金额 %s）" % (
                _fmt_money(current["stock"]["tax_total"]),
                _fmt_pct(current["stock"]["tax_rate"]))),
            _bullet("费用 + 税 合计", "%s（占股票投资总金额 %s）" % (
                _fmt_money(current["stock"]["fee_tax_total"]),
                _fmt_pct(current["stock"]["fee_tax_rate"]))),
            _bullet("成本占比对比",
                    stock_vs_salary_comparison(current, previous)),
            _bullet("口径", "投资收益已包含在收入记录中，本节只作分析，不重复加总。"),
        ])
    if title == FOLDS[2]:
        return "\n".join([_bullet("存入", _fmt_money(current["celine"]["deposits"])),
                            _bullet("取出", _fmt_money(current["celine"]["withdrawals"])),
                            _bullet("年度净变化", _fmt_money(current["celine"]["net"], signed=True)),
                            _bullet("年末余额", _fmt_money(current["celine"]["balance"]))])
    if title == FOLDS[4]:
        return "\n".join([_bullet("听完集数", "%s 集" % _fmt(current["podcast"]["count"])),
                            _bullet("已记录总时长", "%s 小时" % _fmt(current["podcast"]["hours"])),
                            _bullet("评价", "%s 篇" % _fmt(current["podcast"]["reviews"])),
                            _bullet("口径", "未记录时长的单集不推测时长。")])
    if title == FOLDS[5]:
        growth = []
        for kid in current["health"]["kids"]:
            item = current["health"]["kid_growth"].get(kid, {})
            growth.append("%s 身高 %scm、体重 %skg" %
                          (kid, _fmt((item.get("height") or {}).get("growth")),
                           _fmt((item.get("weight") or {}).get("growth"))))
        return "\n".join([_bullet("就诊", "%s 次，总费用 %s；个人支付 %s；医保支付 %s。" %
                                    (_fmt(current["medical"]["count"]), _fmt_money(current["medical"]["cost"]),
                                     _fmt_money(current["medical"]["personal"]), _fmt_money(current["medical"]["reimbursed"]))),
                            _bullet("健康记录", "体重 %s 次，血压 %s 次。" %
                                    (_fmt(current["health"]["weight_count"]), _fmt(current["health"]["bp_count"]))),
                            _bullet("孩子成长", "；".join(growth) or "无可用成长记录"),
                            _bullet("口径", "只描述已记录数据，不作医学判断。")])
    return ""


def render_markdown(year, current, previous, prose, chart_names):
    net, prev_net = current["income"]["total"] - current["expense"]["total"], previous["income"]["total"] - previous["expense"]["total"]
    savings_rate = net / current["income"]["total"] * 100 if current["income"]["total"] else 0
    prev_savings_rate = prev_net / previous["income"]["total"] * 100 if previous["income"]["total"] else 0
    lines = ["# %d 年度总结" % year, "", prose["overview"], "",
             "## 年度关键指标", "", yoy_table([
                 ("家庭税前总收入（含投资收益）", current["income"]["gross"], previous["income"]["gross"], "元"),
                 ("家庭税后总收入（含投资收益）", current["income"]["total"], previous["income"]["total"], "元"),
                 ("家庭支出", current["expense"]["total"], previous["expense"]["total"], "元"),
                 ("　南昌外派支出", current["expense"]["expat"], previous["expense"]["expat"], "元"),
                 ("　育儿专项支出", current["expense"]["parenting"], previous["expense"]["parenting"], "元"),
                 ("　日常生活支出（剔除南昌外派与育儿专项）", current["expense"]["daily_total"],
                  previous["expense"]["daily_total"], "元"),
                  ("收支结余", net, prev_net, "元"),
                  ("结余率", savings_rate, prev_savings_rate, "%"),
                  ("工资税前总收入（工作收入分类）", current["income"]["salary_gross"],
                   previous["income"]["salary_gross"], "元"),
                  ("　纳税总额", current["income"]["income_tax"],
                   previous["income"]["income_tax"], "元"),
                  ("　社保总额", current["income"]["social_security"],
                   previous["income"]["social_security"], "元"),
                  ("　公积金总额", current["income"]["housing_fund"],
                   previous["income"]["housing_fund"], "元"),
                  ("　纳税+社保+公积金 三者之和", current["income"]["salary_three_total"],
                   previous["income"]["salary_three_total"], "元"),
                  ("　三者之和占工资税前总收入", (current["income"]["salary_three_rate"] or 0) * 100,
                   (previous["income"]["salary_three_rate"] or 0) * 100, "%"),
                  ("股票投资总金额（买入，含费用和税）", current["stock"]["invest_total"],
                   previous["stock"]["invest_total"], "元"),
                  ("　费用总额（佣金+过户费）", current["stock"]["fee_total"],
                   previous["stock"]["fee_total"], "元"),
                  ("　税总额（印花税）", current["stock"]["tax_total"],
                   previous["stock"]["tax_total"], "元"),
                  ("　费用+税 合计", current["stock"]["fee_tax_total"],
                   previous["stock"]["fee_tax_total"], "元"),
                  ("　费用+税占股票投资总金额", (current["stock"]["fee_tax_rate"] or 0) * 100,
                   (previous["stock"]["fee_tax_rate"] or 0) * 100, "%"),
                 ("股票已实现盈亏", current["stock"]["pnl"], previous["stock"]["pnl"], "元"),
                 ("旅行记录", current["travel"]["count"], previous["travel"]["count"], "次"),
                 ("听完播客", current["podcast"]["count"], previous["podcast"]["count"], "集"),
             ]), ""]

    sections = [
        _render_chart_group(chart_names.get(FOLDS[0], []), current, previous),
        "### 股票账户汇总\n\n" + _stock_account_table(current["stock"]) +
        ("\n\n" + _render_chart_group(chart_names.get(FOLDS[1], []), current, previous)
         if chart_names.get(FOLDS[1]) else ""),
        _render_chart_group(chart_names.get(FOLDS[2], []), current, previous),
        "### 今年地点\n\n" + _current_places_table(current["travel"]) +
        ("\n\n" + _render_chart_group(chart_names.get(FOLDS[3], []), current, previous)
         if chart_names.get(FOLDS[3]) else ""),
        _render_chart_group(chart_names.get(FOLDS[4], []), current, previous),
        _render_chart_group(chart_names.get(FOLDS[5], []), current, previous),
    ]

    for title, body in zip(FOLDS, sections):
        intro = prose[title] if title == FOLDS[3] else _structured_prose(prose[title])
        facts = "" if title == FOLDS[3] else _section_facts(title, current, previous)
        lines += [":::fold " + title, "", intro]
        if facts:
            lines += ["", facts]
        if body:
            lines += ["", body]
        lines += ["", ":::", ""]
    lines += ["## 写在最后", "", prose["ending"], ""]
    return "\n".join(lines)


def _fallback_prose(year, current, previous):
    net = current["income"]["total"] - current["expense"]["total"]
    return {
        "overview": "%d 年家庭税前总收入（含投资收益）为 %s，税后总收入（含投资收益）为 %s，家庭支出 %s，年度结余 %s。以下内容仅依据 Family Tracker 已记录的数据整理。" % (year, _fmt_money(current["income"]["gross"]), _fmt_money(current["income"]["total"]), _fmt_money(current["expense"]["total"]), _fmt_money(net)),
        "支出与收入": "本节统计家庭税前总收入（含投资收益）、家庭税后总收入（含投资收益）与支出；结余和结余率均以税后总收入计算。工资部分按工作收入分类（工资收入、年终奖(含13薪)、南昌外派补贴、Ford储蓄计划、项目奖金收入、出差补贴）统计工资税前总收入，以及纳税、社保、公积金和三者之和占税前收入的比例。",
        "投资（股票 / 理财）": "本节仅分析股票与理财表现。相关收益已经包含在收入记录中，此处不再加总；股票已实现盈亏采用完整交易历史的移动平均成本法计算，持仓截取至年末。当年买入总金额（含费用和税）单独列出，并拆分费用总额（佣金+过户费）与税总额（印花税）及其占买入总金额的比例，再与工资三险一金及个税占工资税前收入的比例比较百分点差。",
        "Celine 存钱罐": "本节汇总年度存入、取出、净变化，并以截至年末的全部历史记录计算余额。",
        "生活记录（双周总结 + 旅行）": _fallback_life_article(year, current),
        "播客": "本节按听完时间汇总节目、时长和已写评价，未记录时长的单集不推测时长。",
        "看病与健康（含孩子成长）": "本节汇总看病和健康记录。孩子由完整历史中曾出现低于 90 厘米身高记录的人动态识别。",
        "ending": "数据记录了这一年的日常轨迹。愿新一年继续认真生活，也继续留下真实、可回看的家庭记忆。",
    }


def _quarter_source(year, summaries, quarter):
    start, end = (quarter - 1) * 3 + 1, quarter * 3
    chunks = []
    for item in summaries:
        date = str(item.get("date") or item.get("name") or "")
        try:
            month = int(date[5:7])
        except (ValueError, IndexError):
            continue
        if start <= month <= end:
            chunks.append("来源日期：%s\n%s" % (date[:10], str(item.get("text") or "")))
    return "\n\n".join(chunks)


def _fallback_life_article(year, current):
    sections = ["### 年度开篇", "%d 年的生活记录按本年度双周总结与旅行事实整理如下。" % year]
    for quarter in range(1, 5):
        source = _quarter_source(year, current.get("summaries", []), quarter)
        sections.extend(["### 第%s季度" % "一二三四"[quarter - 1],
                         source or "本季度没有可用的双周总结记录。"])
    travel = current.get("travel", {})
    places = "、".join(travel.get("by_place", {}).keys()) or "无可用地点记录"
    sections.extend([
        "### 贯穿全年的主题与变化", "现有材料不足以在不推测的前提下归纳更多跨季度变化。",
        "### 旅行与共同经历", "本年度记录旅行 %s 次；地点包括：%s。" % (_fmt(travel.get("count")), places),
        "### 年末回望", "以上为现有目标年度材料的事实整理，不补写材料未记录的经历。",
    ])
    return "\n\n".join(sections)


def _deepseek(key, model, system, user, max_tokens=None):
    payload = {"model": model, "stream": False, "thinking": {"type": "disabled"},
               "messages": [
                   {"role": "system", "content": system},
                   {"role": "user", "content": user},
               ]}
    if max_tokens:
        payload["max_tokens"] = max_tokens
    response = requests.post(summarize.DEEPSEEK_URL, headers={
        "Authorization": "Bearer " + key, "Content-Type": "application/json",
    }, json=payload, timeout=300)
    response.raise_for_status()
    choice = response.json()["choices"][0]
    if choice.get("finish_reason") == "length":
        raise RuntimeError("DeepSeek output was truncated by the token limit")
    return choice["message"]["content"].strip()


def _text_chunks(text, max_chars=24000):
    """Split on paragraphs without dropping evidence."""
    paragraphs = re.split(r"\n\s*\n", str(text or ""))
    chunks, current = [], []
    current_size = 0
    for paragraph in paragraphs:
        paragraph = paragraph.strip()
        if not paragraph:
            continue
        if len(paragraph) > max_chars:
            if current:
                chunks.append("\n\n".join(current))
                current, current_size = [], 0
            chunks.extend(paragraph[i:i + max_chars] for i in range(0, len(paragraph), max_chars))
            continue
        added = len(paragraph) + (2 if current else 0)
        if current and current_size + added > max_chars:
            chunks.append("\n\n".join(current))
            current, current_size = [], 0
        current.append(paragraph)
        current_size += len(paragraph) + (2 if len(current) > 1 else 0)
    if current:
        chunks.append("\n\n".join(current))
    return chunks


def _travel_facts(current):
    return [{
        "date": _date(row, "date"),
        "place": row.get("title") or row.get("place") or "",
        "people": [_travel_name(name) for name in row.get("people") or [] if _travel_name(name)],
        "remark": str(row.get("remark") or row.get("note") or "").strip(),
    } for row in current.get("travel", {}).get("events", [])]


def _chinese_chars(text):
    return len(re.findall(r"[\u4e00-\u9fff]", str(text or "")))


LIFE_HEADINGS = (
    "### 年度开篇", "### 第一季度", "### 第二季度", "### 第三季度",
    "### 第四季度", "### 贯穿全年的主题与变化", "### 旅行与共同经历", "### 年末回望",
)


def _life_article_valid(article, evidence_chars):
    if not all(heading in article for heading in LIFE_HEADINGS):
        return False
    return evidence_chars < 16000 or _chinese_chars(article) >= 5000


def _annual_ai_evidence(stats):
    evidence = {key: value for key, value in stats.items() if key != "summaries"}
    expense = dict(evidence.get("expense") or {})
    top_l1 = [(name, value) for name, value in (expense.get("l1") or {}).items()
              if _num(value) > 0][:4]
    nested = expense.pop("l2_by_l1", {})
    expense["top4_l2"] = {name: nested.get(name, {}) for name, _value in top_l1}
    evidence["expense"] = expense
    income = dict(evidence.get("income") or {})
    income["stock_vs_salary"] = stock_vs_salary_comparison(stats)
    evidence["income"] = income
    return evidence


def generate_prose(year, current, previous, api_key, model):
    fallback = _fallback_prose(year, current, previous)
    if not api_key:
        return fallback
    quarter_notes = []
    evidence_chars = 0
    for quarter in range(1, 5):
        source = _quarter_source(year, current.get("summaries", []), quarter)
        evidence_chars += len(source)
        if source:
            extracted = []
            for chunk_index, chunk in enumerate(_text_chunks(source), 1):
                extracted.append(_deepseek(
                    api_key, model,
                    "你是家庭生活档案整理者。详细提取并保留材料明确出现的日期、人物、地点、事件、决定、明确表达的感受，以及计划与已完成状态。不得添加材料不支持的因果、情绪、结果或事实；不要把计划写成已经完成。按时间顺序输出事实充分的材料笔记。",
                    "%d年第%d季度第%d段原始材料：\n%s" % (year, quarter, chunk_index, chunk),
                    max_tokens=5000))
            # Keep every extraction note for the final editor. A second
            # summarization pass here could permanently drop valid evidence.
            quarter_notes.append("第%d季度完整事实笔记：\n%s" % (
                quarter, "\n\n".join(extracted)))
        else:
            quarter_notes.append("第%d季度没有可用的双周总结记录。" % quarter)
    evidence = json.dumps(_annual_ai_evidence(current), ensure_ascii=False, default=str)
    previous_evidence = json.dumps(_annual_ai_evidence(previous), ensure_ascii=False, default=str)
    system = "你是家庭年度报告编辑。必须使用事实准确、克制自然的中文，不得虚构材料中没有的人物、事件、原因、情绪或结论；金额和数量不得自行改写。金额绝对值达到1万元时统一写成‘48.6万（48,6200元）’，不足1万元只写精确元，负数保留负号。除年度概览、生活长文和结语外，每个短章节必须输出4至8条以‘- ’开头的简洁项目符号，不写表格、不写标题、不写连续长段落。"
    prompts = {
        "overview": "写4句年度概览，覆盖收支、投资、生活和健康。",
        "支出与收入": "用项目符号说明支出与收入，使用完整名称‘家庭税前总收入（含投资收益）’和‘家庭税后总收入（含投资收益）’。必须提及 income.salary_gross（工资税前总收入，工作收入分类合计）、income.income_tax/income.social_security/income.housing_fund（纳税/社保/公积金总额）、income.salary_three_total（三者之和）以及 income.salary_three_rate（三者之和占工资税前总收入的百分比）；数值直接引用，不得自行改写。income.by_title 是按收入类型汇总的税后/实际收入，income.groups 是收入大类（工作收入、投资理财、其他及未归入大类的独立分类）及其小类明细；分析税后收入构成、一级与二级支出中最明显的同比增减，以及正净支出最大的四个一级分类及其二级构成。expense.daily_total 是剔除一级分类“南昌外派”和“育儿专项”后的日常生活总支出，必须与上年比较金额变化；expense.expat 与 expense.parenting 分别单列，育儿专项需比较每年的金额变化。结余基于税后总收入。负值是退款或亏损调整，不得改写成正值。",
        "投资（股票 / 理财）": "用项目符号说明股票已实现盈亏、账户表现、年末持仓项数与理财收益；明确这些投资收益已包含在收入中，此处只作分析、不再次加总。必须提及 stock.invest_total（当年买入总金额，含费用和税）、stock.fee_total 与 stock.tax_total（费用总额=佣金+过户费，税总额=印花税）及其各自占比 stock.fee_rate / stock.tax_rate、stock.fee_tax_total 与 stock.fee_tax_rate（费用+税合计及占比），并比较 stock.fee_tax_rate 与 income.salary_three_rate 的百分点差（引用 stock_vs_salary 说明或自行按两者百分比计算）；不要输出卖出总金额、理财本金。",
        "Celine 存钱罐": "用项目符号说明存钱罐存入、取出、净变化和年末余额。",
        "播客": "用项目符号回顾播客收听、总时长、节目主题和评价。",
        "看病与健康（含孩子成长）": "用项目符号说明看病费用、健康记录和孩子年度成长，不作医学判断。",
        "ending": "写3句温暖但不夸张的年度结语，不添加事实。",
    }
    target_context = "目标年数据：%s" % evidence[:30000]
    comparison_context = target_context + "\n上年数据（仅用于量化同比）：" + previous_evidence[:18000]
    output = {}
    for name, request in prompts.items():
        output[name] = _deepseek(api_key, model, system, request + "\n\n" + comparison_context)
    travel_facts = _travel_facts(current)
    evidence_chars += len(json.dumps(travel_facts, ensure_ascii=False))
    life_context = json.dumps({
        "year": year,
        "quarter_drafts": quarter_notes,
        "travel_facts": travel_facts,
    }, ensure_ascii=False, default=str)
    life_system = "你是家庭年度生活文章的最终编辑。只能对提供的季度草稿和旅行事实进行排序、衔接、去重和润色，绝不能增加任何事实、因果、情绪或结果，也不能把计划改写成已完成。证据丰富时目标为5000至8000个中文字符，特别丰富时可到10000字；证据不足时必须更短，禁止凑字、重复或虚构。"
    life_request = "将以下仅含目标年度的材料编辑成连贯的多段 Markdown 长文。必须依次使用三级 Markdown 标题：### 年度开篇、### 第一季度、### 第二季度、### 第三季度、### 第四季度、### 贯穿全年的主题与变化、### 旅行与共同经历、### 年末回望。季度内容应尽量保留日期、人物、地点、事件、决定、明确感受及计划与完成状态。\n\n" + life_context
    article = _deepseek(
        api_key, model,
        life_system, life_request, max_tokens=12000)
    if not _life_article_valid(article, evidence_chars):
        article = _deepseek(
            api_key, model, life_system,
            "上一版过短、被截断或缺少必要章节。请在不增加任何事实、不重复、不推测的前提下，充分展开现有事实笔记中的具体日期、人物、地点、事件、决定、明确感受和计划/完成状态；必须保留指定八个标题。材料丰富时目标5000至8000个中文字符。\n\n现有材料：\n%s\n\n上一版：\n%s" % (life_context, article),
            max_tokens=12000)
    if not _life_article_valid(article, evidence_chars):
        raise RuntimeError("annual life article is incomplete after retry")
    output["生活记录（双周总结 + 旅行）"] = article
    return output


def generate_charts(year, current, previous):
    result = {}
    def add(section, slug, content):
        name = "annual-%d-%s.png" % (year, slug)
        result.setdefault(section, []).append((name, content))
    if current["expense"]["count"] or current["income"]["count"]:
        income, expense = current["income"]["monthly"], current["expense"]["monthly"]
        add(FOLDS[0], "cashflow", charts.income_expense_net(range(1, 13), income, expense, [a - b for a, b in zip(income, expense)]))
        add(FOLDS[0], "expense-monthly", charts.expense_monthly(
            current["expense"]["monthly"], previous["expense"]["monthly"]))
        l1_rows = _group_yoy(current["expense"]["l1"], previous["expense"]["l1"])
        if l1_rows:
            add(FOLDS[0], "expense-l1", charts.expense_category(
                [row[0] for row in l1_rows], [row[1] for row in l1_rows],
                [row[2] for row in l1_rows], "一级支出分类（本年 vs 上年）", top=12))
        l2_rows = _group_yoy(current["expense"]["l2"], previous["expense"]["l2"])
        if l2_rows:
            add(FOLDS[0], "expense-l2", charts.expense_category(
                [row[0] for row in l2_rows], [row[1] for row in l2_rows],
                [row[2] for row in l2_rows], "二级支出分类 Top 10（本年 vs 上年）", top=10))
        l1_pie = charts.category_pie(current["expense"]["l1"], "年度一级支出构成")
        if l1_pie:
            add(FOLDS[0], "expense-l1-pie", l1_pie)
        top_l1 = [(name, value) for name, value in current["expense"]["l1"].items()
                  if _num(value) > 0][:4]
        for rank, (name, _value) in enumerate(top_l1, 1):
            child_pie = charts.category_pie(
                current["expense"].get("l2_by_l1", {}).get(name, {}),
                "%s：二级支出构成" % name)
            if child_pie:
                add(FOLDS[0], "expense-l2-rank-%02d" % rank, child_pie)
        income_pie = charts.category_pie(
            current["income"]["by_title"], "税后/实际收入构成（按收入类型）")
        if income_pie:
            add(FOLDS[0], "income-category-pie", income_pie)
        income_group_pie = charts.income_group_pie(
            current["income"]["by_title"], "税后/实际收入大类构成（含小类明细）")
        if income_group_pie:
            add(FOLDS[0], "income-group-pie", income_group_pie)
    for index in range(0, len(current["stock"]["events"]), 25):
        chunk = current["stock"]["events"][index:index + 25]
        add(FOLDS[1], "stock-events-%02d" % (index // 25 + 1),
            charts.stock_event_pnl(chunk))
    if current["celine"]["balance_points"]:
        points = current["celine"]["balance_points"]
        add(FOLDS[2], "celine", charts.balance_trend([p[0] for p in points], [p[1] for p in points]))
    if current["travel"]["count"]:
        add(FOLDS[3], "travel", charts.simple_monthly(current["travel"]["monthly"], previous["travel"]["monthly"], "旅行记录（月度）", "次数"))
    if current["podcast"]["count"]:
        add(FOLDS[4], "podcast", charts.simple_monthly(current["podcast"]["monthly"], previous["podcast"]["monthly"], "听完播客（月度）", "集数"))
        cloud = charts.word_cloud(current["podcast"]["word_freq"])
        if cloud:
            add(FOLDS[4], "podcast-word-cloud", cloud)
    if current["medical"]["count"] or current["health"]["weight_count"]:
        add(FOLDS[5], "health", charts.simple_monthly(current["medical"]["monthly"], previous["medical"]["monthly"], "医疗总费用（月度）", "金额（元）"))
        if current["health"]["kid_height_series"]:
            add(FOLDS[5], "kid-height", charts.growth_lines(
                current["health"]["kid_height_series"], "身高（cm）", "孩子身高走势"))
        if current["health"]["weight_series"]:
            add(FOLDS[5], "weight", charts.growth_lines(
                current["health"]["weight_series"], "体重（kg）", "家庭体重走势"))
    return result


def _json_text(text):
    try:
        return json.loads((text or "").lstrip("\ufeff"))
    except (TypeError, ValueError):
        return {}


def _read_json(token, base, path):
    return _json_text(summarize.get_text(token, base, path))


def _dedupe_records(groups):
    output, positions = [], {}
    for group in groups:
        for row in _records(group):
            if not isinstance(row, dict):
                continue
            rid = str(row.get("id") or "")
            if rid and rid in positions:
                output[positions[rid]] = row
            else:
                if rid:
                    positions[rid] = len(output)
                output.append(row)
    return output


def collect_data(token):
    bases = {
        "spending": summarize.resolve_folder(token, SPENDING_FOLDER_SHARE_URL),
        "income": summarize.resolve_folder(token, INCOME_FOLDER_SHARE_URL),
        "medical": summarize.resolve_folder(token, MEDICAL_FOLDER_SHARE_URL),
        "extra": summarize.resolve_folder(token, EXTRA_FOLDER_SHARE_URL),
        "podcast": summarize.resolve_folder(token, PODCAST_FOLDER_SHARE_URL),
        "blog": summarize.resolve_folder(token, BLOG_FOLDER_SHARE_URL),
    }
    data = {
        "spending": _dedupe_records([_read_json(token, bases["spending"], name) for name in
                                     ("records-archive.json", "records.json", "records-current.json")]),
        "income": _read_json(token, bases["income"], "income-records.json"),
        "stock": _read_json(token, bases["income"], "stock-records.json"),
        "medical": _read_json(token, bases["medical"], "medical-records.json"),
        "invest": _read_json(token, bases["extra"], "invest.json"),
        "celine": _read_json(token, bases["extra"], "celine-income.json"),
        "weight": _read_json(token, bases["extra"], "health-weight.json"),
        "bp": _read_json(token, bases["extra"], "health-bp.json"),
        "travel": _read_json(token, bases["extra"], "travel.json"),
        "podcast": _read_json(token, bases["podcast"], "podcast-history.json"),
        "summaries": [],
    }
    for item in summarize.list_children(token, bases["blog"], "summaries"):
        name = str(item.get("name") or "")
        if "file" in item and name.lower().endswith(".md"):
            match = re.search(r"(\d{4}-\d{2}-\d{2})", name)
            date = match.group(1) if match else str(item.get("lastModifiedDateTime") or "")[:10]
            data["summaries"].append({"name": name, "date": date,
                                      "text": summarize.get_text(token, bases["blog"], "summaries/" + name) or ""})
    return data, bases["blog"]


def authenticate():
    client_id = os.environ.get("ONEDRIVE_CLIENT_ID", "").strip()
    key = os.environ.get("TOKEN_ENC_KEY", "").strip()
    if not client_id or not key:
        raise RuntimeError("ONEDRIVE_CLIENT_ID and TOKEN_ENC_KEY are required")
    fernet = Fernet(key.encode("utf-8"))
    refresh = summarize.load_refresh_token(fernet)
    token, new_refresh = summarize.redeem(client_id, refresh)
    if new_refresh and new_refresh != refresh:
        summarize.save_refresh_token(fernet, new_refresh)
    return token


def _graph_get(token, base, path):
    headers = {"Authorization": "Bearer " + token}
    response = requests.get("%s:/%s:/content" % (base, path), headers=headers, timeout=60)
    if response.status_code == 404:
        return None, None
    response.raise_for_status()
    etag = response.headers.get("ETag")
    if not etag:
        metadata = requests.get("%s:/%s?$select=eTag" % (base, path),
                                headers=headers, timeout=60)
        if metadata.ok:
            etag = metadata.json().get("eTag")
    return response.content.decode("utf-8-sig"), etag


def _put(token, base, path, body, content_type, etag=None, create=False):
    headers = {"Authorization": "Bearer " + token, "Content-Type": content_type}
    if etag:
        headers["If-Match"] = etag
    elif create:
        headers["If-None-Match"] = "*"
    return requests.put("%s:/%s:/content" % (base, path), headers=headers, data=body, timeout=120)


def publish(token, blog_base, year, markdown, chart_data, force=False):
    date, post_id = "%d-01-10" % (year + 1), "%d-01-10-01" % (year + 1)
    raw, etag = _graph_get(token, blog_base, "blog-index.json")
    index = _json_text(raw) or {"posts": []}
    existing = next((post for post in index.get("posts", []) if post.get("id") == post_id), None)
    if existing and not force:
        print("SKIP: %s already exists; use --force to replace it." % post_id)
        return False
    # Check again immediately before uploads. The workflow concurrency group
    # serializes automation runs; this second read also protects against a user
    # or manual run creating the post after the first check.
    latest_raw, _latest_etag = _graph_get(token, blog_base, "blog-index.json")
    latest = _json_text(latest_raw) or {"posts": []}
    if any(post.get("id") == post_id for post in latest.get("posts", [])) and not force:
        print("SKIP: %s was created concurrently." % post_id)
        return False
    for _section, files in chart_data.items():
        for name, content in files:
            response = _put(token, blog_base, "images/" + name, content, "image/png")
            response.raise_for_status()
    post_response = _put(token, blog_base, "posts/%s.md" % post_id,
                          markdown.encode("utf-8"), "text/markdown; charset=utf-8",
                          create=not existing)
    post_response.raise_for_status()
    now = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    excerpt = re.sub(r"[#>*`_|\-]+", " ", re.sub(r"!\[[^]]*\]\([^)]*\)", "", markdown))
    excerpt = re.sub(r"\s+", " ", excerpt).strip()[:120]
    entry = {"id": post_id, "title": "%d 年度总结" % year, "date": date,
             "kind": "annual-summary", "tags": ["年度总结"],
             "created": (existing or {}).get("created") or now,
             "modified": now, "excerpt": excerpt, "searchText": excerpt[:2000],
             "images": sum(len(files) for files in chart_data.values())}
    for attempt in range(5):
        raw, etag = _graph_get(token, blog_base, "blog-index.json")
        fresh = _json_text(raw) or {"posts": []}
        posts = [post for post in fresh.get("posts", []) if post.get("id") != post_id]
        if any(post.get("id") == post_id for post in fresh.get("posts", [])) and not force:
            print("SKIP: concurrent publisher created %s." % post_id)
            return False
        posts.append(entry)
        posts.sort(key=lambda post: (str(post.get("date") or ""), str(post.get("id") or "")), reverse=True)
        fresh["posts"] = posts
        body = ("\ufeff" + json.dumps(fresh, ensure_ascii=False, indent=2)).encode("utf-8")
        response = _put(token, blog_base, "blog-index.json", body,
                        "application/json; charset=utf-8", etag=etag, create=not etag)
        if response.ok:
            print("Published annual post %s with %d charts." % (post_id, entry["images"]))
            return True
        if response.status_code not in (409, 412):
            response.raise_for_status()
        time.sleep(0.8 * (attempt + 1))
    raise RuntimeError("blog-index.json changed repeatedly; annual post body was uploaded but index update failed")


def resolve_year(value):
    raw = value or os.environ.get("ANNUAL_YEAR", "").strip()
    if raw:
        year = int(raw)
    else:
        year = dt.datetime.now(summarize.BEIJING).year - 1
    if year < 1900 or year > 9998:
        raise ValueError("year must be between 1900 and 9998")
    return year


def _github_output(name, value):
    path = os.environ.get("GITHUB_OUTPUT", "").strip()
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        handle.write("%s=%s\n" % (name, str(value).replace("\r", " ").replace("\n", " ")))


def run(args):
    year = resolve_year(args.year)
    post_id = "%d-01-10-01" % (year + 1)
    _github_output("year", year)
    _github_output("post_id", post_id)
    api_key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if not api_key and not args.dry_run:
        raise RuntimeError("DEEPSEEK_API_KEY is required for a real annual publication")
    token = authenticate()
    data, blog_base = collect_data(token)
    current, previous = compute_stats(year, data), compute_stats(year - 1, data)
    model = summarize.load_summary_model(token, blog_base)
    prose = generate_prose(year, current, previous, api_key, model)
    chart_data = generate_charts(year, current, previous)
    chart_names = {section: [name for name, _content in files] for section, files in chart_data.items()}
    markdown = render_markdown(year, current, previous, prose, chart_names)
    if args.dry_run:
        print("DRY RUN: %d annual summary, %d chars, %d charts; no OneDrive files written." %
              (year, len(markdown), sum(len(files) for files in chart_data.values())))
        print(markdown[:1200] + ("\n..." if len(markdown) > 1200 else ""))
        _github_output("result", "dry_run")
        return 0
    published = publish(token, blog_base, year, markdown, chart_data, force=args.force)
    _github_output("result", "published" if published else "skipped")
    return 0


def main():
    parser = argparse.ArgumentParser(description="Generate and publish a Family Tracker annual summary.")
    parser.add_argument("--year", type=int, help="calendar year to summarize (default: ANNUAL_YEAR or previous year)")
    parser.add_argument("--force", action="store_true", help="replace the deterministic annual post")
    parser.add_argument("--dry-run", action="store_true", help="read and render, but write no OneDrive files")
    args = parser.parse_args()
    try:
        return run(args)
    except Exception as exc:
        print("ERROR: %s" % exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
