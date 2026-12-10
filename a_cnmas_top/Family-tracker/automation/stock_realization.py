"""Moving-average stock realization engine.

A faithful Python port of ``public/stock-realization.js`` so the annual report's
investment section reproduces exactly the numbers shown by the SPA's 统计分析
page. Keep the two implementations in sync when the JS changes.

Key parity details:
  * ``shares < 0`` is a buy (adds shares + absolute cash), ``shares > 0`` is a
    sell (realizes against the moving-average cost), ``shares == 0`` is a
    dividend/cash event.
  * Only records with ``realizationVersion >= 2`` emit realized events.
  * ``round2`` mirrors JavaScript ``Math.round(x * 100) / 100``.
"""

import math
from functools import cmp_to_key


def js_round(value):
    """Mirror JavaScript Math.round (round half toward +Infinity)."""
    if value is None:
        return 0
    try:
        x = float(value)
    except (TypeError, ValueError):
        return 0
    return math.floor(x + 0.5)


def round2(value):
    return js_round(_num(value) * 100.0) / 100.0


def _num(value):
    try:
        n = float(value)
    except (TypeError, ValueError):
        return 0.0
    if math.isnan(n) or math.isinf(n):
        return 0.0
    return n


def cash_event_total(record):
    stored = _num(record.get("total")) if record else 0.0
    if abs(stored) >= 0.005:
        return round2(stored)
    amount = _num(record.get("amount")) if record else 0.0
    fees = (abs(_num(record.get("commission"))) + abs(_num(record.get("stampTax")))
            + abs(_num(record.get("transferFee")))) if record else 0.0
    return round2(amount - fees)


def sort_trades(records):
    indexed = list(enumerate(records or []))

    def compare(a, b):
        date_a = str((a[1] or {}).get("date") or "")
        date_b = str((b[1] or {}).get("date") or "")
        if date_a != date_b:
            return -1 if date_a < date_b else 1
        def trade_order(record):
            if "tradeOrder" not in (record or {}):
                return None  # Number(undefined) is NaN
            value = record.get("tradeOrder")
            if value is None or value == "":
                return 0.0  # Number(null) and Number("") are zero
            try:
                number = float(value)
                return number if math.isfinite(number) else None
            except (TypeError, ValueError):
                return None
        order_a = trade_order(a[1])
        order_b = trade_order(b[1])
        finite = order_a is not None and order_b is not None
        if finite and order_a != order_b:
            return -1 if order_a < order_b else 1
        return a[0] - b[0]

    indexed.sort(key=cmp_to_key(compare))
    return [rec for _, rec in indexed]


def _group_by_code_account(records):
    groups = {}
    order = []
    for record in records or []:
        key = (str((record or {}).get("code") or ""),
               str((record or {}).get("account") or ""))
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(record)
    return [(key, groups[key]) for key in order]


def derive(records):
    """Return realized ``sale`` and ``dividend`` events across all history."""
    events = []
    for (code, account), rows in _group_by_code_account(records):
        held_shares = 0.0
        held_cost = 0.0
        position_start = ""
        for record in sort_trades(rows):
            shares = _num(record.get("shares"))
            total = cash_event_total(record) if shares == 0 else _num(record.get("total"))
            is_v2 = _num(record.get("realizationVersion")) >= 2
            if shares < 0:
                if held_shares < 0.5:
                    position_start = str(record.get("date") or "")
                held_shares += -shares
                held_cost += -total
                continue
            if shares > 0:
                average_cost = held_cost / held_shares if held_shares > 0 else 0.0
                cost_basis = average_cost * shares
                remaining = max(0.0, held_shares - shares)
                if is_v2:
                    events.append({
                        "kind": "sale",
                        "transactionId": record.get("id"),
                        "code": code, "account": account,
                        "date": str(record.get("date") or ""),
                        "startDate": position_start,
                        "realizationOrder": _num(record.get("tradeOrder")),
                        "shares": shares,
                        "averageCost": round2(average_cost),
                        "costBasis": round2(cost_basis),
                        "proceeds": round2(total),
                        "pnl": round2(total - cost_basis),
                        "remainingShares": round2(remaining),
                        "eligible": record.get("incomeSyncEligible") is True,
                        "modified": record.get("modified") or record.get("createdAt") or "",
                    })
                held_shares = remaining
                held_cost = 0.0 if held_shares < 0.5 else max(0.0, held_cost - cost_basis)
                if held_shares < 0.5:
                    position_start = ""
                continue
            # shares == 0 -> dividend / cash event
            if is_v2:
                events.append({
                    "kind": "dividend",
                    "transactionId": record.get("id"),
                    "code": code, "account": account,
                    "date": str(record.get("date") or ""),
                    "startDate": position_start,
                    "realizationOrder": _num(record.get("tradeOrder")),
                    "shares": 0.0,
                    "averageCost": round2(held_cost / held_shares if held_shares > 0 else 0.0),
                    "costBasis": 0.0,
                    "proceeds": round2(total),
                    "pnl": round2(total),
                    "remainingShares": round2(held_shares),
                    "eligible": record.get("incomeSyncEligible") is True,
                    "modified": record.get("modified") or record.get("createdAt") or "",
                })
    events.sort(key=lambda e: (
        str(e.get("date") or ""),
        _num(e.get("realizationOrder")),
        str(e.get("transactionId") or ""),
    ))
    return events


def derive_closed_cycles(records):
    """Legacy whole-position cycles, matching ``stkDeriveClosedCycles``."""
    cycles = []
    for (code, account), rows in _group_by_code_account(records):
        completed = []
        net = total_pnl = 0.0
        start_date = ""
        transaction_ids = []
        has_v2_sale = False
        buy_shares = buy_amount = buy_cost = 0.0
        for record in sort_trades(rows):
            shares = _num(record.get("shares"))
            total = cash_event_total(record) if shares == 0 else _num(record.get("total"))
            has_v2_sale = has_v2_sale or (shares > 0 and _num(record.get("realizationVersion")) >= 2)
            if shares == 0:
                if _num(record.get("realizationVersion")) >= 2:
                    continue
                if abs(net) >= 0.5:
                    total_pnl += total
                    transaction_ids.append(record.get("id"))
                elif completed:
                    completed[-1]["pnl"] = round2(completed[-1]["pnl"] + total)
                    completed[-1]["transactionIds"].append(record.get("id"))
                    modified = record.get("modified") or record.get("createdAt") or ""
                    if str(modified) > str(completed[-1].get("modified") or ""):
                        completed[-1]["modified"] = modified
                continue
            if not start_date:
                start_date = str(record.get("date") or "")
            net += shares
            total_pnl += total
            transaction_ids.append(record.get("id"))
            if shares < 0:
                buy_shares += -shares
                buy_amount += abs(_num(record.get("amount")))
                buy_cost += -total
            if abs(net) < 0.5:
                cycle = {
                    "kind": "legacy", "code": code, "account": account,
                    "startDate": start_date, "endDate": str(record.get("date") or ""),
                    "date": str(record.get("date") or ""),
                    "closingTransactionId": record.get("id"),
                    "transactionId": record.get("id"),
                    "realizationOrder": _num(record.get("tradeOrder")),
                    "transactionIds": list(transaction_ids), "pnl": round2(total_pnl),
                    "buyShares": buy_shares, "buyAmount": round2(buy_amount),
                    "buyCost": round2(buy_cost),
                    "averageBuyPrice": round2(buy_amount / buy_shares if buy_shares else 0),
                    "eligible": record.get("incomeSyncEligible") is True,
                    "modified": record.get("modified") or record.get("createdAt") or "",
                }
                completed.append(cycle)
                if not has_v2_sale:
                    cycles.append(cycle)
                net = total_pnl = 0.0
                start_date = ""
                transaction_ids = []
                has_v2_sale = False
                buy_shares = buy_amount = buy_cost = 0.0
    return cycles


def realized_rows(records):
    """Legacy cycles plus v2 events, equivalent to SPA ``stkRealizedRows``."""
    rows = derive_closed_cycles(records) + derive(records)
    rows.sort(key=lambda row: (
        str(row.get("date") or row.get("endDate") or ""),
        _num(row.get("realizationOrder")),
        str(row.get("transactionId") or row.get("closingTransactionId") or ""),
    ))
    return rows


def derive_holdings(records, as_of=None):
    """Open positions from the same moving-average model.

    ``as_of`` (``YYYY-MM-DD``) optionally restricts to trades on/before that
    date, e.g. to get holdings as of a year end.
    """
    holdings = []
    for (code, account), rows in _group_by_code_account(records):
        if as_of:
            rows = [r for r in rows if str((r or {}).get("date") or "") <= as_of]
        held_shares = 0.0
        held_cost = 0.0
        position_start = ""
        for record in sort_trades(rows):
            shares = _num(record.get("shares"))
            total = cash_event_total(record) if shares == 0 else _num(record.get("total"))
            if shares < 0:
                if held_shares < 0.5:
                    position_start = str(record.get("date") or "")
                held_shares += -shares
                held_cost += -total
                continue
            if shares > 0:
                average_cost = held_cost / held_shares if held_shares > 0 else 0.0
                cost_basis = average_cost * shares
                remaining = max(0.0, held_shares - shares)
                held_shares = remaining
                held_cost = 0.0 if held_shares < 0.5 else max(0.0, held_cost - cost_basis)
                if held_shares < 0.5:
                    position_start = ""
        if held_shares >= 0.5:
            holdings.append({
                "code": code, "account": account,
                "shares": held_shares,
                "costBasis": round2(held_cost),
                "averageCost": round2(held_cost / held_shares if held_shares > 0 else 0.0),
                "startDate": position_start,
            })
    holdings.sort(key=lambda h: (h["code"], h["account"]))
    return holdings
