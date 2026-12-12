#!/usr/bin/env python3
"""
Scheduled summarizer: reads the last N days of life-blog posts, forum activity,
travel records, AI-chat logs, and calendar events from personal OneDrive, asks
DeepSeek to write a combined Chinese Markdown summary, and writes it back to
the blog folder's summaries/ subfolder.

Auth (personal OneDrive, no PAT):
  - The rolling refresh token lives encrypted in  automation/rt.enc  (committed
    to the repo). We decrypt it with TOKEN_ENC_KEY (a GitHub Secret), redeem it
    for an access token + a NEW refresh token, then re-encrypt and overwrite
    rt.enc. The workflow commits the updated rt.enc back with GITHUB_TOKEN.
  - First run (no rt.enc) falls back to the ONEDRIVE_REFRESH_TOKEN Secret.

Required environment variables (from GitHub Secrets):
  ONEDRIVE_CLIENT_ID       Entra app (client) id
  TOKEN_ENC_KEY            Fernet key used to encrypt rt.enc
  ONEDRIVE_REFRESH_TOKEN   initial refresh token (first-run fallback)
  DEEPSEEK_API_KEY         DeepSeek API key
Optional:
  SUMMARY_DAYS             look-back window in days (default 14; also used for
                           the calendar look-back)
  CAL_NAME                 name of the calendar to read (default "Celine-Nathan";
                           empty string disables the calendar section)
  DEEPSEEK_MODEL           optional explicit override; otherwise OneDrive setting
  SUMMARY_END_BEIJING      fixed window end, "YYYY-MM-DD HH:MM" (manual reruns)
"""

import base64
import datetime as dt
import html
import imaplib
import json
import os
import re
import sys
import time
import requests
from cryptography.fernet import Fernet
from email import policy
from email.parser import BytesParser
from email.utils import getaddresses, parseaddr, parsedate_to_datetime
from zoneinfo import ZoneInfo

# ---- constants (public; mirror the SPA's config) --------------------------
AUTHORITY = "https://login.microsoftonline.com/consumers"
TOKEN_URL = AUTHORITY + "/oauth2/v2.0/token"
GRAPH = "https://graph.microsoft.com/v1.0"
SCOPES = "offline_access Files.ReadWrite.All User.Read Calendars.Read Mail.Read"

# The two OneDrive shared folders (same links the SPA uses).
BLOG_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgD_C9X6ML7pSIzB8ZAu2f_4AcwVLgqme1RgJDphTWTghrM"
CHAT_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgB5autcGzJOSKCznhJ1X0n3AVgMO_Xx2FjWRhpgk4vP1ag"
OTHER_TRACKER_FOLDER_SHARE_URL = "https://1drv.ms/f/c/7f804b34b24d36bb/IgCbS1q24rUkSajMLkNxkDtLAcWbFicegxxe-3yOfzGATqc"

# Podcast folder: set PODCAST_FOLDER_SHARE_URL to a share link, otherwise the
# summarizer falls back to the personal OneDrive path used by podcast_completed.py.
PODCAST_FOLDER_SHARE_URL = os.environ.get("PODCAST_FOLDER_SHARE_URL", "").strip()
PODCAST_DEFAULT_FOLDER_PATH = "/Apps/PodcastTracker"
PODCAST_DESCRIPTION_MAX_CHARS = 500
PODCAST_REVIEW_MAX_CHARS = 1200

DEEPSEEK_URL = "https://api.deepseek.com/chat/completions"

# Senders whose mail should not feed the digest (notifications / automation).
EMAIL_EXCLUDED_SENDERS = {
    "powerautomatenoreply@microsoft.com",
    "12306@rails.com.cn",
    "ccsvc@message.cmbchina.com",
}
# Subjects containing any of these keywords are skipped (e.g. automated reports).
EMAIL_EXCLUDED_SUBJECT_KEYWORDS = ("筹码排行", "选股详情")
EMAIL_MAX_CHARS = 1500
EMAIL_FOLDERS = (("inbox", "收件"), ("sentitems", "发件"))

# DeepSeek share links found inside mail: extract the shared conversation text
# so the digest can summarize it.
DEEPSEEK_SHARE_PATTERN = re.compile(
    r"https?://(?:[A-Za-z0-9-]+\.)*deepseek\.com/(?:share|a/chat/s|s)/[A-Za-z0-9_-]+",
    re.I)
def _env_int(name, default):
    try:
        return max(0, int(os.environ.get(name, "").strip() or default))
    except (TypeError, ValueError):
        return default


DEEPSEEK_SHARE_MAX_LINKS = _env_int("DEEPSEEK_SHARE_MAX_LINKS", 20)
DEEPSEEK_SHARE_MAX_CHARS = 6000
DEEPSEEK_SHARE_MAX_FETCHES = _env_int("DEEPSEEK_SHARE_MAX_FETCHES", 100)
DEEPSEEK_SHARE_HEADERS = {
    "User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                   "AppleWebKit/537.36 (KHTML, like Gecko) "
                   "Chrome/124.0 Safari/537.36"),
    "Accept": "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}
_SHARE_CACHE = {}
_SHARE_FETCH_COUNT = {"n": 0}
_SHARE_FETCH_LIMIT_WARNED = {"done": False}

# Emails skipped by the exclusion rules (counts only in public logs).
EXCLUDED_EMAILS = []

# Addresses that belong to the signed-in Outlook account (filled from Graph /me).
OWN_ADDRESSES = set()
# Self-addressed messages folded to the kept (sent) copy: for the run report.
SELF_MAIL_MERGED = []
CNMAS_DOMAIN = "cnmas.top"

# Run diagnostics collected across all sources for logs + GitHub Step Summary.
RUN_STATS = {}
SHARE_URLS_SEEN = []


def reset_run_stats():
    RUN_STATS.clear()
    SHARE_URLS_SEEN.clear()


def add_stat(key, amount=1):
    RUN_STATS[key] = RUN_STATS.get(key, 0) + amount


def stat(key, default=0):
    return RUN_STATS.get(key, default)


def github_output(name, value):
    path = os.environ.get("GITHUB_OUTPUT", "").strip()
    if not path:
        return
    with open(path, "a", encoding="utf-8") as handle:
        handle.write("%s=%s\n" % (name, str(value).replace("\r", " ").replace("\n", " ")))


LOG_EMAIL_META = os.environ.get("LOG_EMAIL_META", "").strip().lower() in ("1", "true", "yes")

HERE = os.path.dirname(os.path.abspath(__file__))
RT_ENC_PATH = os.path.join(HERE, "rt.enc")

SUMMARY_DAYS = int(os.environ.get("SUMMARY_DAYS", "14"))
CAL_NAME = os.environ.get("CAL_NAME", "Celine-Nathan").strip()
DEFAULT_DEEPSEEK_MODEL = "deepseek-v4-flash"
DEEPSEEK_MODEL = os.environ.get("DEEPSEEK_MODEL", "").strip()
BEIJING = ZoneInfo("Asia/Shanghai")

SYSTEM_PROMPT = (
    "你是一位贴心的生活记录助手。以下是我最近 {days} 天的生活博客正文、贴吧主题与回复、"
    "旅行记录、AI 对话记录、Outlook 邮件（收件箱与已发送）、听完的播客（含节目信息、简介与我的评价），"
    "以及同一时期日历里已经发生的日程记录。"
    "请用中文输出一份 Markdown 摘要，包含：\n"
    "1. 本期概览（4-5 句，覆盖本期涉及的主要主题）\n"
    "2. 本期要点：把博客和贴吧里发生的事、讨论、心情、值得记住的瞬间，旅行记录中的地点与同行人，"
    "AI 对话里我关心的问题、结论、建议，邮件与播客里值得留意的信息，"
    "以及日历里记录的活动与安排，全部融合在一起，"
    "按时间/主题梳理成一条连贯的脉络，串成一个整体（不要按数据来源分栏）\n"
    "3. 待办 / 后续：从中抽取尚未完成或需要跟进的事项\n"
    "4. 一句话总结与鼓励\n"
    "不要编造未提供的信息；正文可能含 Markdown 图片、音频和视频语法，忽略这些媒体。"
)


def fail(msg, code=1):
    print("ERROR:", msg)
    sys.exit(code)


# ---- auth -----------------------------------------------------------------
def load_refresh_token(fernet):
    if os.path.exists(RT_ENC_PATH):
        try:
            with open(RT_ENC_PATH, "rb") as fh:
                return fernet.decrypt(fh.read()).decode("utf-8")
        except Exception as e:
            print("WARN: could not decrypt rt.enc (%s); falling back to secret." % e)
    rt = os.environ.get("ONEDRIVE_REFRESH_TOKEN", "").strip()
    if not rt:
        fail("No rt.enc and no ONEDRIVE_REFRESH_TOKEN secret — cannot authenticate.")
    return rt


def save_refresh_token(fernet, refresh_token):
    with open(RT_ENC_PATH, "wb") as fh:
        fh.write(fernet.encrypt(refresh_token.encode("utf-8")))


def redeem(client_id, refresh_token):
    r = requests.post(TOKEN_URL, data={
        "grant_type": "refresh_token",
        "client_id": client_id,
        "refresh_token": refresh_token,
        "scope": SCOPES,
    })
    if not r.ok:
        fail("token refresh failed: %s %s" % (r.status_code, r.text))
    d = r.json()
    return d["access_token"], d.get("refresh_token", refresh_token)


# ---- Graph helpers --------------------------------------------------------
def encode_share_url(u):
    b64 = base64.b64encode(u.encode("utf-8")).decode("ascii")
    return "u!" + b64.rstrip("=").replace("/", "_").replace("+", "-")


def resolve_folder(token, share_url):
    sid = encode_share_url(share_url)
    r = requests.get(
        "%s/shares/%s/driveItem?$select=id,parentReference" % (GRAPH, sid),
        headers={"Authorization": "Bearer " + token},
    )
    if not r.ok:
        fail("cannot access shared folder: %s %s" % (r.status_code, r.text))
    item = r.json()
    drive_id = item["parentReference"]["driveId"]
    return "%s/drives/%s/items/%s" % (GRAPH, drive_id, item["id"])


TRANSIENT_HTTP_STATUS = (429, 500, 502, 503, 504)


def _get_with_retry(url, headers, timeout=60, attempts=4):
    """GET with backoff retries for transient Graph/OneDrive failures."""
    last_error = None
    response = None
    for attempt in range(attempts):
        try:
            response = requests.get(url, headers=headers, timeout=timeout)
        except requests.RequestException as exc:
            last_error = exc
        else:
            if response.status_code not in TRANSIENT_HTTP_STATUS:
                return response
            last_error = "HTTP %s" % response.status_code
        if attempt < attempts - 1:
            time.sleep(1.5 * (attempt + 1))
    if response is not None:
        return response
    raise requests.RequestException(last_error or "request failed")


def list_children(token, drive_base, subpath):
    """List children of drive_base/subpath, following pagination."""
    url = "%s:/%s:/children?$select=name,lastModifiedDateTime,file&$top=200" % (
        drive_base, subpath)
    out = []
    headers = {"Authorization": "Bearer " + token}
    while url:
        r = _get_with_retry(url, headers)
        if r.status_code == 404:
            return []  # subfolder doesn't exist yet
        if not r.ok:
            fail("list children failed (%s): %s %s" % (subpath, r.status_code, r.text))
        d = r.json()
        out.extend(d.get("value", []))
        url = d.get("@odata.nextLink")
    return out


def get_text(token, drive_base, path):
    try:
        r = _get_with_retry("%s:/%s:/content" % (drive_base, path),
                            {"Authorization": "Bearer " + token})
    except requests.RequestException as exc:
        fail("download failed (%s): %s" % (path, exc))
    if r.status_code == 404:
        return None
    if not r.ok:
        fail("download failed (%s): %s" % (path, r.status_code))
    text = r.text
    if text.startswith("\ufeff"):
        text = text[1:]
    return text


def put_text(token, drive_base, path, text):
    r = requests.put(
        "%s:/%s:/content" % (drive_base, path),
        headers={"Authorization": "Bearer " + token,
                 "Content-Type": "text/markdown; charset=utf-8"},
        data=text.encode("utf-8"),
    )
    if not r.ok:
        fail("upload failed (%s): %s %s" % (path, r.status_code, r.text))


# ---- collect recent content ----------------------------------------------
def recent(items, cutoff_iso):
    keep = []
    for it in items:
        if "file" not in it:
            continue
        lm = it.get("lastModifiedDateTime", "")
        if lm >= cutoff_iso:
            keep.append(it)
    return keep


def load_index_map(token, drive_base, index_file, id_key, fields):
    """Read an index json ({posts|convs:[...]}) into {id: {field:...}}."""
    raw = get_text(token, drive_base, index_file)
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except Exception:
        return {}
    arr = data.get("posts") or data.get("convs") or []
    m = {}
    for e in arr:
        if isinstance(e, dict) and e.get(id_key):
            m[str(e[id_key])] = {f: e.get(f) for f in fields}
    return m


def beijing_window(now=None, days=SUMMARY_DAYS):
    """Return an exact Beijing window and its UTC/local-date boundaries."""
    now_bj = (now or dt.datetime.now(BEIJING)).astimezone(BEIJING)
    start_bj = now_bj - dt.timedelta(days=days)
    return {
        "start_bj": start_bj,
        "end_bj": now_bj,
        "start_utc": start_bj.astimezone(dt.timezone.utc),
        "end_utc": now_bj.astimezone(dt.timezone.utc),
        "start_date": start_bj.date(),
        "end_date": now_bj.date(),
    }


def configured_beijing_now():
    value = os.environ.get("SUMMARY_END_BEIJING", "").strip()
    if not value:
        return dt.datetime.now(BEIJING)
    try:
        return dt.datetime.strptime(value, "%Y-%m-%d %H:%M").replace(tzinfo=BEIJING)
    except ValueError:
        fail("SUMMARY_END_BEIJING must be YYYY-MM-DD HH:MM.")


def parse_utc(value):
    if not value:
        return None
    try:
        parsed = dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.astimezone(dt.timezone.utc)
    except (TypeError, ValueError):
        return None


def in_utc_window(value, window):
    parsed = parse_utc(value)
    return bool(parsed and window["start_utc"] <= parsed <= window["end_utc"])


def blog_published_at(pid, meta):
    """Publication instant; legacy IDs carry a Beijing-local creation date."""
    created = parse_utc((meta or {}).get("created"))
    if created:
        return created
    try:
        local_date = dt.date.fromisoformat(str(pid)[:10])
        return dt.datetime.combine(local_date, dt.time.min, tzinfo=BEIJING) \
            .astimezone(dt.timezone.utc)
    except ValueError:
        return None


def normalized_tags(value):
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    return [str(tag).strip() for tag in value if str(tag).strip()]


def is_annual_summary_post(meta):
    meta = meta or {}
    if str(meta.get("kind") or "").strip().lower() == "annual-summary":
        return True
    if "年度总结" in normalized_tags(meta.get("tags")):
        return True
    return bool(re.fullmatch(r"\d{4}\s*年度总结", str(meta.get("title") or "").strip()))


def should_skip_scheduled_summary(token, blog_base, out_path):
    scheduled = os.environ.get("SUMMARY_SCHEDULED", "").strip().lower() == "true"
    return scheduled and get_text(token, blog_base, out_path) is not None


def collect_blog(token, window):
    base = resolve_folder(token, BLOG_FOLDER_SHARE_URL)
    idx = load_index_map(token, base, "blog-index.json", "id", ["title", "date", "created", "tags", "kind"])
    files = list_children(token, base, "posts")
    add_stat("blog_scanned", sum(1 for f in files if "file" in f))
    parts = []
    for f in files:
        if "file" not in f:
            continue
        name = f["name"]
        pid = name[:-3] if name.endswith(".md") else name
        meta = idx.get(pid, {})
        if is_annual_summary_post(meta):
            add_stat("blog_excluded_annual")
            continue
        published = blog_published_at(pid, meta)
        if not published or not (window["start_utc"] <= published <= window["end_utc"]):
            continue
        title = meta.get("title") or pid
        date = meta.get("date") or published.astimezone(BEIJING).date().isoformat()
        body = get_text(token, base, "posts/" + name) or ""
        tags = normalized_tags(meta.get("tags"))
        context = "；标签：" + "、".join(tags) if tags else ""
        parts.append((published, "### [博客] %s（%s%s）\n%s" % (title, date, context, body.strip())))
        add_stat("blog_matched")
    parts.sort(key=lambda item: item[0])
    return base, [item[1] for item in parts]


def collect_forum(token, blog_base, window):
    """Collect new topics and individual new replies from the forum."""
    raw = get_text(token, blog_base, "forum-index.json")
    try:
        topics = json.loads(raw or "{}").get("topics", [])
    except (TypeError, ValueError):
        topics = []
    parts = []
    for topic in topics:
        if not isinstance(topic, dict) or not topic.get("id"):
            continue
        add_stat("forum_topics_scanned")
        topic_created = in_utc_window(topic.get("created"), window)
        topic_active = topic_created or in_utc_window(topic.get("lastUpdated"), window)
        if not topic_active:
            continue
        detail_raw = get_text(token, blog_base, "forum/%s.json" % topic["id"])
        try:
            detail = json.loads(detail_raw or "{}")
        except (TypeError, ValueError):
            detail = {}
        posts = detail.get("posts", []) if isinstance(detail, dict) else []
        recent_posts = [p for p in posts if isinstance(p, dict) and
                        in_utc_window(p.get("created"), window)]
        if not recent_posts and not topic_created:
            continue
        title = (topic.get("title") or "(无标题)").strip()
        author = (topic.get("author") or "").strip()
        lines = ["主题：%s%s" % (title, "（%s）" % author if author else "")]
        for post in recent_posts:
            content = (post.get("content") or "").strip()
            if not content:
                continue
            created = parse_utc(post.get("created"))
            date = created.astimezone(BEIJING).strftime("%Y-%m-%d %H:%M") if created else ""
            who = (post.get("author") or "未知").strip()
            lines.append("- %s %s：%s" % (date, who, content))
        if len(lines) > 1:
            parts.append("### [贴吧] %s\n%s" % (title, "\n".join(lines)))
            add_stat("forum_topics_matched")
            add_stat("forum_replies", len(recent_posts))
    return parts


def collect_blog_comments(token, blog_base, window):
    """Collect newly published comments without re-including article bodies."""
    idx = load_index_map(token, blog_base, "blog-index.json", "id", ["title"])
    files = list_children(token, blog_base, "comments")
    rows = []
    for item in files:
        if "file" not in item or not str(item.get("name", "")).endswith(".json"):
            continue
        add_stat("comments_files")
        raw = get_text(token, blog_base, "comments/" + item["name"])
        try:
            data = json.loads(raw or "{}")
            article_id = str(data.get("articleId") or item["name"][:-5])
            comments = data.get("comments", [])
        except (TypeError, ValueError):
            comments = []
            article_id = item["name"][:-5]
        for comment in comments:
            if not isinstance(comment, dict) or not in_utc_window(comment.get("created"), window):
                continue
            content = (comment.get("content") or "").strip()
            if not content:
                continue
            created = parse_utc(comment.get("created"))
            title = (idx.get(article_id, {}) or {}).get("title")
            if not title and article_id.startswith("summary::"):
                match = str(article_id).split("summary-")[-1].split(".md")[0]
                title = "定期总结 · " + match
            title = title or article_id
            who = (comment.get("author") or "未知").strip()
            date = created.astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")
            rows.append((created, title, "- %s %s：%s" % (date, who, content)))
            add_stat("comments_matched")
    rows.sort(key=lambda item: item[0])
    grouped = []
    for _, title, line in rows:
        existing = next((g for g in grouped if g[0] == title), None)
        if existing:
            existing[1].append(line)
        else:
            grouped.append([title, [line]])
    return ["### [博客评论] %s\n%s" % (title, "\n".join(lines)) for title, lines in grouped]


def collect_travel(token, window):
    """Collect travel records by their actual Beijing-local visit date."""
    base = resolve_folder(token, OTHER_TRACKER_FOLDER_SHARE_URL)
    raw = get_text(token, base, "travel.json")
    try:
        records = json.loads(raw or "{}").get("records", [])
    except (TypeError, ValueError):
        records = []
    rows = []
    for record in records:
        if not isinstance(record, dict):
            continue
        try:
            visit_date = dt.date.fromisoformat(str(record.get("date") or ""))
        except ValueError:
            continue
        add_stat("travel_scanned")
        if not (window["start_date"] <= visit_date <= window["end_date"]):
            continue
        title = (record.get("title") or "(未命名地点)").strip()
        people = [str(n).strip() for n in record.get("people", []) if str(n).strip()]
        remark = (record.get("remark") or "").strip()
        line = "- %s %s" % (visit_date.isoformat(), title)
        if people:
            line += "；同行：" + "、".join(people)
        if remark:
            line += "；备注：" + remark
        rows.append((visit_date, line))
        add_stat("travel_matched")
    rows.sort(key=lambda item: item[0])
    return ["### [旅行]\n%s" % "\n".join(line for _, line in rows)] if rows else []


def collect_chats(token, window):
    base = resolve_folder(token, CHAT_FOLDER_SHARE_URL)
    idx = load_index_map(token, base, "chat-index.json", "id", ["title", "updated"])
    all_files = list_children(token, base, "chats")
    add_stat("chats_scanned", sum(1 for f in all_files if "file" in f))
    files = [f for f in all_files
             if in_utc_window(f.get("lastModifiedDateTime"), window)]
    files.sort(key=lambda f: f.get("lastModifiedDateTime", ""))
    parts = []
    for f in files:
        name = f["name"]
        cid = name[:-5] if name.endswith(".json") else name
        title = (idx.get(cid, {}) or {}).get("title") or cid
        raw = get_text(token, base, "chats/" + name) or ""
        try:
            conv = json.loads(raw)
            msgs = conv.get("messages", [])
        except Exception:
            msgs = []
        lines = []
        for m in msgs:
            if not in_utc_window(m.get("created"), window):
                continue
            role = "我" if m.get("role") == "user" else "AI"
            content = (m.get("content") or "").strip()
            if content:
                created = parse_utc(m.get("created")).astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")
                lines.append("%s %s：%s" % (created, role, content))
                add_stat("chat_messages")
        if lines:
            parts.append("### [对话] %s\n%s" % (title, "\n".join(lines)))
            add_stat("chats_matched")
    return parts


# ---- collect upcoming calendar events -------------------------------------
_WEEKDAY_CN = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]


def _fmt_local(iso):
    """Parse an Outlook local dateTime like '2026-08-02T14:00:00.0000000'."""
    s = (iso or "").split(".")[0].replace("Z", "")
    try:
        return dt.datetime.strptime(s, "%Y-%m-%dT%H:%M:%S")
    except Exception:
        try:
            return dt.datetime.strptime(s[:10], "%Y-%m-%d")
        except Exception:
            return None


def _fmt_event(ev):
    start = ev.get("start", {}) or {}
    end = ev.get("end", {}) or {}
    sd = _fmt_local(start.get("dateTime"))
    ed = _fmt_local(end.get("dateTime"))
    subject = (ev.get("subject") or "(无标题)").strip()
    loc = ((ev.get("location") or {}).get("displayName") or "").strip()
    note = (ev.get("bodyPreview") or "").strip().replace("\r", " ").replace("\n", " ")
    if len(note) > 120:
        note = note[:120] + "…"
    if sd:
        day = "%02d-%02d %s" % (sd.month, sd.day, _WEEKDAY_CN[sd.weekday()])
    else:
        day = "?"
    if ev.get("isAllDay"):
        when = "%s 全天" % day
    elif sd and ed:
        when = "%s %02d:%02d–%02d:%02d" % (day, sd.hour, sd.minute, ed.hour, ed.minute)
    elif sd:
        when = "%s %02d:%02d" % (day, sd.hour, sd.minute)
    else:
        when = day
    line = "- %s %s" % (when, subject)
    if loc:
        line += " @%s" % loc
    if note:
        line += "（%s）" % note
    return (start.get("dateTime") or "", line)


def collect_calendar(token, window):
    """Collect the last N days of events from the CAL_NAME calendar only."""
    if not CAL_NAME:
        return []
    cutoff_iso = window["start_utc"].strftime("%Y-%m-%dT%H:%M:%SZ")
    now_iso = window["end_utc"].strftime("%Y-%m-%dT%H:%M:%SZ")
    headers = {
        "Authorization": "Bearer " + token,
        # Ask Graph to return event local times in Beijing time.
        "Prefer": 'outlook.timezone="China Standard Time"',
    }

    # 1. Find the target calendar by name (case-insensitive exact match).
    cals = []
    url = "%s/me/calendars?$select=id,name&$top=100" % GRAPH
    while url:
        r = requests.get(url, headers={"Authorization": "Bearer " + token})
        if not r.ok:
            print("WARN: cannot list calendars: %s %s" % (r.status_code, r.text[:300]))
            return []
        d = r.json()
        cals.extend(d.get("value", []))
        url = d.get("@odata.nextLink")

    target = None
    want = CAL_NAME.lower()
    for cal in cals:
        if (cal.get("name") or "").strip().lower() == want:
            target = cal
            break
    if not target:
        names = ", ".join((c.get("name") or "?") for c in cals)
        print("WARN: calendar '%s' not found. Available: %s" % (CAL_NAME, names))
        return []

    cid = target["id"]
    cname = target.get("name") or CAL_NAME

    # 2. Fetch the past-window events (cutoff .. now) for that calendar.
    events = []
    url = ("%s/me/calendars/%s/calendarView"
           "?startDateTime=%s&endDateTime=%s"
           "&$select=subject,start,end,location,isAllDay,bodyPreview"
           "&$orderby=start/dateTime&$top=100" % (GRAPH, cid, cutoff_iso, now_iso))
    while url:
        r = requests.get(url, headers=headers)
        if r.status_code in (403, 404):
            break
        if not r.ok:
            print("WARN: calendarView failed (%s): %s %s"
                  % (cname, r.status_code, r.text[:200]))
            break
        d = r.json()
        events.extend(d.get("value", []))
        url = d.get("@odata.nextLink")

    print("Found %d calendar events in '%s' (last %d days)."
          % (len(events), cname, SUMMARY_DAYS))
    add_stat("calendar_events", len(events))
    if not events:
        return []
    rows = sorted((_fmt_event(e) for e in events), key=lambda t: t[0])
    return ["### [日历] %s\n%s" % (cname, "\n".join(r[1] for r in rows))]


# ---- collect email --------------------------------------------------------
def _strip_html(value):
    text = re.sub(r"(?is)<(script|style).*?</\1>", " ", str(value or ""))
    text = re.sub(r"(?s)<br\s*/?>", "\n", text, flags=re.I)
    text = re.sub(r"(?s)</p\s*>", "\n", text, flags=re.I)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    text = html.unescape(text).replace("\xa0", " ")
    lines = [re.sub(r"[ \t\f\v]+", " ", line).strip() for line in text.split("\n")]
    text = "\n".join(line for line in lines if line)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _email_address(value):
    if isinstance(value, list):
        value = value[0] if value else {}
    if not isinstance(value, dict):
        return ""
    return ((value.get("emailAddress") or {}).get("address") or "").strip()


def _norm_address(value):
    return str(value or "").strip().lower()


def _norm_message_id(value):
    return re.sub(r"[<>\s]", "", str(value or "")).lower()


def load_own_addresses(token):
    """Populate OWN_ADDRESSES from Graph /me (primary + aliases)."""
    OWN_ADDRESSES.clear()
    try:
        r = requests.get(
            "%s/me?$select=mail,userPrincipalName,otherMails,proxyAddresses" % GRAPH,
            headers={"Authorization": "Bearer " + token},
        )
    except requests.RequestException as exc:
        print("WARN: cannot read /me addresses: %s" % exc)
        return OWN_ADDRESSES
    if not r.ok:
        print("WARN: cannot read /me addresses: %s %s" % (r.status_code, r.text[:200]))
        return OWN_ADDRESSES
    try:
        data = r.json()
    except ValueError:
        return OWN_ADDRESSES
    values = [data.get("mail"), data.get("userPrincipalName")]
    values += list(data.get("otherMails") or [])
    values += [str(a).split(":")[-1] for a in (data.get("proxyAddresses") or [])]
    for value in values:
        addr = _norm_address(value)
        if addr:
            OWN_ADDRESSES.add(addr)
    return OWN_ADDRESSES


def _is_own_address(value):
    addr = _norm_address(value)
    if not addr:
        return False
    return addr in OWN_ADDRESSES or addr.endswith("@" + CNMAS_DOMAIN)


def _is_self_mail_item(item):
    if not _is_own_address(item.get("sender")):
        return False
    return any(_is_own_address(addr) for addr in (item.get("recipients") or []))


def _email_tag(direction, source, self_mail=False):
    tag = "邮件·"
    if source == "cnmas":
        tag += "cnmas·"
    tag += direction or "收件"
    if self_mail:
        tag += "·自发自收"
    return tag


def _format_email_item(item, self_mail=False):
    lines = ["### [%s] %s %s" % (
        _email_tag(item.get("direction"), item.get("source"), self_mail),
        item.get("date_bj") or "", item.get("subject") or "(无主题)")]
    if item.get("people"):
        lines.append(item["people"])
    if item.get("body"):
        lines.append(item["body"])
    return "\n".join(lines)


def _dedupe_self_mail(items):
    """Fold self-addressed copies (Outlook <-> cnmas.top), keeping the sent one."""
    groups = {}
    order = []
    for item in items:
        mid = item.get("message_id") or ""
        if mid:
            key = mid
        else:
            when = item.get("when")
            minute = when.replace(second=0, microsecond=0) if when else ""
            key = ("fallback", (item.get("subject") or "").lower(), minute)
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(item)
    kept = []
    removed = 0
    for key in order:
        group = groups[key]
        if len(group) > 1 and all(_is_self_mail_item(it) for it in group):
            if isinstance(key, tuple):
                directions = {it.get("direction") for it in group}
                if not ("发件" in directions and "收件" in directions):
                    kept.extend(group)
                    continue
            sent = [it for it in group if it.get("direction") == "发件"]
            pool = sent or group
            pool.sort(key=lambda it: (
                0 if it.get("source") == "outlook" else 1, it.get("when")))
            keep = pool[0]
            keep["self_mail_merged"] = True
            kept.append(keep)
            removed += len(group) - 1
            SELF_MAIL_MERGED.append({
                "when_bj": keep.get("date_bj") or "",
                "subject": keep.get("subject") or "(无主题)",
                "kept_source": keep.get("source") or "",
                "kept_direction": keep.get("direction") or "",
            })
        else:
            kept.extend(group)
    return kept, removed


def _graph_paged(token, url):
    headers = {"Authorization": "Bearer " + token}
    out = []
    while url:
        try:
            r = _get_with_retry(url, headers)
        except requests.RequestException as exc:
            print("WARN: graph request failed (%s): %s" % (url.split("?")[0], exc))
            break
        if not r.ok:
            print("WARN: graph request failed (%s): %s %s"
                  % (url.split("?")[0], r.status_code, r.text[:200]))
            break
        d = r.json()
        out.extend(d.get("value", []))
        url = d.get("@odata.nextLink")
    return out


def _looks_like_text(value):
    if not isinstance(value, str):
        return False
    text = value.strip()
    if len(text) < 20 or len(text) > 20000:
        return False
    low = text.lower()
    if low.startswith(("http://", "https://", "data:", "/", "./")):
        return False
    if any(token in low for token in ("function(", "=>", "{\"", "webpack", "__next")):
        return False
    printable = sum(1 for ch in text if ch.isprintable() or ch in "\n\t")
    return printable / max(len(text), 1) > 0.9


def _collect_json_text(value, out, depth=0):
    if depth > 14:
        return
    if isinstance(value, dict):
        for child in value.values():
            _collect_json_text(child, out, depth + 1)
    elif isinstance(value, list):
        for child in value:
            _collect_json_text(child, out, depth + 1)
    elif _looks_like_text(value):
        out.append(value.strip())


def _deepseek_share_text(html_text):
    out = []
    script_patterns = (
        r"<script[^>]+id=[\"']__NEXT_DATA__[\"'][^>]*>(.*?)</script>",
        r"<script[^>]+type=[\"']application/json[\"'][^>]*>(.*?)</script>",
    )
    for pattern in script_patterns:
        for block in re.findall(pattern, html_text, re.I | re.S):
            try:
                data = json.loads(html.unescape(block.strip()))
            except (TypeError, ValueError):
                continue
            _collect_json_text(data, out)
    for match in re.finditer(
            r"window\.__(?:INITIAL_STATE|NEXT_DATA)__\s*=\s*(\{.*?\})\s*;",
            html_text, re.S):
        try:
            _collect_json_text(json.loads(match.group(1)), out)
        except (TypeError, ValueError):
            continue
    texts, seen = [], set()
    for item in out:
        if item in seen:
            continue
        seen.add(item)
        texts.append(item)
    if not texts:
        meta = re.search(
            r"<meta[^>]+(?:name|property)=[\"'](?:description|og:description)[\"'][^>]+"
            r"content=[\"']([^\"']+)[\"']", html_text, re.I)
        if meta:
            texts.append(html.unescape(meta.group(1)).strip())
        visible = _strip_html(html_text)
        if visible:
            texts.append(visible)
    text = "\n".join(texts).strip()
    if len(text) > DEEPSEEK_SHARE_MAX_CHARS:
        text = text[:DEEPSEEK_SHARE_MAX_CHARS] + "…"
    return text


def _deepseek_share_urls(text):
    urls = []
    for match in DEEPSEEK_SHARE_PATTERN.finditer(str(text or "")):
        url = match.group(0).rstrip(".,;:!?)）】”\"'")
        if url not in urls:
            urls.append(url)
    return urls


def _fetch_deepseek_share(url):
    if url in _SHARE_CACHE:
        return _SHARE_CACHE[url]
    if _SHARE_FETCH_COUNT["n"] >= DEEPSEEK_SHARE_MAX_FETCHES:
        if not _SHARE_FETCH_LIMIT_WARNED["done"]:
            print("WARN: DeepSeek share fetch limit reached (%d); extra links kept "
                  "without content. Raise DEEPSEEK_SHARE_MAX_FETCHES to fetch more."
                  % DEEPSEEK_SHARE_MAX_FETCHES)
            _SHARE_FETCH_LIMIT_WARNED["done"] = True
        return ""
    _SHARE_FETCH_COUNT["n"] += 1
    try:
        response = requests.get(url, headers=DEEPSEEK_SHARE_HEADERS, timeout=25)
    except Exception as exc:
        print("WARN: DeepSeek share fetch failed (%s): %s" % (url, exc))
        _SHARE_CACHE[url] = ""
        return ""
    if not response.ok:
        print("WARN: DeepSeek share fetch failed (%s): %s" % (url, response.status_code))
        _SHARE_CACHE[url] = ""
        return ""
    html_text = response.content.decode("utf-8-sig", errors="replace")
    text = _deepseek_share_text(html_text)
    if not text:
        print("WARN: no text extracted from DeepSeek share (%s)" % url)
    _SHARE_CACHE[url] = text
    return text


def _append_deepseek_shares(text, urls=None):
    urls = _deepseek_share_urls(text) if urls is None else list(urls)
    if not urls:
        return text
    add_stat("shares_detected", len(urls))
    blocks = []
    for url in urls[:DEEPSEEK_SHARE_MAX_LINKS]:
        if LOG_EMAIL_META and url not in SHARE_URLS_SEEN:
            SHARE_URLS_SEEN.append(url)
        cached = url in _SHARE_CACHE
        if not cached and _SHARE_FETCH_COUNT["n"] >= DEEPSEEK_SHARE_MAX_FETCHES:
            add_stat("shares_limit")
            blocks.append("【DeepSeek 分享链接（未抓取）】%s" % url)
            continue
        content = _fetch_deepseek_share(url)
        if content:
            if not cached:
                add_stat("shares_fetched")
            blocks.append("【DeepSeek 分享内容】%s\n%s" % (url, content))
        else:
            if not cached:
                add_stat("shares_failed")
            blocks.append("【DeepSeek 分享链接（未能提取内容）】%s" % url)
    return text + "\n\n" + "\n\n".join(blocks)


def _message_link_source(msg):
    parts = []
    try:
        for part in msg.walk():
            ctype = part.get_content_type()
            if ctype in ("text/plain", "text/html"):
                parts.append(str(part.get_content()))
    except Exception:
        parts.append(str(msg))
    return "\n".join(parts)


def load_email_filters(token, blog_base):
    """Merge built-in email exclusions with settings from summary-settings.json."""
    senders = {str(s).strip().lower() for s in EMAIL_EXCLUDED_SENDERS if str(s).strip()}
    subjects = {str(s).strip().lower() for s in EMAIL_EXCLUDED_SUBJECT_KEYWORDS if str(s).strip()}
    raw = get_text(token, blog_base, "summary-settings.json")
    if raw:
        try:
            data = json.loads(raw)
        except (TypeError, ValueError) as exc:
            print("WARN: invalid summary-settings.json: %s" % exc)
            data = {}
        for value in (data.get("emailExcludeSenders") or []):
            value = str(value).strip().lower()
            if value:
                senders.add(value)
        for value in (data.get("emailExcludeSubjects") or []):
            value = str(value).strip().lower()
            if value:
                subjects.add(value)
    print("Email filters: %d senders, %d subjects." % (len(senders), len(subjects)))
    return senders, subjects


def _email_exclude_reason(sender, subject, exclude_senders, exclude_subjects):
    if (sender or "").strip().lower() in exclude_senders:
        return "发件人 %s" % sender
    low_subject = (subject or "").lower()
    for keyword in exclude_subjects:
        if keyword and keyword in low_subject:
            return "主题关键词“%s”" % keyword
    return ""


def _email_excluded(sender, subject, exclude_senders, exclude_subjects):
    return bool(_email_exclude_reason(sender, subject, exclude_senders, exclude_subjects))


def _record_excluded(direction, when, sender, subject, reason):
    EXCLUDED_EMAILS.append({
        "direction": direction,
        "when": when,
        "sender": sender,
        "subject": subject,
        "reason": reason,
    })


def _collect_graph_items(token, window, exclude_senders=None, exclude_subjects=None):
    """Return structured inbox/sent items from the personal Outlook mailbox."""
    exclude_senders = EMAIL_EXCLUDED_SENDERS if exclude_senders is None else exclude_senders
    exclude_subjects = EMAIL_EXCLUDED_SUBJECT_KEYWORDS if exclude_subjects is None else exclude_subjects
    start = window["start_utc"].strftime("%Y-%m-%dT%H:%M:%SZ")
    select = ("subject,receivedDateTime,from,toRecipients,ccRecipients,"
              "bodyPreview,body,internetMessageId")
    items = []
    for folder, direction in EMAIL_FOLDERS:
        url = ("%s/me/mailFolders/%s/messages"
               "?$filter=receivedDateTime ge %s"
               "&$select=%s&$orderby=receivedDateTime&$top=100"
               % (GRAPH, folder, start, select))
        for mail in _graph_paged(token, url):
            if not in_utc_window(mail.get("receivedDateTime"), window):
                continue
            add_stat("graph_%s" % folder)
            sender = _email_address(mail.get("from"))
            subject = (mail.get("subject") or "(无主题)").strip()
            created = parse_utc(mail.get("receivedDateTime"))
            reason = _email_exclude_reason(sender, subject, exclude_senders, exclude_subjects)
            if reason:
                _record_excluded(direction, mail.get("receivedDateTime"), sender, subject, reason)
                add_stat("graph_excl_sender" if reason.startswith("发件人") else "graph_excl_subject")
                continue
            raw_body = ((mail.get("body") or {}).get("content")
                        or mail.get("bodyPreview") or "")
            body = _strip_html(raw_body)
            if len(body) > EMAIL_MAX_CHARS:
                body = body[:EMAIL_MAX_CHARS] + "…"
            body = _append_deepseek_shares(body, _deepseek_share_urls(raw_body))
            date = created.astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")
            recipients = [_email_address(r) for r in (mail.get("toRecipients") or [])]
            recipients += [_email_address(r) for r in (mail.get("ccRecipients") or [])]
            recipients = [r for r in recipients if r]
            if direction == "发件":
                people = "收件人：" + "、".join(recipients or ["(无)"])
            else:
                people = "发件人：" + (sender or "(未知)")
            items.append({
                "when": created,
                "direction": direction,
                "source": "outlook",
                "sender": sender,
                "recipients": recipients,
                "subject": subject,
                "message_id": _norm_message_id(mail.get("internetMessageId")),
                "date_bj": date,
                "people": people,
                "body": body,
            })
            add_stat("graph_included")
    items.sort(key=lambda item: item["when"])
    return items


def collect_graph_email(token, window, exclude_senders=None, exclude_subjects=None):
    """Collect inbox and sent mail from the personal Outlook mailbox (Graph)."""
    items = _collect_graph_items(token, window, exclude_senders, exclude_subjects)
    return [_format_email_item(item) for item in items]


# ---- collect cnmas.top mail (Tencent Exmail via IMAP) ---------------------
def _imap_credentials():
    user = (os.environ.get("CNMAS_IMAP_USER", "").strip()
            or os.environ.get("STOCK_MAIL_FROM", "").strip())
    password = (os.environ.get("CNMAS_IMAP_PASSWORD", "").strip()
                or os.environ.get("STOCK_MAIL_SMTP_PASSWORD", "").strip())
    return user, password


def _imap_decode(value):
    if isinstance(value, bytes):
        return value.decode("utf-8", "ignore")
    return str(value or "")


def _imap_folder_flags(line):
    match = re.match(r"\(([^)]*)\)\s+\"[^\"]*\"\s+(.+)$", line)
    if not match:
        return line, ""
    flags, name = match.group(1), match.group(2).strip()
    if len(name) >= 2 and name[0] == '"' and name[-1] == '"':
        name = name[1:-1]
    return name, flags


def _imap_sent_folder(client):
    try:
        _typ, data = client.list()
    except Exception as exc:
        print("WARN: cnmas IMAP list failed: %s" % exc)
        return "Sent Messages"
    names = []
    for raw in data or []:
        name, flags = _imap_folder_flags(_imap_decode(raw))
        if "\\Sent" in flags:
            return name
        names.append(name)
    for candidate in ("Sent Messages", "Sent", "已发送"):
        for name in names:
            if name.lower() == candidate.lower():
                return name
    return "Sent Messages"


def _message_plain_text(msg):
    try:
        if msg.is_multipart():
            texts, htmls = [], []
            for part in msg.walk():
                disposition = (part.get("Content-Disposition") or "").lower()
                if "attachment" in disposition:
                    continue
                ctype = part.get_content_type()
                if ctype == "text/plain":
                    texts.append(str(part.get_content()))
                elif ctype == "text/html":
                    htmls.append(str(part.get_content()))
            if texts:
                return "\n".join(texts)
            if htmls:
                return _strip_html("\n".join(htmls))
            return ""
        content = str(msg.get_content())
        return content if msg.get_content_type() == "text/plain" else _strip_html(content)
    except Exception:
        return ""


def _parse_imap_message(raw, direction, window, exclude_senders=None, exclude_subjects=None):
    exclude_senders = EMAIL_EXCLUDED_SENDERS if exclude_senders is None else exclude_senders
    exclude_subjects = EMAIL_EXCLUDED_SUBJECT_KEYWORDS if exclude_subjects is None else exclude_subjects
    try:
        msg = BytesParser(policy=policy.default).parsebytes(raw)
    except Exception as exc:
        print("WARN: cannot parse cnmas message: %s" % exc)
        return None
    try:
        received = parsedate_to_datetime(msg.get("Date")) if msg.get("Date") else None
    except (TypeError, ValueError):
        received = None
    if received is None:
        return None
    if received.tzinfo is None:
        received = received.replace(tzinfo=dt.timezone.utc)
    received = received.astimezone(dt.timezone.utc)
    if not (window["start_utc"] <= received <= window["end_utc"]):
        return None
    sender = str(msg.get("From") or "").strip()
    sender_addr = parseaddr(sender)[1].strip().lower()
    subject = re.sub(r"\s+", " ", str(msg.get("Subject") or "")).strip() or "(无主题)"
    reason = _email_exclude_reason(sender_addr, subject, exclude_senders, exclude_subjects)
    if reason:
        _record_excluded(direction, received.strftime("%Y-%m-%dT%H:%M:%SZ"),
                         sender_addr or sender, subject, reason)
        add_stat("imap_excl_sender" if reason.startswith("发件人") else "imap_excl_subject")
        return None
    body = _message_plain_text(msg)
    if len(body) > EMAIL_MAX_CHARS:
        body = body[:EMAIL_MAX_CHARS] + "…"
    body = _append_deepseek_shares(body, _deepseek_share_urls(_message_link_source(msg)))
    date = received.astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")
    header_values = []
    for header in ("To", "Cc"):
        header_values.extend(msg.get_all(header, []))
    recipients = [addr for _name, addr in getaddresses(header_values) if addr]
    if direction == "发件":
        people = "收件人：" + "、".join(recipients or ["(无)"])
    else:
        people = "发件人：" + (sender or "(未知)")
    add_stat("imap_included")
    return {
        "when": received,
        "direction": direction,
        "source": "cnmas",
        "sender": sender_addr,
        "recipients": recipients,
        "subject": subject,
        "message_id": _norm_message_id(msg.get("Message-ID")),
        "date_bj": date,
        "people": people,
        "body": body,
    }


def _collect_imap_items(window, exclude_senders=None, exclude_subjects=None):
    """Return structured inbox/sent items from the configured cnmas.top mailbox."""
    exclude_senders = EMAIL_EXCLUDED_SENDERS if exclude_senders is None else exclude_senders
    exclude_subjects = EMAIL_EXCLUDED_SUBJECT_KEYWORDS if exclude_subjects is None else exclude_subjects
    user, password = _imap_credentials()
    if not user or not password:
        print("INFO: cnmas IMAP credentials not set; skipping cnmas mail.")
        add_stat("imap_skipped")
        return []
    host = os.environ.get("CNMAS_IMAP_HOST", "").strip() or "imap.exmail.qq.com"
    try:
        port = int(os.environ.get("CNMAS_IMAP_PORT", "").strip() or "993")
    except ValueError:
        port = 993
    try:
        client = imaplib.IMAP4_SSL(host, port, timeout=30)
        client.login(user, password)
    except Exception as exc:
        print("WARN: cnmas IMAP login failed (%s): %s" % (host, exc))
        add_stat("imap_skipped")
        return []
    items = []
    since = window["start_utc"].strftime("%d-%b-%Y")
    try:
        sent_folder = _imap_sent_folder(client)
        for folder, direction in (("INBOX", "收件"), (sent_folder, "发件")):
            try:
                typ, _ = client.select(folder, readonly=True)
                if typ != "OK":
                    print("WARN: cnmas IMAP cannot select %s" % folder)
                    continue
                typ, data = client.search(None, "SINCE", since)
                if typ != "OK" or not data:
                    continue
                for mid in (data[0] or b"").split():
                    _t, fetched = client.fetch(mid, "(RFC822)")
                    if _t != "OK" or not fetched:
                        continue
                    raw = next((item[1] for item in fetched
                                if isinstance(item, tuple) and len(item) >= 2), None)
                    if not raw:
                        continue
                    add_stat("imap_inbox" if direction == "收件" else "imap_sent")
                    parsed = _parse_imap_message(raw, direction, window, exclude_senders, exclude_subjects)
                    if parsed:
                        items.append(parsed)
            except Exception as exc:
                print("WARN: cnmas IMAP folder %s failed: %s" % (folder, exc))
    finally:
        try:
            client.logout()
        except Exception:
            pass
    items.sort(key=lambda item: item["when"])
    return items


def collect_imap_email(window, exclude_senders=None, exclude_subjects=None):
    """Collect inbox + sent mail from the configured cnmas.top Exmail mailbox."""
    items = _collect_imap_items(window, exclude_senders, exclude_subjects)
    return [_format_email_item(item) for item in items]


def collect_email(token, window, exclude_senders=None, exclude_subjects=None):
    """Collect both mailboxes, fold self-addressed duplicates, then format."""
    SELF_MAIL_MERGED.clear()
    try:
        load_own_addresses(token)
    except Exception as exc:
        print("WARN: cannot resolve own addresses: %s" % exc)
    items = _collect_graph_items(token, window, exclude_senders, exclude_subjects)
    items += _collect_imap_items(window, exclude_senders, exclude_subjects)
    kept, removed = _dedupe_self_mail(items)
    add_stat("email_self_deduped", removed)
    kept.sort(key=lambda item: item["when"])
    return [_format_email_item(item, bool(item.get("self_mail_merged"))) for item in kept]


# ---- collect podcasts -----------------------------------------------------
def _fmt_duration(seconds):
    try:
        seconds = int(seconds)
    except (TypeError, ValueError):
        return ""
    if seconds <= 0:
        return ""
    hours, rem = divmod(seconds, 3600)
    minutes = rem // 60
    return "%d小时%02d分" % (hours, minutes) if hours else "%d分" % minutes


def _podcast_base(token):
    if PODCAST_FOLDER_SHARE_URL:
        return resolve_folder(token, PODCAST_FOLDER_SHARE_URL)
    return "%s/me/drive/root:%s" % (GRAPH, PODCAST_DEFAULT_FOLDER_PATH)


def collect_podcasts(token, window):
    """Collect podcast episodes completed in the window, including reviews."""
    base = _podcast_base(token)
    raw = get_text(token, base, "podcast-history.json")
    if raw is None:
        print("WARN: podcast-history.json not found; skipping podcasts.")
        return []
    try:
        records = json.loads(raw or "{}").get("records", [])
    except (TypeError, ValueError) as exc:
        print("WARN: invalid podcast-history.json: %s" % exc)
        records = []
    print("Podcast history: %d records." % len(records))
    add_stat("podcast_total", len(records))
    parts = []
    for record in records:
        if not isinstance(record, dict):
            continue
        completed = parse_utc(record.get("completedAt"))
        if not completed or not (window["start_utc"] <= completed <= window["end_utc"]):
            continue
        title = (record.get("title") or "(未知单集)").strip()
        show = (record.get("showTitle") or "").strip()
        when = completed.astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")
        lines = ["### [播客] %s%s" % (title, "（%s）" % show if show else "")]
        lines.append("- 听完：%s" % when)
        duration = _fmt_duration(record.get("durationSeconds"))
        if duration:
            lines.append("- 时长：%s" % duration)
        description = re.sub(r"\s+", " ", record.get("description") or "").strip()
        if description:
            if len(description) > PODCAST_DESCRIPTION_MAX_CHARS:
                description = description[:PODCAST_DESCRIPTION_MAX_CHARS] + "…"
            lines.append("- 简介：%s" % description)
        review = (record.get("review") or "").strip()
        if review:
            if len(review) > PODCAST_REVIEW_MAX_CHARS:
                review = review[:PODCAST_REVIEW_MAX_CHARS] + "…"
            lines.append("- 评价：%s" % review.replace("\n", " "))
        parts.append((completed, "\n".join(lines)))
        add_stat("podcast_matched")
    parts.sort(key=lambda item: item[0])
    return [item[1] for item in parts]


# ---- account diagnostics --------------------------------------------------
def _mask_email(value):
    value = str(value or "")
    if LOG_EMAIL_META or not value:
        return value or "(none)"
    if "@" in value:
        local, domain = value.split("@", 1)
        return (local[:1] + "***@" + domain) if local else "***@" + domain
    return "***"


def log_mailbox(token):
    r = requests.get(
        "%s/me?$select=mail,userPrincipalName,proxyAddresses" % GRAPH,
        headers={"Authorization": "Bearer " + token},
    )
    if not r.ok:
        print("WARN: cannot read /me: %s %s" % (r.status_code, r.text[:200]))
        return
    d = r.json()
    mail = d.get("mail") or d.get("userPrincipalName") or "(none)"
    aliases = [str(a).split(":")[-1] for a in (d.get("proxyAddresses") or [])]
    RUN_STATS["mailbox"] = _mask_email(mail)
    if LOG_EMAIL_META:
        print("Mailbox: %s (UPN %s); aliases: %s" % (
            mail, d.get("userPrincipalName") or "?", ", ".join(aliases) or "(none)"))
    else:
        print("Mailbox: %s (aliases hidden; set LOG_EMAIL_META=1 to show)" % _mask_email(mail))


def build_run_report():
    lines = ["## OneDrive 14-day summary", ""]
    if RUN_STATS.get("window"):
        lines.append("- **Window (Beijing):** %s" % RUN_STATS["window"])
    if RUN_STATS.get("model"):
        lines.append("- **Model:** `%s`" % RUN_STATS["model"])
    if RUN_STATS.get("mailbox"):
        lines.append("- **Mailbox:** %s" % RUN_STATS["mailbox"])
    lines.append("")
    lines.append("| Source | Scanned | Matched | Notes |")
    lines.append("|---|---:|---:|---|")

    def row(name, scanned, matched, notes=""):
        lines.append("| %s | %s | %s | %s |" % (name, scanned, matched, notes))

    row("Blog", stat("blog_scanned"), stat("blog_matched"))
    row("Blog comments", stat("comments_files"), stat("comments_matched"))
    row("Forum", stat("forum_topics_scanned"), stat("forum_topics_matched"),
        "%d replies" % stat("forum_replies"))
    row("Travel", stat("travel_scanned"), stat("travel_matched"))
    row("Chats", stat("chats_scanned"), stat("chats_matched"),
        "%d messages" % stat("chat_messages"))
    row("Calendar", "-", stat("calendar_events"), CAL_NAME or "disabled")
    row("Email (Outlook)",
        stat("graph_inbox") + stat("graph_sentitems"), stat("graph_included"),
        "inbox %d / sent %d; excluded sender %d, subject %d" % (
            stat("graph_inbox"), stat("graph_sentitems"),
            stat("graph_excl_sender"), stat("graph_excl_subject")))
    imap_note = ("inbox %d / sent %d; excluded sender %d, subject %d" % (
        stat("imap_inbox"), stat("imap_sent"),
        stat("imap_excl_sender"), stat("imap_excl_subject")))
    if stat("imap_skipped"):
        imap_note += "; skipped"
    row("Email (cnmas)", stat("imap_inbox") + stat("imap_sent"),
        stat("imap_included"), imap_note)
    row("Self-mail merged", "-", stat("email_self_deduped"), "kept sent copy")
    row("Podcasts", stat("podcast_total"), stat("podcast_matched"))
    row("DeepSeek shares", stat("shares_detected"), stat("shares_fetched"),
        "failed %d, limit-hit %d" % (stat("shares_failed"), stat("shares_limit")))

    lines.append("")
    lines.append("- **Excluded emails:** %d" % len(EXCLUDED_EMAILS))
    if SELF_MAIL_MERGED:
        lines.append("- **自发自收邮件（已合并，保留发件）：** %d 封" % len(SELF_MAIL_MERGED))
        lines.append("")
        lines.append("<details><summary>自发自收邮件标题</summary>")
        for item in SELF_MAIL_MERGED[:100]:
            lines.append("- %s · %s（保留发件）" % (
                item.get("when_bj") or "?", item.get("subject") or "(无主题)"))
        lines.append("</details>")
        lines.append("")
    if stat("corpus_chars"):
        lines.append("- **Corpus:** %d chars" % stat("corpus_chars"))
    if RUN_STATS.get("output"):
        lines.append("- **Summary file:** `%s`" % RUN_STATS["output"])

    if LOG_EMAIL_META:
        if EXCLUDED_EMAILS:
            lines.append("")
            lines.append("<details><summary>Excluded email details</summary>")
            for item in EXCLUDED_EMAILS[:100]:
                parsed = parse_utc(item.get("when"))
                when = (parsed.astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")
                        if parsed else str(item.get("when") or "?"))
                lines.append("- %s · %s · %s · %s（%s）" % (
                    when, item.get("direction") or "?", item.get("sender") or "(未知)",
                    item.get("subject") or "(无主题)", item.get("reason") or "过滤规则"))
            lines.append("</details>")
        if SHARE_URLS_SEEN:
            lines.append("")
            lines.append("<details><summary>DeepSeek share links</summary>")
            for url in SHARE_URLS_SEEN[:50]:
                lines.append("- %s" % url)
            lines.append("</details>")
    return "\n".join(lines) + "\n"


def write_step_summary():
    path = os.environ.get("GITHUB_STEP_SUMMARY", "").strip()
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(build_run_report())
    except Exception as exc:
        print("WARN: cannot write GitHub Step Summary: %s" % exc)


# ---- DeepSeek -------------------------------------------------------------
def summarize(corpus, model):
    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    if not key:
        fail("DEEPSEEK_API_KEY secret is missing.")
    payload = {
        "model": model,
        "stream": False,
        "thinking": {"type": "disabled"},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT.format(days=SUMMARY_DAYS)},
            {"role": "user", "content": corpus},
        ],
    }
    # Log exactly what we send to DeepSeek (only when LOG_PROMPT is enabled).
    # The corpus contains your blog/chat text, so this is OFF by default; set
    # the LOG_PROMPT env/secret to 1/true/yes to reveal it in the Action logs.
    if os.environ.get("LOG_PROMPT", "").strip().lower() in ("1", "true", "yes"):
        print("\n" + "=" * 70)
        print("SENDING TO DEEPSEEK (model=%s)" % model)
        print("-" * 70)
        print("[system]\n" + payload["messages"][0]["content"])
        print("-" * 70)
        print("[user] (%d chars)\n%s" % (len(corpus), corpus))
        print("=" * 70 + "\n")
    else:
        print("Sending %d chars to DeepSeek (set LOG_PROMPT=1 to log full prompt)."
              % len(corpus))
    r = requests.post(DEEPSEEK_URL, headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer " + key,
    }, data=json.dumps(payload), timeout=300)
    if not r.ok:
        fail("DeepSeek error: %s %s" % (r.status_code, r.text[:500]))
    d = r.json()
    return d["choices"][0]["message"]["content"]


def load_summary_model(token, blog_base):
    if DEEPSEEK_MODEL:
        return DEEPSEEK_MODEL
    raw = get_text(token, blog_base, "summary-settings.json")
    if not raw:
        return DEFAULT_DEEPSEEK_MODEL
    try:
        model = str(json.loads(raw).get("model") or "").strip()
        return model or DEFAULT_DEEPSEEK_MODEL
    except (TypeError, ValueError):
        print("WARN: invalid summary-settings.json; using default model.")
        return DEFAULT_DEEPSEEK_MODEL


# ---- main -----------------------------------------------------------------
def run_summary():
    EXCLUDED_EMAILS.clear()
    SELF_MAIL_MERGED.clear()
    client_id = os.environ.get("ONEDRIVE_CLIENT_ID", "").strip()
    enc_key = os.environ.get("TOKEN_ENC_KEY", "").strip()
    if not client_id or not enc_key:
        fail("ONEDRIVE_CLIENT_ID and TOKEN_ENC_KEY secrets are required.")
    fernet = Fernet(enc_key.encode("utf-8"))

    # Authenticate + rotate the refresh token.
    refresh_token = load_refresh_token(fernet)
    access_token, new_rt = redeem(client_id, refresh_token)
    if new_rt and new_rt != refresh_token:
        save_refresh_token(fernet, new_rt)
        print("Rotated refresh token (rt.enc updated).")
    else:
        # Ensure rt.enc exists even on the very first (secret-based) run.
        save_refresh_token(fernet, new_rt or refresh_token)

    window = beijing_window(configured_beijing_now())
    cutoff = window["start_utc"].strftime("%Y-%m-%dT%H:%M:%SZ")
    print("Collecting Beijing window %s .. %s" % (
        window["start_bj"].strftime("%Y-%m-%d %H:%M"),
        window["end_bj"].strftime("%Y-%m-%d %H:%M")))
    RUN_STATS["window"] = "%s .. %s" % (
        window["start_bj"].strftime("%Y-%m-%d %H:%M"),
        window["end_bj"].strftime("%Y-%m-%d %H:%M"))
    log_mailbox(access_token)

    blog_base, blog_parts = collect_blog(access_token, window)
    print("Blog: scanned %d files, matched %d, excluded %d annual reports." % (
        stat("blog_scanned"), stat("blog_matched"), stat("blog_excluded_annual")))
    today = window["end_bj"].date().strftime("%Y-%m-%d")
    out_path = "summaries/summary-%s.md" % today
    RUN_STATS["output"] = out_path
    if should_skip_scheduled_summary(access_token, blog_base, out_path):
        RUN_STATS["result"] = "duplicate_skipped"
        github_output("result", "duplicate_skipped")
        github_output("summary_file", out_path)
        print("Scheduled summary already exists; skipping AI and notification:", out_path)
        return
    model = load_summary_model(access_token, blog_base)
    RUN_STATS["model"] = model
    email_senders, email_subjects = load_email_filters(access_token, blog_base)
    comment_parts = collect_blog_comments(access_token, blog_base, window)
    print("Blog comments: scanned %d files, matched %d comments."
          % (stat("comments_files"), stat("comments_matched")))
    forum_parts = collect_forum(access_token, blog_base, window)
    print("Forum: scanned %d topics, matched %d (%d replies)."
          % (stat("forum_topics_scanned"), stat("forum_topics_matched"),
             stat("forum_replies")))
    travel_parts = collect_travel(access_token, window)
    print("Travel: scanned %d records, matched %d."
          % (stat("travel_scanned"), stat("travel_matched")))
    chat_parts = collect_chats(access_token, window)
    print("Chats: scanned %d conversations, matched %d (%d messages)."
          % (stat("chats_scanned"), stat("chats_matched"), stat("chat_messages")))
    cal_parts = collect_calendar(access_token, window)
    email_parts = collect_email(access_token, window, email_senders, email_subjects)
    print("Email[outlook]: inbox %d, sent %d; included %d; excluded %d (sender %d, subject %d)."
          % (stat("graph_inbox"), stat("graph_sentitems"), stat("graph_included"),
             stat("graph_excl_sender") + stat("graph_excl_subject"),
             stat("graph_excl_sender"), stat("graph_excl_subject")))
    print("Email[cnmas]: inbox %d, sent %d; included %d; excluded %d (sender %d, subject %d)%s."
          % (stat("imap_inbox"), stat("imap_sent"), stat("imap_included"),
             stat("imap_excl_sender") + stat("imap_excl_subject"),
             stat("imap_excl_sender"), stat("imap_excl_subject"),
             " [skipped]" if stat("imap_skipped") else ""))
    if stat("email_self_deduped"):
        print("Self-mail merged: %d (kept the sent copy)." % stat("email_self_deduped"))
    print("DeepSeek shares: detected %d, fetched %d, failed %d, limit-hit %d."
          % (stat("shares_detected"), stat("shares_fetched"),
             stat("shares_failed"), stat("shares_limit")))
    podcast_parts = collect_podcasts(access_token, window)
    print("Podcasts: %d records, matched %d."
          % (stat("podcast_total"), stat("podcast_matched")))
    print("Found %d blog posts, %d blog comment blocks, %d forum topics, %d travel blocks, "
          "%d chats, %d calendar blocks, %d emails, %d podcasts." % (
              len(blog_parts), len(comment_parts), len(forum_parts), len(travel_parts),
              len(chat_parts), len(cal_parts), len(email_parts), len(podcast_parts)))
    print("Excluded %d emails by filters." % len(EXCLUDED_EMAILS))

    has_content = bool(blog_parts or comment_parts or forum_parts or travel_parts
                       or chat_parts or cal_parts or email_parts or podcast_parts)
    if not has_content:
        print("No activity in the window. Nothing to summarize; exiting.")
        RUN_STATS["result"] = "no_content"
        github_output("result", "no_content")
        return

    corpus = "\n\n".join(
        blog_parts + comment_parts + forum_parts + travel_parts + chat_parts + cal_parts
        + email_parts + podcast_parts)
    add_stat("corpus_chars", len(corpus))
    # Safety cap so a huge window can't blow up the request.
    max_chars = 120000
    if len(corpus) > max_chars:
        corpus = corpus[:max_chars] + "\n\n（内容过长已截断）"

    print("Calling DeepSeek (%s)..." % model)
    summary = summarize(corpus, model)

    header = "# 生活与对话摘要 · 最近 %d 天\n\n_生成于 %s（北京时间）_\n\n" % (
        SUMMARY_DAYS, window["end_bj"].strftime("%Y-%m-%d %H:%M"))
    put_text(access_token, blog_base, out_path, header + summary)
    RUN_STATS["result"] = "published"
    github_output("result", "published")
    github_output("summary_file", out_path)
    print("Wrote summary to blog folder:", out_path)


def main():
    reset_run_stats()
    try:
        run_summary()
    finally:
        write_step_summary()


if __name__ == "__main__":
    main()
