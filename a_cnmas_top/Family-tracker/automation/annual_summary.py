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
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP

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
BLOG_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgD_C9X6ML7pSIzB8ZAu2f_4AcwVLgqme1RgJDphTWTghrM"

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


def _cents(value):
    try:
        return int((Decimal(str(value or 0)) * 100).quantize(
            Decimal("1"), rounding=ROUND_HALF_UP))
    except (InvalidOperation, TypeError, ValueError):
        return 0


def _records(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        for key in ("records", "items", "posts"):
            if isinstance(value.get(key), list):
                return value[key]
    return []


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

    expense = {"total": 0.0, "count": 0, "monthly": [0.0] * 12}
    l1, l2 = defaultdict(float), defaultdict(float)
    l2_by_l1 = defaultdict(lambda: defaultdict(float))
    hierarchy = defaultdict(lambda: defaultdict(lambda: defaultdict(
        lambda: {"positiveCents": 0, "adjustmentCents": 0})))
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
        cat3 = str(row.get("iii_cat") or "").strip() or "未分类"
        _add(l1, cat1, amount)
        _add(l2, "%s / %s" % (cat1, cat2), amount)
        _add(l2_by_l1[cat1], cat2, amount)
        cents = _cents(row.get("amount"))
        key = "positiveCents" if cents >= 0 else "adjustmentCents"
        hierarchy[cat1][cat2][cat3][key] += cents
    expense.update({
        "l1": _plain(l1),
        "l2": _plain(l2),
        "l2_by_l1": {cat1: _plain(children) for cat1, children in
                     sorted(l2_by_l1.items())},
        "hierarchy": {
            cat1: {
                cat2: {cat3: dict(values) for cat3, values in sorted(level3.items())}
                for cat2, level3 in sorted(level2.items())
            } for cat1, level2 in sorted(hierarchy.items())
        },
    })

    income = {"total": 0.0, "gross": 0.0, "deductions": 0.0, "count": 0,
              "monthly": [0.0] * 12}
    by_title, by_payee = defaultdict(float), defaultdict(float)
    for row in incomes:
        if not _in_year(row, year, "date"):
            continue
        amount = _num(row.get("netAmount") if row.get("netAmount") is not None else row.get("amount"))
        gross = _num(row.get("grossTotal"))
        if not gross:
            gross = sum(_num(row.get(key)) for key in
                        ("baseSalary", "overtime", "bonus", "otherIncome"))
        deductions = sum(_num(row.get(key)) for key in
                         ("socialSecurity", "housingFund", "incomeTax"))
        income["total"] += amount
        income["gross"] += gross or amount + deductions
        income["deductions"] += deductions
        income["count"] += 1
        month = _month(row, "date")
        if month:
            income["monthly"][month - 1] += amount
        _add(by_title, row.get("title"), amount)
        _add(by_payee, row.get("payee"), amount)
    income.update({"by_title": _plain(by_title), "by_payee": _plain(by_payee)})

    realized = [event for event in _expanded_stock_events(stocks)
                if str(event.get("date") or "").startswith(str(year) + "-")]
    stock = {"pnl": 0.0, "sales": 0, "dividends": 0.0,
              "trade_count": 0, "buy_count": 0, "buy_cash": 0.0,
              "sell_count": 0, "sell_cash": 0.0,
              "events": realized, "by_code": {},
              "holdings": stock_realization.derive_holdings(stocks, "%d-12-31" % year)}
    for row in stocks:
        if not _in_year(row, year, "date"):
            continue
        shares = _num(row.get("shares"))
        stock["trade_count"] += 1
        if shares < 0:
            stock["buy_count"] += 1
            stock["buy_cash"] += abs(_num(row.get("total")))
        elif shares > 0:
            stock["sell_count"] += 1
            stock["sell_cash"] += _num(row.get("total"))
    by_code = defaultdict(float)
    for event in realized:
        pnl = _num(event.get("pnl"))
        stock["pnl"] += pnl
        if event.get("kind") in ("sale", "legacy"):
            stock["sales"] += 1
        elif event.get("kind") == "dividend":
            stock["dividends"] += _num(event.get("proceeds"))
        _add(by_code, event.get("code"), pnl)
    stock["by_code"] = _plain(by_code)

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


def _fmt(value):
    number = _num(value)
    if abs(number - round(number)) < 0.00001:
        return format(int(round(number)), ",")
    return format(number, ",.2f")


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


def _chart_markdown(names):
    return "\n\n".join("![](images/%s)" % name for name in names)


def _chart_names_matching(names, *slugs):
    exact = {"-%s.png" % slug for slug in slugs if not slug.endswith("*")}
    prefixes = ["-%s" % slug[:-1] for slug in slugs if slug.endswith("*")]
    return [name for name in names if any(name.endswith(suffix) for suffix in exact) or
            any(prefix in name for prefix in prefixes)]


def _holdings_by_code(holdings):
    grouped = defaultdict(float)
    for holding in holdings:
        _add(grouped, holding.get("code"), _num(holding.get("costBasis")))
    return dict(grouped)


def _health_person_totals(people):
    return {name: _num(values.get("weight")) + _num(values.get("bp"))
            for name, values in people.items()}


def _stock_event_type(event):
    return {"sale": "卖出", "dividend": "股息", "legacy": "旧版清仓"}.get(
        event.get("kind"), str(event.get("kind") or "—"))


def _event_value(event, key):
    if key not in event or event.get(key) in (None, ""):
        return "—"
    if key in ("pnl", "costBasis", "buyCost", "proceeds"):
        return _fmt_money(event.get(key))
    return _fmt(event.get(key))


def _stock_events_table(events):
    def value(event, key):
        if key == "costBasis" and key not in event:
            return _event_value(event, "buyCost")
        if key == "proceeds" and key not in event and event.get("kind") == "legacy":
            if event.get("buyCost") not in (None, "") and event.get("pnl") not in (None, ""):
                return _fmt_money(_num(event.get("buyCost")) + _num(event.get("pnl")))
        if key == "remainingShares" and key not in event and event.get("kind") == "legacy":
            return "0"
        return _event_value(event, key)

    return markdown_table(
        ["日期", "代码", "账户", "类型", "盈亏", "成本", "收入", "剩余股数"],
        [[event.get("date") or "—", event.get("code") or "—",
          event.get("account") or "—", _stock_event_type(event),
          value(event, "pnl"), value(event, "costBasis"),
          value(event, "proceeds"), value(event, "remainingShares")]
         for event in events])


def _word_yoy_rows(current, previous, limit=20):
    keys = list(current)[:limit]
    return [(key, current.get(key, 0), previous.get(key, 0), "次") for key in keys]


def render_markdown(year, current, previous, prose, chart_names, treemap_data_path=None):
    net, prev_net = current["income"]["total"] - current["expense"]["total"], previous["income"]["total"] - previous["expense"]["total"]
    savings_rate = net / current["income"]["total"] * 100 if current["income"]["total"] else 0
    prev_savings_rate = prev_net / previous["income"]["total"] * 100 if previous["income"]["total"] else 0
    lines = ["# %d 年度总结" % year, "", prose["overview"], "",
             "## 年度关键指标", "", yoy_table([
                 ("家庭税前总收入（含投资收益）", current["income"]["gross"], previous["income"]["gross"], "元"),
                 ("家庭税后总收入（含投资收益）", current["income"]["total"], previous["income"]["total"], "元"),
                 ("家庭支出", current["expense"]["total"], previous["expense"]["total"], "元"),
                  ("收支结余", net, prev_net, "元"),
                  ("结余率", savings_rate, prev_savings_rate, "%"),
                 ("股票已实现盈亏", current["stock"]["pnl"], previous["stock"]["pnl"], "元"),
                 ("旅行记录", current["travel"]["count"], previous["travel"]["count"], "次"),
                 ("听完播客", current["podcast"]["count"], previous["podcast"]["count"], "集"),
             ]), ""]

    sections = []
    finance_charts = chart_names.get(FOLDS[0], [])
    treemap_charts = _chart_names_matching(finance_charts, "expense-treemap")
    overview_charts = _chart_names_matching(finance_charts, "cashflow", "expense-monthly")
    l1_charts = _chart_names_matching(finance_charts, "expense-l1", "expense-l1-pie")
    l2_charts = _chart_names_matching(finance_charts, "expense-l2", "expense-l2-rank-*")
    income_charts = _chart_names_matching(finance_charts, "income-category-pie")
    treemap_block = ""
    if treemap_data_path and treemap_charts:
        treemap_block = ("### 年度三级支出总览\n\n:::expense-treemap %s\n%s\n:::" %
                         (treemap_data_path, _chart_markdown(treemap_charts)))
    sections.append((treemap_block + "\n\n" if treemap_block else "") + yoy_table([
        ("收入记录", current["income"]["count"], previous["income"]["count"], "笔"),
        ("支出记录", current["expense"]["count"], previous["expense"]["count"], "笔"),
        ("家庭税前总收入（含投资收益）", current["income"]["gross"], previous["income"]["gross"], "元"),
        ("扣除项", current["income"]["deductions"], previous["income"]["deductions"], "元"),
        ("家庭税后总收入（含投资收益）", current["income"]["total"], previous["income"]["total"], "元"),
        ("支出", current["expense"]["total"], previous["expense"]["total"], "元"),
        ("收支结余", net, prev_net, "元"),
        ("结余率", savings_rate, prev_savings_rate, "%"),
    ]) + ("\n\n" + _chart_markdown(overview_charts) if overview_charts else "") +
                    "\n\n### 一级支出分类\n\n" + yoy_table(_group_yoy(current["expense"]["l1"], previous["expense"]["l1"], unit="元")) +
                    ("\n\n" + _chart_markdown(l1_charts) if l1_charts else "") +
                    "\n\n### 二级支出分类\n\n" + yoy_table(_group_yoy(current["expense"]["l2"], previous["expense"]["l2"], unit="元")) +
                    ("\n\n" + _chart_markdown(l2_charts) if l2_charts else "") +
                    "\n\n### 税后收入类型\n\n" + yoy_table(_group_yoy(current["income"]["by_title"], previous["income"]["by_title"], unit="元")) +
                    ("\n\n" + _chart_markdown(income_charts) if income_charts else "") +
                    "\n\n### 收款人\n\n" + yoy_table(_group_yoy(current["income"]["by_payee"], previous["income"]["by_payee"], unit="元")))
    sections.append(yoy_table([
        ("股票已实现盈亏", current["stock"]["pnl"], previous["stock"]["pnl"], "元"),
        ("股票分红", current["stock"]["dividends"], previous["stock"]["dividends"], "元"),
        ("股票交易笔数", current["stock"]["trade_count"], previous["stock"]["trade_count"], "笔"),
        ("买入笔数", current["stock"]["buy_count"], previous["stock"]["buy_count"], "笔"),
        ("买入金额", current["stock"]["buy_cash"], previous["stock"]["buy_cash"], "元"),
        ("卖出笔数", current["stock"]["sell_count"], previous["stock"]["sell_count"], "笔"),
        ("卖出金额", current["stock"]["sell_cash"], previous["stock"]["sell_cash"], "元"),
        ("卖出/清仓事件", current["stock"]["sales"], previous["stock"]["sales"], "项"),
        ("理财记录", current["invest"]["count"], previous["invest"]["count"], "笔"),
        ("理财本金", current["invest"]["principal"], previous["invest"]["principal"], "元"),
        ("理财到期收益", current["invest"]["earn"], previous["invest"]["earn"], "元"),
        ("年末持仓数", len(current["stock"]["holdings"]), len(previous["stock"]["holdings"]), "项"),
    ]) + "\n\n### 股票代码\n\n" + yoy_table(_group_yoy(current["stock"]["by_code"], previous["stock"]["by_code"], unit="元")) +
                    "\n\n### 年末持仓成本\n\n" + yoy_table(_group_yoy(_holdings_by_code(current["stock"]["holdings"]), _holdings_by_code(previous["stock"]["holdings"]), unit="元")) +
                    "\n\n### 理财产品本金\n\n" + yoy_table(_group_yoy(current["invest"]["by_product"], previous["invest"]["by_product"], lambda x: (x or {}).get("principal", 0), unit="元")) +
                    "\n\n### 理财产品收益\n\n" + yoy_table(_group_yoy(current["invest"]["by_product"], previous["invest"]["by_product"], lambda x: (x or {}).get("earn", 0), unit="元")) +
                    "\n\n### 本年逐笔已实现事件\n\n" + _stock_events_table(current["stock"]["events"]))
    sections.append(yoy_table([
        ("存取记录", current["celine"]["count"], previous["celine"]["count"], "笔"),
        ("存入", current["celine"]["deposits"], previous["celine"]["deposits"], "元"),
        ("取出", current["celine"]["withdrawals"], previous["celine"]["withdrawals"], "元"),
        ("年度净变化", current["celine"]["net"], previous["celine"]["net"], "元"),
        ("年末余额", current["celine"]["balance"], previous["celine"]["balance"], "元"),
    ]))
    sections.append(yoy_table([
        ("旅行记录", current["travel"]["count"], previous["travel"]["count"], "次"),
        ("到访地点", len(current["travel"]["by_place"]), len(previous["travel"]["by_place"]), "个"),
        ("同行人", len(current["travel"]["by_person"]), len(previous["travel"]["by_person"]), "人"),
    ]) + "\n\n### 地点\n\n" + yoy_table(_group_yoy(current["travel"]["by_place"], previous["travel"]["by_place"])) +
                    "\n\n### 同行人\n\n" + yoy_table(_group_yoy(current["travel"]["by_person"], previous["travel"]["by_person"])))
    sections.append(yoy_table([
        ("听完集数", current["podcast"]["count"], previous["podcast"]["count"], "集"),
        ("总时长", current["podcast"]["hours"], previous["podcast"]["hours"], "小时"),
        ("评价数", current["podcast"]["reviews"], previous["podcast"]["reviews"], "篇"),
    ]) + "\n\n### 节目\n\n" + yoy_table(_group_yoy(current["podcast"]["by_show"], previous["podcast"]["by_show"])) +
                    "\n\n### 高频词 Top 20\n\n" + yoy_table(
                        _word_yoy_rows(current["podcast"]["word_freq"], previous["podcast"]["word_freq"])))
    growth_rows = []
    for kid in current["health"]["kids"]:
        now = current["health"]["kid_growth"].get(kid, {})
        old = previous["health"]["kid_growth"].get(kid, {})
        for label, key, unit in (("身高增长", "height", "cm"), ("体重增长", "weight", "kg")):
            growth_rows.append((kid + label, (now.get(key) or {}).get("growth", 0), (old.get(key) or {}).get("growth", 0), unit))
    sections.append(yoy_table([
        ("就诊次数", current["medical"]["count"], previous["medical"]["count"], "次"),
        ("医疗总费用", current["medical"]["cost"], previous["medical"]["cost"], "元"),
        ("医疗个人支付", current["medical"]["personal"], previous["medical"]["personal"], "元"),
        ("医保支付", current["medical"]["reimbursed"], previous["medical"]["reimbursed"], "元"),
        ("体重记录", current["health"]["weight_count"], previous["health"]["weight_count"], "次"),
        ("血压记录", current["health"]["bp_count"], previous["health"]["bp_count"], "次"),
    ] + growth_rows) + "\n\n### 就诊人\n\n" + yoy_table(_group_yoy(current["medical"]["by_person"], previous["medical"]["by_person"], unit="元")) +
                    "\n\n### 就诊事项\n\n" + yoy_table(_group_yoy(current["medical"]["by_title"], previous["medical"]["by_title"], unit="元")) +
                    "\n\n### 体重年度变化\n\n" + yoy_table(_group_yoy(current["health"]["weight_change"], previous["health"]["weight_change"])) +
                    "\n\n### 平均收缩压\n\n" + yoy_table(_group_yoy(current["health"]["bp_systolic"], previous["health"]["bp_systolic"])) +
                    "\n\n### 平均舒张压\n\n" + yoy_table(_group_yoy(current["health"]["bp_diastolic"], previous["health"]["bp_diastolic"])) +
                    "\n\n### 健康记录人次\n\n" + yoy_table(_group_yoy(_health_person_totals(current["health"]["by_person"]), _health_person_totals(previous["health"]["by_person"]))))

    for title, body in zip(FOLDS, sections):
        lines += [":::fold " + title, "", prose[title], "", body]
        if title != FOLDS[0] and chart_names.get(title):
            lines += ["", _chart_markdown(chart_names[title])]
        lines += ["", ":::", ""]
    lines += ["## 写在最后", "", prose["ending"], ""]
    return "\n".join(lines)


def _fallback_prose(year, current, previous):
    net = current["income"]["total"] - current["expense"]["total"]
    return {
        "overview": "%d 年家庭税前总收入（含投资收益）为 %s，税后总收入（含投资收益）为 %s，家庭支出 %s，年度结余 %s。以下内容仅依据 Family Tracker 已记录的数据整理。" % (year, _fmt_money(current["income"]["gross"]), _fmt_money(current["income"]["total"]), _fmt_money(current["expense"]["total"]), _fmt_money(net)),
        "支出与收入": "本节统计家庭税前总收入（含投资收益）、家庭税后总收入（含投资收益）与支出；结余和结余率均以税后总收入计算。",
        "投资（股票 / 理财）": "本节仅分析股票与理财表现。相关收益已经包含在收入记录中，此处不再加总；股票已实现盈亏采用完整交易历史的移动平均成本法计算，持仓截取至年末。",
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
    expense.pop("hierarchy", None)
    expense["top4_l2"] = {name: nested.get(name, {}) for name, _value in top_l1}
    evidence["expense"] = expense
    return evidence


def build_expense_treemap_payload(year, expense):
    """Build a compact, exact three-level aggregate for the interactive chart."""
    node_id = [0]
    negative_only = []

    def build(label, level, children=None, amounts=None, path=()):
        node_id[0] += 1
        child_nodes = []
        if children is not None:
            for child_label, child_value in children.items():
                child = build(child_label, level + 1,
                              children=child_value if level < 2 else None,
                              amounts=child_value if level == 2 else None,
                              path=path + (label,) if level else ())
                child_nodes.append(child)
            positive = sum(child["positiveCents"] for child in child_nodes)
            adjustment = sum(child["adjustmentCents"] for child in child_nodes)
        else:
            positive = int((amounts or {}).get("positiveCents") or 0)
            adjustment = int((amounts or {}).get("adjustmentCents") or 0)
        net = positive + adjustment
        full_path = path + ((label,) if level else ())
        area = (sum(child["areaCents"] for child in child_nodes)
                if child_nodes else max(net, 0))
        node = {
            "id": "n%d" % node_id[0], "label": label, "level": level,
            "positiveCents": positive, "adjustmentCents": adjustment,
            "netCents": net, "areaCents": area,
        }
        if child_nodes:
            child_nodes.sort(key=lambda child: (-child["areaCents"], child["label"]))
            node["children"] = child_nodes
        if level and net <= 0:
            negative_only.append({"path": list(full_path), "netCents": net})
        return node

    root = build("家庭支出", 0, children=expense.get("hierarchy") or {})
    return {
        "schema": "family-tracker/expense-treemap", "version": 1,
        "year": int(year), "currency": "CNY", "unit": "cent",
        "root": root, "negativeOnly": negative_only,
    }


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
    system = "你是家庭年度报告编辑。必须使用事实准确、克制自然的中文，不得虚构材料中没有的人物、事件、原因、情绪或结论；金额和数量不得自行改写。金额绝对值达到1万元时统一写成‘48.6万（486,200元）’，不足1万元只写精确元，负数保留负号。"
    prompts = {
        "overview": "写4句年度概览，覆盖收支、投资、生活和健康。",
        "支出与收入": "写一段支出与收入说明，使用名称‘家庭税前总收入（含投资收益）’和‘家庭税后总收入（含投资收益）’。income.by_title 是按收入类型汇总的税后/实际收入；分析税后收入构成、一级与二级支出中最明显的同比增减，以及正净支出最大的四个一级分类及其二级构成。结余基于税后总收入。负值是退款或亏损调整，不得改写成正值。",
        "投资（股票 / 理财）": "写一段股票已实现盈亏、年末持仓与理财收益说明；明确这些投资收益已包含在收入中，此处只作分析、不再次加总。",
        "Celine 存钱罐": "写一段存钱罐存取、净变化和年末余额说明。",
        "播客": "写一段播客收听、节目和评价回顾。",
        "看病与健康（含孩子成长）": "写一段看病、健康记录和孩子年度成长说明。",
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
        treemap = charts.expense_treemap(
            build_expense_treemap_payload(year, current["expense"]))
        if treemap:
            add(FOLDS[0], "expense-treemap", treemap)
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
    summarize.save_refresh_token(fernet, new_refresh or refresh)
    if new_refresh and new_refresh != refresh:
        print("Rotated OneDrive refresh token (rt.enc updated).")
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


def publish(token, blog_base, year, markdown, chart_data, data_files=None, force=False):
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
    for path, content in (data_files or {}).items():
        response = _put(token, blog_base, path, content,
                        "application/json; charset=utf-8")
        response.raise_for_status()
    post_response = _put(token, blog_base, "posts/%s.md" % post_id,
                          markdown.encode("utf-8"), "text/markdown; charset=utf-8",
                          create=not existing)
    post_response.raise_for_status()
    now = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    excerpt = re.sub(r"[#>*`_|\-]+", " ", re.sub(r"!\[[^]]*\]\([^)]*\)", "", markdown))
    excerpt = re.sub(r"\s+", " ", excerpt).strip()[:120]
    entry = {"id": post_id, "title": "%d 年度总结" % year, "date": date,
             "tags": ["年度总结"], "created": (existing or {}).get("created") or now,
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
    treemap_payload = build_expense_treemap_payload(year, current["expense"])
    treemap_path = "posts/%s.expense-treemap.json" % post_id
    has_treemap = any(name.endswith("-expense-treemap.png")
                      for names in chart_names.values() for name in names)
    markdown = render_markdown(
        year, current, previous, prose, chart_names,
        treemap_data_path=treemap_path if has_treemap else None)
    data_files = ({treemap_path: json.dumps(
        treemap_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")}
                  if has_treemap else {})
    if args.dry_run:
        print("DRY RUN: %d annual summary, %d chars, %d charts; no OneDrive files written." %
              (year, len(markdown), sum(len(files) for files in chart_data.values())))
        print(markdown[:1200] + ("\n..." if len(markdown) > 1200 else ""))
        _github_output("result", "dry_run")
        return 0
    published = publish(token, blog_base, year, markdown, chart_data,
                        data_files=data_files, force=args.force)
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
