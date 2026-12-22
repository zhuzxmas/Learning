#!/usr/bin/env python3
"""Watch the Microsoft 365 Developer Program eligibility page for updates that
would let ordinary developers join and request an E5 developer sandbox.

Daily GitHub Actions run:
  * fetch the English program page and its FAQ page
  * extract a plain-text fingerprint (paragraphs + eligibility table rows)
  * compare it with the previously stored fingerprint in OneDrive
  * email via the existing Tencent enterprise SMTP helper when the content
    changes or when the page newly indicates an open/individual eligibility path

Env / secrets:
  STOCK_MAIL_FROM / STOCK_MAIL_TO / STOCK_MAIL_SMTP_PASSWORD
  ONEDRIVE_CLIENT_ID / TOKEN_ENC_KEY / ONEDRIVE_REFRESH_TOKEN_ENC
  ONEDRIVE_RT_READONLY='1'   (never rotate the shared token from this job)
  MS365_DEV_PROGRAM_DRY_RUN='1'  optional: print the decision without mail/OneDrive
"""

import datetime
import html
import json
import os
import re
import sys
import urllib.request

import onedrive_personal as op
from send_chip_ranking_mail import send_mail

PAGES = {
    "program": "https://learn.microsoft.com/en-us/office/developer-program/microsoft-365-developer-program",
    "faq": "https://learn.microsoft.com/en-us/office/developer-program/microsoft-365-developer-program-faq",
}
# Drive-root relative: independent of ONEDRIVE_APP_ROOT / OneDrivePersonal.APP_ROOT.
STATE_PATH = "Apps/OtherTracker/ms365-developer-program-watch.json"
# Old paths written before the state moved from StockBatchTracker's APP_ROOT.
LEGACY_PATHS = [
    "Apps/StockBatchTracker/ms365-developer-program-watch.json",
    "Apps/StockBatchTracker/Apps/OtherTracker/ms365-developer-program-watch.json",
]
OPEN_PATTERNS = [
    r"\ball (?:microsoft 365 )?developers\b",
    r"\bindividual developers? (?:can|may|are eligible|qualify|who|do not need|don't need)\b",
    r"\banyone (?:can|may) (?:join|sign up|register)\b",
    r"\bno (?:subscription|partner|visual studio) (?:is )?required\b",
    r"\bopen to (?:all|everyone|any)\b",
    r"\bpersonal (?:microsoft )?account\b",
    r"\bwithout (?:a |an )?(?:visual studio|partner|enterprise|corporate)\b",
]
RESTRICTIVE_PATTERNS = [
    r"visual studio (?:professional|enterprise|standard)? ?subscri",
    r"isv success",
    r"ai cloud partner",
    r"maicpp",
    r"premier or unified support",
    r"not offered in .*government",
]


def beijing_now():
    return datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=8)


def fetch(url):
    req = urllib.request.Request(url, headers={
        "User-Agent": "Mozilla/5.0 (compatible; MS365DevProgramWatch/1.0)",
        "Accept": "text/html,application/xhtml+xml",
    })
    with urllib.request.urlopen(req, timeout=40) as resp:
        return resp.read().decode("utf-8", errors="replace")


def strip_tags(value):
    value = re.sub(r"<script[\s\S]*?</script>", " ", value, flags=re.I)
    value = re.sub(r"<style[\s\S]*?</style>", " ", value, flags=re.I)
    value = re.sub(r"<[^>]+>", " ", value)
    value = html.unescape(value)
    return re.sub(r"\s+", " ", value).strip()


def extract_text(page_html):
    main = page_html
    match = re.search(r"<main[\s\S]*?</main>", page_html, flags=re.I)
    if match:
        main = match.group(0)
    # Keep eligibility table rows readable and drop navigation/feedback noise.
    rows = []
    for table in re.findall(r"<table[\s\S]*?</table>", main, flags=re.I):
        for tr in re.findall(r"<tr[\s\S]*?</tr>", table, flags=re.I):
            cells = [strip_tags(td) for td in re.findall(r"<t[dh][^>]*>[\s\S]*?</t[dh]>", tr, flags=re.I)]
            cells = [c for c in cells if c]
            if cells:
                rows.append(" | ".join(cells))
    body = strip_tags(main)
    headings = [strip_tags(h) for h in re.findall(r"<h[1-4][^>]*>[\s\S]*?</h[1-4]>", main, flags=re.I)]
    date = ""
    meta = re.search(r'<meta[^>]+name="ms\.date"[^>]+content="([^"]+)"', page_html, flags=re.I)
    if meta:
        date = meta.group(1)
    return {
        "text": body,
        "table_rows": rows,
        "headings": headings,
        "date": date,
    }


def looks_like_open_eligibility(text):
    """Return matching evidence for an open/individual registration path."""
    low = text.lower()
    hits = []
    for pattern in OPEN_PATTERNS:
        m = re.search(pattern, low, flags=re.I)
        if m:
            start = max(0, m.start() - 120)
            hits.append(low[start:m.end() + 120].strip())
    # If the current restricted rows disappear, that also suggests a general opening.
    has_restriction = any(re.search(p, low, flags=re.I) for p in RESTRICTIVE_PATTERNS)
    return hits, has_restriction


def build_summary(label, page, previous=None):
    url = PAGES[label]
    open_hits, has_restriction = looks_like_open_eligibility(page["text"])
    changed = previous is not None and previous != page["text"]
    previous_open = False
    if previous is not None:
        previous_open = bool(looks_like_open_eligibility(previous)[0])
    newly_open = bool(open_hits) and not previous_open
    result = {
        "label": label,
        "url": url,
        "date": page["date"],
        "changed": changed,
        "open_hits": open_hits,
        "has_restriction": has_restriction,
        "newly_open": newly_open,
        "content": page["text"],
        "headings": page["headings"],
        "table_rows": page["table_rows"],
    }
    return result


def build_html(results):
    now = beijing_now().strftime("%Y-%m-%d %H:%M:%S")
    rows = []
    for r in results:
        status = []
        if r["newly_open"]:
            status.append("可能已向普通开发者开放")
        if r["changed"]:
            status.append("页面内容有变化")
        if not status:
            status.append("仍为受限资格")
        hits = "".join("<li>%s</li>" % html.escape(h) for h in r["open_hits"]) or "<li>未发现开放关键词</li>"
        rows.append(
            "<h2>%s</h2>"
            "<p><a href=\"%s\">%s</a></p>"
            "<p><b>状态：</b>%s</p>"
            "<p><b>页面日期：</b>%s</p>"
            "<p><b>命中词句：</b></p><ul>%s</ul>"
            "<p><b>是否仍出现资格限制：</b>%s</p>"
            % (
                html.escape(r["label"]),
                html.escape(r["url"]),
                html.escape(r["url"]),
                html.escape("；".join(status)),
                html.escape(r["date"] or "未知"),
                hits,
                "是" if r["has_restriction"] else "否",
            )
        )
    return (
        "<html><body style=\"font-family:-apple-system,Segoe UI,Microsoft YaHei,sans-serif;line-height:1.6\">"
        "<h1>Microsoft 365 Developer Program 监控提醒</h1>"
        "<p>检查时间（北京时间）：%s</p>"
        "<p>仅当页面出现可能面向普通开发者开放的资格说明，或页面内容发生变化时发送本邮件。</p>"
        "%s</body></html>" % (html.escape(now), "".join(rows))
    )


def _root_item_url(root_path, suffix=""):
    return "%s/me/drive/root:/%s:%s" % (op.GRAPH, root_path.strip("/"), suffix)


def read_root_text(client, root_path):
    """Read a file by OneDrive-root-relative path (ignores APP_ROOT)."""
    r = client._request("GET", _root_item_url(root_path, "/content"))
    if r.status_code == 404:
        return None
    if not r.ok:
        raise RuntimeError("download failed (%s): %s" % (root_path, r.status_code))
    return r.content.decode("utf-8", errors="replace").lstrip("\ufeff")


def write_root_text(client, root_path, text):
    """Write a file by OneDrive-root-relative path (ignores APP_ROOT)."""
    client.upload_to_path(root_path, text.encode("utf-8"), "application/json; charset=utf-8")


def delete_root_path(client, root_path):
    """Delete a file by OneDrive-root-relative path; absent files are fine."""
    r = client._request("DELETE", _root_item_url(root_path))
    return r.status_code in (204, 404)


def load_state(client):
    for path in [STATE_PATH] + LEGACY_PATHS:
        try:
            raw = read_root_text(client, path)
        except Exception:
            raw = None
        if raw:
            data = op.loads_json(raw, {})
            if isinstance(data, dict) and data:
                return data
    return {}


def report_legacy(client):
    """Point out old files so they can be deleted manually; never auto-delete."""
    for path in LEGACY_PATHS:
        try:
            if read_root_text(client, path) is not None:
                print("Old watch state still present (delete manually if desired): %s" % path)
        except Exception:
            pass


def save_state(client, data):
    text = json.dumps(data, ensure_ascii=False, indent=2)
    try:
        write_root_text(client, STATE_PATH, text)
        print("Saved watch state to OneDrive.")
        report_legacy(client)
    except Exception as exc:
        print("Warning: could not save watch state: %s" % type(exc).__name__)


def main():
    dry_run = os.environ.get("MS365_DEV_PROGRAM_DRY_RUN", "").strip().lower() in ("1", "true", "yes")
    state = {}
    client = None
    if not dry_run:
        try:
            client = op.OneDrivePersonal(rt_readonly=True)
            state = load_state(client)
        except Exception as exc:
            print("Warning: OneDrive state unavailable, using empty state: %s" % type(exc).__name__)
            state = {}

    results = []
    for label, url in PAGES.items():
        try:
            page_html = fetch(url)
            page = extract_text(page_html)
        except Exception as exc:
            print("Fetch failed for %s: %s" % (label, type(exc).__name__))
            continue
        previous = None
        if isinstance(state.get(label), dict):
            previous = state[label].get("content")
        results.append(build_summary(label, page, previous))

    if not results:
        print("No page could be fetched.")
        return 1

    should_mail = any(r["newly_open"] or r["changed"] for r in results)
    if dry_run:
        print(json.dumps([{k: v for k, v in r.items() if k != "content"} for r in results], ensure_ascii=False, indent=2))
        print("would_mail=%s" % should_mail)
        return 0

    new_state = dict(state)
    for r in results:
        new_state[r["label"]] = {
            "content": r["content"],
            "date": r["date"],
            "checked_at": beijing_now().isoformat(timespec="seconds"),
        }
    if client is not None:
        save_state(client, new_state)

    if not should_mail:
        print("No relevant change; no mail sent.")
        return 0

    sender = os.environ.get("STOCK_MAIL_FROM", "").strip()
    recipient = os.environ.get("STOCK_MAIL_TO", "").strip()
    if not sender or not recipient:
        print("STOCK_MAIL_FROM / STOCK_MAIL_TO not set; skipping mail.")
        return 1
    subject = "Microsoft 365 Developer Program 资格可能有更新"
    ok = send_mail(build_html(results), subject, sender, recipient)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
