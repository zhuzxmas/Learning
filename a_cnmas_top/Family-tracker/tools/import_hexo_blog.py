#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
One-time import: Hexo blog sources (Hexo-Blog/blog-demo/source/_posts) ->
Family Tracker private blog folder in OneDrive.

Usage (local, one time):
    set ONEDRIVE_CLIENT_ID=...
    set ONEDRIVE_REFRESH_TOKEN_ENC=...
    set TOKEN_ENC_KEY=...
    python import_hexo_blog.py --source "C:\\...\\Hexo-Blog\\blog-demo\\source\\_posts"

Environment variables:
    ONEDRIVE_CLIENT_ID          Entra app id (same as Learning digest)
    ONEDRIVE_REFRESH_TOKEN_ENC  Fernet-encrypted refresh token
    TOKEN_ENC_KEY               Fernet key
Optional:
    HEXO_POSTS_DIR              default path used when --source is not given
    IMPORT_DRY_RUN=1            parse & report only, no OneDrive writes
    IMPORT_OVERWRITE=1          replace existing posts with the same id

Mapping rules (mirrors the SPA + blog_source_code sync script):
  - Post id           = original file's YYYY-MM-DD prefix + "-NN" (or a date fallback)
  - abbrlink          = original Hexo abbrlink (kept for the public site)
  - tags              = tags + categories (deduped)
  - password          = kept as a separate field "password" in the index entry
  - images            = copied to images/<abbrlink>-<name> and references rewritten
  - <!-- more -->     = removed
"""
import datetime as dt
import json
import os
import re
import sys
import time
from urllib.parse import quote

import requests
from cryptography.fernet import Fernet

GRAPH = "https://graph.microsoft.com/v1.0"
AUTHORITY = "https://login.microsoftonline.com/consumers"
TOKEN_URL = AUTHORITY + "/oauth2/v2.0/token"
SCOPES = "offline_access Files.ReadWrite.All User.Read"
BLOG_FOLDER_SHARE_URL = (
    "https://1drv.ms/f/c/7f804b34b24d36bb/IgD_C9X6ML7pSIzB8ZAu2f_4ARA-fo_-qD1BfUXva3Tcegg"
)
_FAMILY_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # Family-tracker
_WORKSPACE = os.path.dirname(os.path.dirname(_FAMILY_ROOT))               # Learning
DEFAULT_POSTS_DIR = os.path.join(
    os.path.dirname(_WORKSPACE), "Hexo-Blog", "blog-demo", "source", "_posts",
)


def encode_share_url(u):
    import base64
    b64 = base64.b64encode(u.encode("utf-8")).decode("ascii")
    return "u!" + b64.rstrip("=").replace("/", "_").replace("+", "-")


def resolve_folder(token, share_url):
    sid = encode_share_url(share_url)
    r = requests.get(
        "%s/shares/%s/driveItem?$select=id,parentReference" % (GRAPH, sid),
        headers={"Authorization": "Bearer " + token}, timeout=60)
    r.raise_for_status()
    item = r.json()
    drive_id = item["parentReference"]["driveId"]
    return "%s/drives/%s/items/%s" % (GRAPH, drive_id, item["id"])


def load_access_token():
    client_id = os.environ.get("ONEDRIVE_CLIENT_ID", "").strip()
    key = os.environ.get("TOKEN_ENC_KEY", "").strip()
    if not client_id or not key:
        raise SystemExit("ONEDRIVE_CLIENT_ID and TOKEN_ENC_KEY are required")
    cipher = Fernet(key.encode("utf-8"))
    enc = os.environ.get("ONEDRIVE_REFRESH_TOKEN_ENC", "").strip()
    if not enc:
        raise SystemExit("ONEDRIVE_REFRESH_TOKEN_ENC is required")
    refresh = cipher.decrypt(enc.encode("utf-8")).decode("utf-8")
    r = requests.post(TOKEN_URL, data={
        "grant_type": "refresh_token",
        "client_id": client_id,
        "refresh_token": refresh,
        "scope": SCOPES,
    }, timeout=30)
    r.raise_for_status()
    return r.json()["access_token"]


def graph_url(base, path):
    return "%s:/%s:" % (base, "/".join(quote(part, safe="") for part in path.split("/")))


def graph_get_text(token, base, path):
    r = requests.get(graph_url(base, path) + "/content",
                     headers={"Authorization": "Bearer " + token}, timeout=60)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    return r.content.decode("utf-8-sig")


def graph_put(token, base, path, content, content_type, etag=None, create=False):
    headers = {"Authorization": "Bearer " + token, "Content-Type": content_type}
    if etag:
        headers["If-Match"] = etag
    elif create:
        headers["If-None-Match"] = "*"
    return requests.put(graph_url(base, path) + "/content", headers=headers,
                        data=content, timeout=180)


def graph_get_etag(token, base, path):
    r = requests.get(graph_url(base, path) + "?$select=eTag",
                     headers={"Authorization": "Bearer " + token}, timeout=60)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    return r.json().get("eTag")


# --------------------------------------------------------------------------
# Hexo parsing
# --------------------------------------------------------------------------
def parse_front_matter(text):
    text = text.lstrip("\ufeff")
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n?", text, re.S)
    if not m:
        return {}, text
    head, body = m.group(1), text[m.end():]
    meta = {}
    key = None
    for raw in head.splitlines():
        if not raw.strip():
            continue
        if raw.startswith((" ", "\t")):
            if key and isinstance(meta.get(key), list):
                item = raw.strip().lstrip("-").strip().strip("'\"")
                if item:
                    meta[key].append(item)
            continue
        if ":" not in raw:
            continue
        key, value = raw.split(":", 1)
        key = key.strip()
        value = value.strip()
        if value == "":
            meta[key] = []
        else:
            value = value.strip("'\"").lstrip("-").strip().strip("'\"")
            if key in ("tags", "categories"):
                meta[key] = [value]
            else:
                meta[key] = value
    return meta, body


def slugify_post_id(name, meta):
    base = re.sub(r"\.md$", "", name, flags=re.I)
    m = re.match(r"^(\d{4}-\d{2}-\d{2})", base)
    date = m.group(1) if m else None
    if not date:
        d = str(meta.get("date") or "")[:10]
        date = d if re.match(r"^\d{4}-\d{2}-\d{2}$", d) else dt.date.today().isoformat()
    return date + "-01"


def build_entry(token, base, posts_dir, filename, meta, body, used_ids, used_links):
    title = str(meta.get("title") or filename).strip()
    date = str(meta.get("date") or "")[:10] or dt.date.today().isoformat()
    abbr = str(meta.get("abbrlink") or "").strip()
    abbr = abbr.strip("'\"")
    if not abbr or abbr in used_links:
        abbr = re.sub(r"[^a-z0-9]", "", filename.lower())[:8] or ("p%04d" % (len(used_links) + 1))
    used_links.add(abbr)

    pid = slugify_post_id(filename, meta)
    if pid in used_ids:
        n = 1
        while "%s-%02d" % (pid, n) in used_ids:
            n += 1
        pid = "%s-%02d" % (pid, n)
    used_ids.add(pid)

    tags = []
    for key in ("tags", "categories"):
        val = meta.get(key)
        if isinstance(val, list):
            tags.extend(str(x).strip() for x in val if str(x).strip())
        elif val:
            tags.append(str(val).strip())
    tags = list(dict.fromkeys(tags))

    # Images: Hexo post_asset_folder stores them next to the .md in a folder
    # named after the .md file (without extension).
    stem = re.sub(r"\.md$", "", filename, flags=re.I)
    img_dir = os.path.join(posts_dir, stem)
    body = body.replace("<!-- more -->", "").strip("\n")

    def replace_img(m):
        alt, ref = m.group(1), m.group(2)
        ref = ref.strip()
        if ref.startswith("http://") or ref.startswith("https://"):
            return m.group(0)
        clean = ref.lstrip("./")
        candidate = clean
        if candidate.startswith(stem + "/"):
            candidate = candidate[len(stem) + 1:]
        local = os.path.join(img_dir, candidate)
        if not os.path.isfile(local):
            print("  WARN: missing image %s" % ref)
            return m.group(0)
        ext = os.path.splitext(candidate)[1].lower() or ".png"
        new_name = "%s-%s" % (abbr, os.path.splitext(candidate)[0] + ext)
        new_name = re.sub(r"[^A-Za-z0-9._-]", "_", new_name)
        uploaded = _ensure_image(token, base, local, new_name)
        if not uploaded:
            print("  WARN: image upload failed %s" % new_name)
            return m.group(0)
        return "![%s](images/%s)" % (alt, new_name)

    body = re.sub(r"!\[([^\]]*)\]\(([^)]+)\)", replace_img, body)

    now = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    plain = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", body)
    plain = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", plain)
    plain = re.sub(r"[#>*`_|\-]+", " ", plain)
    plain = re.sub(r"\s+", " ", plain).strip()
    entry = {
        "id": pid,
        "title": title,
        "date": date,
        "tags": tags,
        "abbrlink": abbr,
        "created": date + "T00:00:00.000Z",
        "modified": now,
        "excerpt": plain[:120],
        "searchText": plain[:2000],
        "images": len(re.findall(r"!\[[^\]]*\]\([^)]*\)", body)),
    }
    password = str(meta.get("password") or "").strip()
    if password:
        entry["password"] = password
    return entry, body


_image_cache = {}


def _ensure_image(token, base, local_path, remote_name):
    if remote_name in _image_cache:
        return True
    if token is None:
        _image_cache[remote_name] = True
        return True
    with open(local_path, "rb") as fh:
        data = fh.read()
    ext = os.path.splitext(remote_name)[1].lower()
    ctype = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
             ".gif": "image/gif", ".webp": "image/webp"}.get(ext, "application/octet-stream")
    for attempt in range(3):
        r = graph_put(token, base, "images/" + remote_name, data, ctype)
        if r.ok:
            _image_cache[remote_name] = True
            return True
        if r.status_code in (429, 500, 502, 503, 504):
            time.sleep(2 * (attempt + 1))
            continue
        print("  image upload failed %s: %s %s" % (remote_name, r.status_code, r.text[:200]))
        return False
    return False


def main():
    source = os.environ.get("HEXO_POSTS_DIR") or DEFAULT_POSTS_DIR
    args = sys.argv[1:]
    if "--source" in args:
        source = args[args.index("--source") + 1]
    dry = os.environ.get("IMPORT_DRY_RUN", "").strip().lower() in ("1", "true", "yes")
    overwrite = os.environ.get("IMPORT_OVERWRITE", "").strip().lower() in ("1", "true", "yes")
    if not os.path.isdir(source):
        raise SystemExit("source dir not found: " + source)

    files = sorted(f for f in os.listdir(source) if f.lower().endswith(".md"))
    print("Found %d Hexo posts in %s" % (len(files), source))

    token = None if dry else load_access_token()
    base = None if dry else resolve_folder(token, BLOG_FOLDER_SHARE_URL)
    index = {"posts": []}
    index_etag = None
    if not dry:
        raw = graph_get_text(token, base, "blog-index.json")
        if raw:
            index = json.loads(raw)
        index_etag = graph_get_etag(token, base, "blog-index.json")

    existing_ids = {p.get("id") for p in index.get("posts", [])}
    existing_links = {str(p.get("abbrlink")) for p in index.get("posts", []) if p.get("abbrlink")}
    used_ids = set(existing_ids)
    used_links = set(existing_links)

    imported = 0
    for filename in files:
        path = os.path.join(source, filename)
        with open(path, "r", encoding="utf-8-sig") as fh:
            text = fh.read()
        meta, body = parse_front_matter(text)
        entry, new_body = build_entry(token, base, source, filename, meta, body, used_ids, used_links)
        pid = entry["id"]
        print("  %s -> id=%s abbrlink=%s tags=%s imgs=%d pw=%s" % (
            filename, pid, entry["abbrlink"], ",".join(entry["tags"]), entry["images"],
            "yes" if entry.get("password") else "no"))
        if pid in existing_ids and not overwrite:
            print("    exists, skipped (set IMPORT_OVERWRITE=1 to replace)")
            continue
        if dry:
            imported += 1
            continue
        r = graph_put(token, base, "posts/%s.md" % pid, new_body.encode("utf-8"),
                      "text/markdown; charset=utf-8")
        if not r.ok:
            raise SystemExit("post upload failed %s: %s %s" % (pid, r.status_code, r.text[:300]))
        index["posts"] = [p for p in index.get("posts", []) if p.get("id") != pid]
        index["posts"].append(entry)
        imported += 1

    if dry:
        print("Dry run: would import %d posts." % imported)
        return
    if imported == 0:
        print("Nothing to import.")
        return
    our_posts = {p["id"]: p for p in index.get("posts", [])}
    for attempt in range(4):
        merged = {"posts": [p for p in index.get("posts", []) if p.get("id") not in our_posts]}
        merged["posts"].extend(our_posts.values())
        merged["posts"].sort(key=lambda p: str(p.get("id") or ""), reverse=True)
        body = ("\ufeff" + json.dumps(merged, ensure_ascii=False, indent=2)).encode("utf-8")
        r = graph_put(token, base, "blog-index.json", body,
                      "application/json; charset=utf-8", etag=index_etag)
        if r.ok:
            print("Imported %d posts; blog-index.json updated." % imported)
            return
        if r.status_code not in (409, 412):
            raise SystemExit("index upload failed: %s %s" % (r.status_code, r.text[:300]))
        time.sleep(1.0 * (attempt + 1))
        raw = graph_get_text(token, base, "blog-index.json")
        index = json.loads(raw) if raw else {"posts": []}
        index_etag = graph_get_etag(token, base, "blog-index.json")
    raise SystemExit("blog-index.json kept changing; retry later")


if __name__ == "__main__":
    main()
