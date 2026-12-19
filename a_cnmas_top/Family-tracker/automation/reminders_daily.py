#!/usr/bin/env python3
"""Daily life-reminder digest: reads reminders.json from the shared extra
folder, computes the next occurrence (solar or lunar), and sends due items to
Enterprise WeChat and/or per-item email recipients.

The file is written by the SPA (More -> Life reminders). This job is the only
writer of reminders-sent.json, which provides idempotency per channel.

Environment (GitHub Secrets):
  ONEDRIVE_CLIENT_ID, ONEDRIVE_REFRESH_TOKEN_ENC, TOKEN_ENC_KEY
  QY_WECHAT_API_KEY
  STOCK_MAIL_FROM, STOCK_MAIL_SMTP_PASSWORD
Optional:
  REMINDER_SMTP_HOST (default smtp.exmail.qq.com)
  REMINDER_SMTP_PORT (default 465)
"""

import argparse
import calendar
import datetime as dt
import html
import json
import os
import re
import smtplib
import sys
from email.message import EmailMessage
from email.utils import formataddr
from zoneinfo import ZoneInfo

from lunardate import LunarDate

BEIJING = ZoneInfo("Asia/Shanghai")
REMINDERS_FILE = "reminders.json"
SENT_FILE = "reminders-sent.json"
OTHER_TRACKER_FOLDER_SHARE_URL = (
    "https://1drv.ms/f/c/7f804b34b24d36bb/"
    "IgCbS1q24rUkSajMLkNxkDtLAcWbFicegxxe-3yOfzGATqc"
)
DEFAULT_ADVANCE_DAYS = [7, 1, 0]
WECOM_MAX_BYTES = 4096
IMPORTANT_DATE_KEY_PREFIX = "important-countdown-v1"
SPECIAL_DATES = (dt.date(2027, 4, 30), dt.date(2028, 4, 30), dt.date(2029, 4, 30))
MONTH_NAMES = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊"]
DAY_NAMES = [
    "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
    "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
    "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
]


def today_beijing():
    return dt.datetime.now(BEIJING).date()


def parse_ymd(value):
    try:
        return dt.date.fromisoformat(str(value or "").strip()[:10])
    except ValueError:
        return None


def clamp_date(year, month, day):
    last = calendar.monthrange(year, month)[1]
    return dt.date(year, month, max(1, min(day, last)))


def add_months_clamped(anchor, months):
    total = anchor.year * 12 + (anchor.month - 1) + months
    year = total // 12
    month = total % 12 + 1
    return clamp_date(year, month, anchor.day)


def normalize_repeat(value):
    value = str(value or "").strip()
    if value in ("once", "yearly", "monthly", "weekly", "everyNDays", "everyNMonths"):
        return value
    return "once"


def _int(value, fallback):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return fallback


def next_solar_occurrence(record, today):
    anchor = parse_ymd(record.get("date"))
    if not anchor:
        return None
    repeat = normalize_repeat(record.get("repeat"))
    if anchor > today:
        return anchor
    if repeat == "yearly":
        for year in range(today.year, today.year + 9):
            cand = clamp_date(year, anchor.month, anchor.day)
            if cand >= today:
                return cand
        return clamp_date(today.year + 8, anchor.month, anchor.day)
    if repeat == "monthly":
        year, month = today.year, today.month
        for _ in range(600):
            cand = clamp_date(year, month, anchor.day)
            if cand >= today:
                return cand
            month += 1
            if month > 12:
                month = 1
                year += 1
        return clamp_date(year, month, anchor.day)
    if repeat == "weekly":
        diff = (anchor.weekday() - today.weekday()) % 7
        return today + dt.timedelta(days=diff)
    if repeat == "everyNDays":
        step = max(1, _int(record.get("repeatN"), 1))
        diff = (today - anchor).days
        if diff <= 0:
            return anchor
        k = (diff + step - 1) // step
        return anchor + dt.timedelta(days=k * step)
    if repeat == "everyNMonths":
        step = max(1, _int(record.get("repeatN"), 1))
        diff_months = (today.year - anchor.year) * 12 + (today.month - anchor.month)
        k = max(0, diff_months // step)
        for _ in range(1200):
            cand = add_months_clamped(anchor, k * step)
            if cand >= today:
                return cand
            k += 1
        return add_months_clamped(anchor, k * step)
    return anchor


def solar_to_lunar(value):
    try:
        lunar = LunarDate.fromSolarDate(value.year, value.month, value.day)
        return {
            "year": lunar.year,
            "month": lunar.month,
            "day": lunar.day,
            "isLeap": bool(lunar.isLeapMonth),
        }
    except (ValueError, AttributeError):
        return None


def lunar_to_solar(year, month, day, is_leap):
    year = _int(year, None)
    month = _int(month, None)
    day = _int(day, None)
    if year is None or month is None or day is None:
        return None
    if month < 1 or month > 12 or day < 1 or day > 30:
        return None
    leap = bool(is_leap)
    try:
        if leap and LunarDate.leapMonthForYear(year) != month:
            leap = False
    except ValueError:
        return None
    for candidate_day in range(min(day, 30), 0, -1):
        try:
            return LunarDate(year, month, candidate_day, leap).toSolarDate()
        except ValueError:
            continue
    return None


def lunar_label(record):
    month = max(1, min(12, _int(record.get("lunarMonth"), 1)))
    day = max(1, min(30, _int(record.get("lunarDay"), 1)))
    prefix = "闰" if record.get("lunarLeap") else ""
    return "农历%s%s月%s" % (prefix, MONTH_NAMES[month - 1], DAY_NAMES[day - 1])


def next_lunar_occurrence(record, today):
    month = _int(record.get("lunarMonth"), None)
    day = _int(record.get("lunarDay"), None)
    if month is None or day is None or month < 1 or month > 12 or day < 1 or day > 30:
        return None
    today_lunar = solar_to_lunar(today)
    start_year = today_lunar["year"] if today_lunar else today.year
    repeat = normalize_repeat(record.get("repeat"))

    def make(year):
        return lunar_to_solar(year, month, day, record.get("lunarLeap"))

    if repeat == "once":
        year = _int(record.get("lunarYear"), start_year)
        return make(year)

    for year in range(start_year, start_year + 4):
        cand = make(year)
        if cand and cand >= today:
            return cand
    return None


def next_occurrence(record, today):
    calendar_name = "lunar" if record.get("calendar") == "lunar" else "solar"
    date = next_lunar_occurrence(record, today) if calendar_name == "lunar" else next_solar_occurrence(record, today)
    if not date:
        return None
    repeat = normalize_repeat(record.get("repeat"))
    expire = parse_ymd(record.get("expireDate"))
    expired = bool(expire and date > expire)
    label = lunar_label(record) if calendar_name == "lunar" else (
        "公历 %s" % date.isoformat() if repeat == "once" else "公历 %s" % date.isoformat()[5:]
    )
    return {
        "date": date,
        "occurrence": date.isoformat(),
        "days_until": (date - today).days,
        "calendar": calendar_name,
        "repeat": repeat,
        "label": label,
        "expired": expired,
    }


def format_countdown(days):
    if days == 0:
        return "今天"
    if days == 1:
        return "明天"
    if days > 1:
        return "还有 %d 天" % days
    return "已过期 %d 天" % (-days)


def format_weeks_days(days):
    """Format a non-negative countdown in natural weeks and days."""
    if days <= 0:
        return "今天"
    weeks, remainder = divmod(days, 7)
    if not weeks:
        return "剩 %d 天" % remainder
    if not remainder:
        return "剩 %d 周" % weeks
    return "剩 %d 周 %d 天" % (weeks, remainder)


def qingming_date(year):
    """Return Qingming using the standard 20th/21st-century solar-term formula.

    The formula is defined for 1900-2099. Qingming falls in Beijing on the
    integer day produced by [last two year digits * 0.2422 + C] - leap years.
    """
    if year < 1900 or year > 2099:
        raise ValueError("Qingming formula supports years 1900-2099")
    short_year = year % 100
    constant = 5.59 if year < 2000 else 4.81
    day = int(short_year * 0.2422 + constant) - int(short_year / 4)
    return dt.date(year, 4, day)


def holiday_dates(year):
    holidays = [
        ("元旦", dt.date(year, 1, 1)),
        ("春节（正月初一）", lunar_to_solar(year, 1, 1, False)),
        ("清明节（清明节气日）", qingming_date(year)),
        ("劳动节", dt.date(year, 5, 1)),
        ("端午节（农历五月初五）", lunar_to_solar(year, 5, 5, False)),
        ("中秋节（农历八月十五）", lunar_to_solar(year, 8, 15, False)),
        ("国庆节", dt.date(year, 10, 1)),
    ]
    return [(name, date) for name, date in holidays if date]


def important_dates(today):
    """Return the next nominal holiday and unexpired fixed important dates."""
    upcoming = []
    for year in range(today.year, min(2099, today.year + 1) + 1):
        for name, date in holiday_dates(year):
            if date >= today:
                upcoming.append((date, name))
    next_date = min((date for date, _ in upcoming), default=None)
    names = [name for date, name in upcoming if date == next_date]
    holidays = [(next_date, names)] if next_date else []
    special = [date for date in SPECIAL_DATES if date >= today]
    return holidays, special


def important_countdown_key(today):
    return "%s|%s|wecom" % (IMPORTANT_DATE_KEY_PREFIX, today.isoformat())


def should_send_important_countdown(today):
    return today.weekday() == 5


def build_important_block(today):
    holidays, special = important_dates(today)
    lines = ["### 重要日期摘要 · %s" % today.isoformat(), ""]
    for date, names in holidays:
        lines.append("#### 下一个法定节假日 %s" % "、".join(names))
        lines.append("- %s %s" % (date.isoformat(), format_weeks_days((date - today).days)))
    lines.extend(["", "#### 固定重要日期"])
    if special:
        # Only the first fixed date still in effect is shown each time.
        date = special[0]
        lines.append("- %s · %s" % (date.isoformat(), format_weeks_days((date - today).days)))
    else:
        lines.append("- 无尚未过期日期")
    return "\n".join(lines)


def parse_advance_days(value):
    if value is None:
        return list(DEFAULT_ADVANCE_DAYS)
    if isinstance(value, (list, tuple)):
        raw = list(value)
    elif isinstance(value, (int, float)):
        raw = [value]
    else:
        raw = [p for p in str(value).replace("，", ",").replace("、", ",").replace(" ", ",").split(",") if p.strip()]
    out = []
    for item in raw:
        try:
            n = int(float(item))
        except (TypeError, ValueError):
            continue
        if 0 <= n <= 3650 and n not in out:
            out.append(n)
    out.sort(reverse=True)
    return out or list(DEFAULT_ADVANCE_DAYS)


def valid_email(value):
    return bool(re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", str(value or "").strip()))


def mask_email(value):
    local, _, domain = str(value or "").partition("@")
    if not domain:
        return "***"
    return (local[:2] + "***@" + domain) if local else "***@" + domain


def category_label(value):
    return {
        "birthday": "生日",
        "anniversary": "纪念日",
        "document": "证件到期",
        "insurance": "保险",
        "vehicle": "车辆",
        "bill": "账单",
        "subscription": "订阅续费",
        "medical": "医疗",
        "trip": "旅行",
        "exam": "考试",
        "other": "其他",
    }.get(value, value or "其他")


def due_entries(records, today, sent):
    """Return channel-specific due entries that have not been sent yet.

    The current milestone is the smallest configured offset that is still
    ahead of (or equal to) the due date. This sends a late reminder once if a
    run was missed, without spamming every older offset on the same day.
    """
    sent_map = sent.get("sent", {}) if isinstance(sent, dict) else {}
    out = []
    for record in records or []:
        if record.get("done"):
            continue
        nxt = next_occurrence(record, today)
        if not nxt or nxt["days_until"] < 0 or nxt.get("expired"):
            continue
        offsets = sorted(parse_advance_days(record.get("advanceDays")))
        milestone = next((offset for offset in offsets if nxt["days_until"] <= offset), None)
        if milestone is None:
            continue
        base = "%s|%s|%d" % (record.get("id", ""), nxt["occurrence"], milestone)
        if record.get("wecom"):
            key = base + "|wecom"
            if key not in sent_map:
                out.append({"record": record, "next": nxt, "channel": "wecom", "key": key})
        for email in record.get("emailTo") or []:
            email = str(email or "").strip()
            if not valid_email(email):
                continue
            key = base + "|email|" + email.lower()
            if key not in sent_map:
                out.append({"record": record, "next": nxt, "channel": "email", "email": email, "key": key})
    return out


def item_title(record):
    return str(record.get("title") or "(未命名提醒)")


def item_line(record, nxt):
    bits = [item_title(record), category_label(record.get("category")), nxt["date"].isoformat(), format_countdown(nxt["days_until"])]
    if nxt["calendar"] == "lunar":
        bits.append(lunar_label(record))
    line = " · ".join(bits)
    note = str(record.get("note") or "").strip()
    if note:
        line += "\n  " + note
    return line


def wecom_item_line(record, nxt):
    return item_line(record, nxt).replace("还有 ", "剩 ")


def pack_wecom_message(entries, today, include_important=True, max_bytes=WECOM_MAX_BYTES):
    """Build one message without splitting ordinary reminder items."""
    sections = []
    if include_important:
        sections.append(build_important_block(today))
    ordinary_header = "### 生活提醒 · %s" % today.isoformat()
    included = []
    for entry in entries:
        item = "- " + wecom_item_line(entry["record"], entry["next"])
        candidate_sections = sections + [ordinary_header + "\n\n" + "\n".join(
            ["- " + wecom_item_line(e["record"], e["next"]) for e in included] + [item]
        )]
        if len("\n\n".join(candidate_sections).encode("utf-8")) <= max_bytes:
            included.append(entry)
    if included:
        sections.append(ordinary_header + "\n\n" + "\n".join(
            "- " + wecom_item_line(entry["record"], entry["next"]) for entry in included
        ))
    content = "\n\n".join(sections)
    if len(content.encode("utf-8")) > max_bytes:
        raise ValueError("fixed WeCom summary exceeds %d UTF-8 bytes" % max_bytes)
    return content, included


def build_wecom_message(entries, today, include_important=True):
    return pack_wecom_message(entries, today, include_important)[0]


def build_email(entries, today):
    subject = "生活提醒 · %s（%d 项）" % (today.isoformat(), len(entries))
    text_lines = ["生活提醒 · %s" % today.isoformat(), ""]
    rows = []
    for entry in entries:
        record = entry["record"]
        nxt = entry["next"]
        text_lines.append("- " + item_line(record, nxt))
        note = str(record.get("note") or "").strip()
        rows.append(
            "<tr><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>" % (
                html.escape(nxt["date"].isoformat()),
                html.escape(format_countdown(nxt["days_until"])),
                html.escape(item_title(record)),
                html.escape(category_label(record.get("category"))),
                html.escape(note),
            )
        )
    text = "\n".join(text_lines)
    html_body = (
        "<div style='font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif'>"
        "<h2>生活提醒 · %s</h2>"
        "<table cellspacing='0' cellpadding='8' style='border-collapse:collapse;border:1px solid #ddd'>"
        "<thead><tr style='background:#f5f5f5'><th>日期</th><th>倒计时</th><th>标题</th><th>分类</th><th>备注</th></tr></thead>"
        "<tbody>%s</tbody></table></div>"
    ) % (html.escape(today.isoformat()), "".join(rows))
    return subject, text, html_body


def group_email_entries(entries):
    groups = {}
    for entry in entries:
        groups.setdefault(entry["email"], []).append(entry)
    return groups


def smtp_settings():
    return (
        os.environ.get("REMINDER_SMTP_HOST", "smtp.exmail.qq.com").strip() or "smtp.exmail.qq.com",
        _int(os.environ.get("REMINDER_SMTP_PORT", "465"), 465),
        os.environ.get("STOCK_MAIL_FROM", "").strip(),
        os.environ.get("STOCK_MAIL_SMTP_PASSWORD", "").strip(),
    )


def send_email(to_addr, subject, text, html_body):
    host, port, user, password = smtp_settings()
    if not user or not password:
        raise RuntimeError("STOCK_MAIL_FROM / STOCK_MAIL_SMTP_PASSWORD are not configured")
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = formataddr(("生活提醒", user))
    msg["To"] = to_addr
    msg.set_content(text)
    msg.add_alternative(html_body, subtype="html")
    with smtplib.SMTP_SSL(host, port, timeout=30) as smtp:
        smtp.login(user, password)
        smtp.send_message(msg)


def send_wecom(content):
    import requests

    key = os.environ.get("QY_WECHAT_API_KEY", "").strip()
    if not key:
        raise RuntimeError("QY_WECHAT_API_KEY is not configured")
    if len(content.encode("utf-8")) > WECOM_MAX_BYTES:
        raise ValueError("WeCom markdown exceeds %d UTF-8 bytes" % WECOM_MAX_BYTES)
    response = requests.post(
        "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=" + key,
        json={"msgtype": "markdown", "markdown": {"content": content}},
        timeout=20,
    )
    response.raise_for_status()
    data = response.json()
    if data.get("errcode") != 0:
        raise RuntimeError("WeCom error: %s" % data)


def authenticate():
    from cryptography.fernet import Fernet
    import summarize

    client_id = os.environ.get("ONEDRIVE_CLIENT_ID", "").strip()
    key = os.environ.get("TOKEN_ENC_KEY", "").strip()
    if not client_id or not key:
        raise RuntimeError("ONEDRIVE_CLIENT_ID and TOKEN_ENC_KEY are required")
    fernet = Fernet(key)
    refresh_token = summarize.load_refresh_token(fernet)
    access_token, new_token = summarize.redeem(client_id, refresh_token)
    if new_token and new_token != refresh_token:
        summarize.save_refresh_token(fernet, new_token)
    folder = summarize.resolve_folder(access_token, OTHER_TRACKER_FOLDER_SHARE_URL)
    return access_token, folder, summarize


def put_json(token, folder, name, data):
    import requests

    body = json.dumps(data, ensure_ascii=False, indent=2)
    response = requests.put(
        "%s:/%s:/content" % (folder, name),
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json; charset=utf-8",
        },
        data=body.encode("utf-8"),
        timeout=60,
    )
    if not response.ok:
        raise RuntimeError("upload failed (%s): %s %s" % (name, response.status_code, response.text))


def load_sent(token, folder, summarize):
    text = summarize.get_text(token, folder, SENT_FILE)
    if not text:
        return {"sent": {}}
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return {"sent": {}}
    if not isinstance(data, dict) or not isinstance(data.get("sent"), dict):
        return {"sent": {}}
    return data


FIXED_DATES_EXHAUSTED_KEY = "fixed-dates-exhausted-v1|email|stock-mail-to"


def fixed_dates_exhausted(today):
    """True once every fixed important date (including the last) has passed."""
    return bool(SPECIAL_DATES) and today > max(SPECIAL_DATES)


def admin_notify_email():
    return os.environ.get("STOCK_MAIL_TO", "").strip()


def build_fixed_dates_exhausted_email(today):
    dates = "、".join(d.isoformat() for d in SPECIAL_DATES)
    subject = "生活提醒：固定重要日期已全部到期"
    text = (
        "固定重要日期提醒已全部到期。\n\n"
        "固定日期：%s\n"
        "自 %s 起，每周六的企业微信重要日期摘要不再包含固定重要日期。\n"
        "请前往 Family Tracker 网页（更多 → 生活提醒 → 重要日期倒计时）更新固定日期配置。\n"
    ) % (dates, today.isoformat())
    html_body = (
        "<div style='font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif'>"
        "<h2>固定重要日期已全部到期</h2>"
        "<p>固定日期：%s</p>"
        "<p>自 %s 起，每周六的企业微信重要日期摘要不再包含固定重要日期。</p>"
        "<p>请前往 Family Tracker 网页（更多 → 生活提醒 → 重要日期倒计时）更新固定日期配置。</p>"
        "</div>"
    ) % (html.escape(dates), html.escape(today.isoformat()))
    return subject, text, html_body


def prune_sent(sent, today):
    cutoff = (today - dt.timedelta(days=400)).isoformat()
    sent["sent"] = {
        key: value for key, value in (sent.get("sent") or {}).items()
        if str(value)[:10] >= cutoff
    }


def mark_sent(sent, entries, now_iso):
    for entry in entries:
        sent["sent"][entry["key"]] = now_iso


def run(args):
    if args.test_email:
        subject = "生活提醒测试"
        text = "这是一封来自 Family Tracker 的生活提醒测试邮件。"
        html_body = "<p>这是一封来自 <b>Family Tracker</b> 的生活提醒测试邮件。</p>"
        send_email(args.test_email, subject, text, html_body)
        print("Test email sent to %s." % mask_email(args.test_email))
        return 0

    today = parse_ymd(args.today) if args.today else today_beijing()
    if not today:
        raise RuntimeError("invalid --today; expected YYYY-MM-DD")

    token, folder, summarize = authenticate()
    if getattr(args, "resend_important_only", False):
        content = build_important_block(today)
        if args.dry_run:
            print("\n--- WeCom important-date resend ---\n" + content)
        else:
            send_wecom(content)
            print("WeCom important-date summary resent; idempotency log unchanged.")
        return 0

    text = summarize.get_text(token, folder, REMINDERS_FILE)
    data = json.loads(text) if text else {}
    records = data.get("records", []) if isinstance(data, dict) else []
    sent = load_sent(token, folder, summarize)
    entries = due_entries(records, today, sent)
    fixed_key = important_countdown_key(today)
    sent_map = sent.get("sent", {})
    include_important = (
        should_send_important_countdown(today)
        and fixed_key not in sent_map
    )
    admin_to = admin_notify_email()
    need_exhausted_notice = (
        include_important and fixed_dates_exhausted(today)
        and FIXED_DATES_EXHAUSTED_KEY not in sent_map
    )
    if not entries and not include_important:
        print("No reminders due on %s." % today.isoformat())
        return 0

    wecom_due = len([e for e in entries if e["channel"] == "wecom"])
    email_due = len(entries) - wecom_due
    print("Due: %d WeCom, %d email." % (wecom_due, email_due))

    if args.dry_run:
        wecom_entries = [e for e in entries if e["channel"] == "wecom"]
        if include_important or wecom_entries:
            content, included = pack_wecom_message(wecom_entries, today, include_important)
            print("DRY RUN WeCom: %d item(s), %d bytes." % (
                len(included), len(content.encode("utf-8"))))
            if len(included) < len(wecom_entries):
                print("%d WeCom item(s) omitted by the byte limit." % (len(wecom_entries) - len(included)))
        for _email, group in group_email_entries([e for e in entries if e["channel"] == "email"]).items():
            print("DRY RUN email: %d item(s)." % len(group))
        if need_exhausted_notice:
            if admin_to:
                subject, body, _html = build_fixed_dates_exhausted_email(today)
                print("DRY RUN fixed-dates-exhausted email to %s: %s" % (mask_email(admin_to), subject))
            else:
                print("WARN: STOCK_MAIL_TO not set; fixed-dates-exhausted notice skipped.")
        return 0

    errors = []
    now_iso = dt.datetime.now(BEIJING).isoformat(timespec="seconds")
    wecom_entries = [e for e in entries if e["channel"] == "wecom"]
    if include_important or wecom_entries:
        try:
            content, included = pack_wecom_message(wecom_entries, today, include_important)
            wecom_ok = False
            if content:
                send_wecom(content)
                wecom_ok = True
                mark_sent(sent, included, now_iso)
                if include_important:
                    sent["sent"][fixed_key] = now_iso
            if wecom_ok and need_exhausted_notice:
                if admin_to:
                    try:
                        ex_subject, ex_text, ex_html = build_fixed_dates_exhausted_email(today)
                        send_email(admin_to, ex_subject, ex_text, ex_html)
                        sent["sent"][FIXED_DATES_EXHAUSTED_KEY] = now_iso
                        print("Fixed-dates-exhausted notice emailed to %s." % mask_email(admin_to))
                    except Exception as exc:  # noqa: BLE001 - retry next Saturday
                        errors.append("Admin email: %s" % type(exc).__name__)
                        print("WARN: fixed-dates-exhausted email failed (%s)." % type(exc).__name__)
                else:
                    print("WARN: STOCK_MAIL_TO not set; fixed-dates-exhausted notice skipped.")
            omitted = len(wecom_entries) - len(included)
            print("WeCom sent (%d reminder items%s)." % (
                len(included), ", %d omitted by byte limit" % omitted if omitted else ""
            ))
        except Exception as exc:  # noqa: BLE001 - keep email delivery alive
            errors.append("WeCom: %s" % type(exc).__name__)
            print("WARN: WeCom delivery failed (%s)." % type(exc).__name__)

    email_groups = group_email_entries([e for e in entries if e["channel"] == "email"])
    for email, group in email_groups.items():
        try:
            subject, body, html_body = build_email(group, today)
            send_email(email, subject, body, html_body)
            mark_sent(sent, group, now_iso)
            print("Email sent to %s (%d items)." % (mask_email(email), len(group)))
        except Exception as exc:  # noqa: BLE001
            errors.append("Email %s: %s" % (mask_email(email), type(exc).__name__))
            print("WARN: email to %s failed (%s)." % (mask_email(email), type(exc).__name__))

    prune_sent(sent, today)
    put_json(token, folder, SENT_FILE, sent)
    if errors:
        print("ERROR: some reminder deliveries failed:")
        for error in errors:
            print(" - " + error)
        return 1
    return 0


def main():
    parser = argparse.ArgumentParser(description="Send due life reminders by email and WeCom.")
    parser.add_argument("--dry-run", action="store_true", help="print messages without sending")
    parser.add_argument("--today", help="override today's date (YYYY-MM-DD), for testing")
    parser.add_argument("--test-email", help="send a test email to this address and exit")
    parser.add_argument(
        "--resend-important-only",
        action="store_true",
        help="resend only the important-date WeCom summary without updating idempotency",
    )
    args = parser.parse_args()
    try:
        return run(args)
    except Exception as exc:  # noqa: BLE001
        print("ERROR: %s" % exc)
        return 1


if __name__ == "__main__":
    sys.exit(main())
