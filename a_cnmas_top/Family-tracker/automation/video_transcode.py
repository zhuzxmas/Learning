#!/usr/bin/env python3
"""Transcode BlogTracker video jobs stored in its shared OneDrive folder."""

import argparse
import base64
import datetime as dt
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from urllib.parse import quote

import requests


GRAPH = "https://graph.microsoft.com/v1.0"
TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
SCOPES = "offline_access Files.ReadWrite.All User.Read"
BLOG_FOLDER_SHARE_URL = (
    "https://1drv.ms/f/c/7f804b34b24d36bb/"
    "IgD_C9X6ML7pSIzB8ZAu2f_4ARA-fo_-qD1BfUXva3Tcegg"
)
HERE = os.path.dirname(os.path.abspath(__file__))
RT_ENC_PATH = os.path.join(HERE, "rt.enc")
MAX_SOURCE_BYTES = 350 * 1024 * 1024
MAX_SOURCE_MIB = MAX_SOURCE_BYTES // (1024 * 1024)
SOURCE_EXTENSIONS = (".mov", ".mp4")
MAX_DURATION_SECONDS = 60 * 60
UPLOAD_CHUNK = 10 * 1024 * 1024  # Multiple of Graph's required 320 KiB.
WECOM_URL = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send"
JOB_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
TRANSIENT = {408, 429, 500, 502, 503, 504}
QUIET = False


def log(message):
    """Per-job detail: printed only in verbose mode (logs are public)."""
    if not QUIET:
        print(message)


class JobError(RuntimeError):
    def __init__(self, message, stage="unknown", retryable=True):
        super().__init__(message)
        self.stage = stage
        self.retryable = retryable


def utcnow():
    return dt.datetime.now(dt.timezone.utc)


def iso(value=None):
    return (value or utcnow()).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_time(value):
    return dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))


def validate_job_id(value):
    value = str(value or "").strip().lower()
    if not JOB_RE.fullmatch(value):
        raise JobError("invalid job id", "manifest", False)
    try:
        uuid.UUID(value)
    except ValueError as exc:
        raise JobError("invalid job id", "manifest", False) from exc
    return value


def safe_path(value, prefixes=None, suffix=None):
    path = str(value or "")
    if (not path or path.startswith(("/", "\\")) or "\\" in path or
            any(part in ("", ".", "..") for part in path.split("/")) or
            any(ord(char) < 32 for char in path)):
        raise JobError("unsafe OneDrive path: %r" % path, "manifest", False)
    if prefixes and not any(path.startswith(prefix) for prefix in prefixes):
        raise JobError("path outside allowed folders: %s" % path, "manifest", False)
    if suffix:
        suffixes = (suffix,) if isinstance(suffix, str) else tuple(suffix)
        if not path.endswith(suffixes):
            raise JobError("unexpected path extension: %s" % path, "manifest", False)
    return path


def enc_path(path):
    return "/".join(quote(part, safe="") for part in safe_path(path).split("/"))


class GraphClient:
    def __init__(self, token, session=None):
        self.session = session or requests.Session()
        self.headers = {"Authorization": "Bearer " + token}
        self.base = None

    def request(self, method, url, attempts=4, **kwargs):
        headers = dict(self.headers)
        headers.update(kwargs.pop("headers", {}))
        last = None
        for attempt in range(attempts):
            try:
                response = self.session.request(method, url, headers=headers, timeout=90, **kwargs)
            except requests.RequestException as exc:
                last = exc
            else:
                if response.status_code not in TRANSIENT:
                    return response
                last = RuntimeError("HTTP %s" % response.status_code)
            if attempt + 1 < attempts:
                time.sleep(attempt + 1)
        raise JobError("Graph request failed: %s" % last, "graph", True)

    def resolve_blog(self):
        encoded = base64.b64encode(BLOG_FOLDER_SHARE_URL.encode()).decode().rstrip("=")
        share_id = "u!" + encoded.replace("/", "_").replace("+", "-")
        response = self.request(
            "GET", "%s/shares/%s/driveItem?$select=id,parentReference" % (GRAPH, share_id))
        self.require(response, "resolve BlogTracker folder")
        item = response.json()
        self.base = "%s/drives/%s/items/%s" % (
            GRAPH, item["parentReference"]["driveId"], item["id"])
        return self.base

    def item_url(self, path, content=False):
        if not self.base:
            raise RuntimeError("BlogTracker folder has not been resolved")
        return "%s:/%s%s" % (self.base, enc_path(path), ":/content" if content else "")

    @staticmethod
    def require(response, action, allowed=()):
        if response.ok or response.status_code in allowed:
            return response
        raise JobError("%s failed: HTTP %s" % (
            action, response.status_code), "graph",
            response.status_code in TRANSIENT)

    def read_bytes(self, path):
        item = self.request("GET", self.item_url(path) + "?$select=eTag")
        if item.status_code == 404:
            return None, None
        self.require(item, "inspect " + path)
        etag = item.json().get("eTag")
        if not etag:
            raise JobError("item omitted ETag: " + path, "graph", True)
        response = self.request("GET", self.item_url(path, True))
        self.require(response, "read " + path)
        return response.content, etag

    def read_json(self, path):
        raw, etag = self.read_bytes(path)
        if raw is None:
            return None, None
        try:
            return json.loads(raw.decode("utf-8-sig")), etag
        except (UnicodeDecodeError, ValueError) as exc:
            raise JobError("invalid JSON in %s: %s" % (path, exc), "manifest", False) from exc

    def put_bytes(self, path, body, etag=None, content_type="application/octet-stream"):
        if not etag:
            raise JobError("refusing unconditional update without ETag: " + path,
                           "graph", False)
        headers = {"Content-Type": content_type, "If-Match": etag}
        response = self.request("PUT", self.item_url(path, True), headers=headers, data=body)
        return response

    def metadata(self, path):
        response = self.request("GET", self.item_url(path) + "?$select=id,size,eTag,cTag")
        if response.status_code == 404:
            return None
        self.require(response, "inspect " + path)
        item = response.json()
        if not item.get("id") or not item.get("eTag"):
            raise JobError("item metadata omitted id or ETag: " + path, "graph", True)
        return item

    def delete_item(self, item):
        item_id, etag = item.get("id"), item.get("eTag")
        if not item_id or not etag:
            raise JobError("refusing unconditional delete without item id and ETag",
                           "cleanup", False)
        drive_root = self.base.rsplit("/items/", 1)[0]
        response = self.request(
            "DELETE", "%s/items/%s" % (drive_root, quote(str(item_id), safe="")),
            headers={"If-Match": etag})
        self.require(response, "delete item", (404, 412))
        return response.status_code not in (404, 412)

    def list_jobs(self):
        url = self.item_url("video-jobs") + ":/children?$select=name,file&$top=200"
        while url:
            response = self.request("GET", url)
            if response.status_code == 404:
                return
            self.require(response, "list video jobs")
            data = response.json()
            for item in data.get("value", []):
                if item.get("file") is not None:
                    yield item
            url = data.get("@odata.nextLink")

    def download(self, path, destination):
        response = self.request("GET", self.item_url(path, True), stream=True)
        self.require(response, "download " + path)
        total = 0
        with open(destination, "wb") as handle:
            for chunk in response.iter_content(1024 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_SOURCE_BYTES:
                    raise JobError("source exceeds %d MiB" % MAX_SOURCE_MIB,
                                   "download", False)
                handle.write(chunk)
        return total

    def upload_large(self, path, filename):
        response = self.request(
            "POST", self.item_url(path) + ":/createUploadSession",
            headers={"Content-Type": "application/json"},
            json={"item": {"@microsoft.graph.conflictBehavior": "replace"}})
        self.require(response, "create upload session")
        upload_url = response.json().get("uploadUrl")
        if not upload_url:
            raise JobError("upload session omitted uploadUrl", "upload", True)
        size = os.path.getsize(filename)
        offset = 0
        recoveries = 0

        def next_offset(payload, fallback):
            ranges = payload.get("nextExpectedRanges") if isinstance(payload, dict) else None
            match = re.fullmatch(r"(\d+)-(?:\d+)?", str(ranges[0])) if ranges else None
            value = int(match.group(1)) if match else fallback
            if value < 0 or value > size:
                raise JobError("upload session returned invalid nextExpectedRanges",
                               "upload", True)
            return value

        def session_status():
            last = None
            for attempt in range(4):
                try:
                    result = self.session.get(upload_url, timeout=90)
                except requests.RequestException as exc:
                    last = exc
                else:
                    if result.status_code == 200:
                        try:
                            return result.json()
                        except ValueError as exc:
                            raise JobError("invalid upload session status: %s" % exc,
                                           "upload", True) from exc
                    last = RuntimeError("HTTP %s" % result.status_code)
                    if result.status_code not in TRANSIENT:
                        break
                if attempt < 3:
                    time.sleep(attempt + 1)
            raise JobError("upload session status failed: %s" % last, "upload", True)

        with open(filename, "rb") as handle:
            while offset < size:
                handle.seek(offset)
                chunk = handle.read(min(UPLOAD_CHUNK, size - offset))
                end = offset + len(chunk) - 1
                # The pre-authorized upload URL must not receive the bearer token.
                try:
                    uploaded = self.session.put(
                        upload_url,
                        headers={"Content-Length": str(len(chunk)),
                                 "Content-Range": "bytes %d-%d/%d" % (offset, end, size)},
                        data=chunk, timeout=180)
                except requests.RequestException:
                    uploaded = None
                if uploaded is not None and uploaded.status_code in (200, 201):
                    try:
                        return uploaded.json()
                    except ValueError as exc:
                        raise JobError("upload completion omitted metadata", "upload", True) from exc
                if uploaded is not None and uploaded.status_code == 202:
                    try:
                        new_offset = next_offset(uploaded.json(), end + 1)
                    except ValueError as exc:
                        raise JobError("invalid upload session response: %s" % exc,
                                       "upload", True) from exc
                    if new_offset == offset:
                        raise JobError("upload session made no progress", "upload", True)
                    offset = new_offset
                    recoveries = 0
                    continue
                if uploaded is not None and uploaded.status_code not in TRANSIENT:
                    raise JobError("upload chunk failed: HTTP %s" % uploaded.status_code,
                                   "upload", False)
                recoveries += 1
                if recoveries > 4:
                    detail = "network error" if uploaded is None else "HTTP %s" % uploaded.status_code
                    raise JobError("upload recovery exhausted after %s" % detail, "upload", True)
                offset = next_offset(session_status(), offset)
                time.sleep(recoveries)
        raise JobError("upload completed without item metadata", "upload", True)


def authenticate(session=None):
    import onedrive_token

    client_id = os.environ.get("ONEDRIVE_CLIENT_ID", "").strip()
    if not client_id:
        raise JobError("ONEDRIVE_CLIENT_ID is required", "auth", False)
    try:
        cipher = onedrive_token.fernet()
        refresh = onedrive_token.load_refresh_token(cipher, legacy_path=RT_ENC_PATH)
    except RuntimeError as exc:
        raise JobError(str(exc), "auth", False) from exc
    access_token, rotated = onedrive_token.redeem(client_id, refresh, scopes=SCOPES)
    if rotated and rotated != refresh:
        onedrive_token.persist_refresh_token(rotated, cipher=cipher)
    return access_token


def validate_manifest(manifest, job_id):
    if not isinstance(manifest, dict) or manifest.get("version") != 1:
        raise JobError("manifest version must be 1", "manifest", False)
    if validate_job_id(manifest.get("jobId")) != job_id:
        raise JobError("manifest jobId mismatch", "manifest", False)
    source = manifest.get("source") or {}
    output = manifest.get("output") or {}
    source_path = safe_path(source.get("path"), ("video/source/",), SOURCE_EXTENSIONS)
    if source_path not in tuple("video/source/%s%s" % (job_id, ext) for ext in SOURCE_EXTENSIONS):
        raise JobError("source path does not match job id", "manifest", False)
    expected_output = "video/%s.mp4" % job_id
    if safe_path(output.get("path"), ("video/",), ".mp4") != expected_output:
        raise JobError("output path does not match job id", "manifest", False)
    try:
        declared_size = int(source.get("size"))
    except (TypeError, ValueError) as exc:
        raise JobError("invalid source size", "manifest", False) from exc
    if declared_size <= 0 or declared_size > MAX_SOURCE_BYTES:
        raise JobError("source size must be between 1 byte and %d MiB" % MAX_SOURCE_MIB,
                       "manifest", False)
    if not source.get("id") or not source.get("eTag"):
        raise JobError("source identity is missing", "manifest", False)
    target = manifest.get("target") or {}
    kind = target.get("kind")
    if kind == "blog-post":
        required = ("id",)
    elif kind == "blog-comment":
        required = ("articleId", "id")
    elif kind == "forum-post":
        required = ("topicId", "id")
    else:
        raise JobError("unsupported target kind", "manifest", False)
    if any(not isinstance(target.get(key), str) or not target[key] for key in required):
        raise JobError("target identifiers are missing", "manifest", False)
    target_id = target["id"] if kind == "blog-post" else target[
        "articleId" if kind == "blog-comment" else "topicId"]
    if "/" in target_id or "\\" in target_id or target_id in (".", ".."):
        raise JobError("unsafe target identifier", "manifest", False)
    expected_target = {
        "blog-post": "posts/%s.md" % target_id,
        "blog-comment": "comments/%s.json" % target_id,
        "forum-post": "forum/%s.json" % target_id,
    }[kind]
    if safe_path(target.get("path")) != expected_target:
        raise JobError("target path does not match target id", "manifest", False)
    marker = "@[video-pending](%s)" % job_id
    final_ref = "@[video](video/%s.mp4)" % job_id
    if "marker" in manifest and manifest.get("marker") != marker:
        raise JobError("manifest marker mismatch", "manifest", False)
    if "finalRef" in manifest and manifest.get("finalRef") != final_ref:
        raise JobError("manifest finalRef mismatch", "manifest", False)
    return manifest


def update_manifest(graph, job_id, changes):
    path = "video-jobs/%s.json" % job_id
    for attempt in range(5):
        data, etag = graph.read_json(path)
        if data is None:
            raise JobError("manifest not found", "manifest", False)
        data.update(changes(data) if callable(changes) else changes)
        response = graph.put_bytes(
            path, ("\ufeff" + json.dumps(data, ensure_ascii=False, indent=2)).encode(), etag,
            "application/json; charset=utf-8")
        if response.ok:
            return data
        if response.status_code in (409, 412):
            time.sleep(0.2 * (attempt + 1))
            continue
        graph.require(response, "update manifest")
    raise JobError("manifest has repeated ETag conflicts", "manifest", True)


def probe_video(filename):
    try:
        result = subprocess.run([
            "ffprobe", "-v", "error", "-show_entries", "format=duration,size",
            "-of", "json", filename], check=True, capture_output=True, text=True, timeout=60)
        data = json.loads(result.stdout).get("format") or {}
        duration, size = float(data["duration"]), int(data["size"])
    except (OSError, subprocess.SubprocessError, ValueError, KeyError) as exc:
        raise JobError("ffprobe rejected source: %s" % exc, "probe", False) from exc
    if size > MAX_SOURCE_BYTES or duration <= 0 or duration > MAX_DURATION_SECONDS:
        raise JobError("video must be <=%d MiB and <=60 minutes" % MAX_SOURCE_MIB,
                       "probe", False)
    return duration, size


UNUSABLE_AUDIO_CODECS = ("", "none", "unknown", "data")


def probe_audio_streams(filename):
    """List audio streams from ffprobe; [] on failure."""
    try:
        result = subprocess.run([
            "ffprobe", "-v", "error", "-select_streams", "a",
            "-show_entries", "stream=index,codec_name,codec_tag_string,channels,sample_rate",
            "-of", "json", filename],
            check=True, capture_output=True, text=True, timeout=60)
        streams = json.loads(result.stdout).get("streams") or []
    except (OSError, subprocess.SubprocessError, ValueError, TypeError):
        return []
    return [stream for stream in streams if isinstance(stream, dict)]


def usable_audio_index(filename):
    """Return the first audio stream index with a real decoder.

    Some phone recordings carry an audio track whose codec is reported as
    "none"; mapping it makes ffmpeg fail with "no decoder found for: none".
    Returns False when ffprobe succeeded but no usable audio stream exists,
    and None when ffprobe itself failed (callers fall back to -map 0:a?).
    """
    try:
        result = subprocess.run([
            "ffprobe", "-v", "error", "-select_streams", "a",
            "-show_entries", "stream=index,codec_name", "-of", "json", filename],
            check=True, capture_output=True, text=True, timeout=60)
        streams = json.loads(result.stdout).get("streams") or []
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    for stream in streams:
        codec = str(stream.get("codec_name") or "").strip().lower()
        if codec not in UNUSABLE_AUDIO_CODECS:
            try:
                return int(stream["index"])
            except (KeyError, TypeError, ValueError):
                continue
    return False


def _ffmpeg_command(source, output, audio):
    """Build the ffmpeg command.

    audio:
      int          -> map that audio stream and re-encode to AAC
      None         -> map any audio (-map 0:a?) and re-encode to AAC
      "copy"       -> map the first audio stream and copy it (keep sound as-is)
      False        -> no audio at all (-an)
    """
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", source,
        "-map", "0:v:0"]
    if audio is False:
        command += ["-an"]
    elif audio == "copy":
        command += ["-map", "0:a:0", "-c:a", "copy"]
    elif audio is None:
        command += ["-map", "0:a?"]
    else:
        command += ["-map", "0:%d" % audio]
    command += [
        "-vf",
        "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p"]
    if audio is not False and audio != "copy":
        command += ["-c:a", "aac", "-b:a", "128k"]
    command += ["-movflags", "+faststart", output]
    return command


def transcode(source, output):
    audio_index = usable_audio_index(source)
    if audio_index is False:
        # There is audio, but ffprobe reported no decodable codec. Try to keep
        # the original sound by copying the audio stream before dropping it.
        attempts = ["copy", False]
    elif audio_index is None:
        attempts = [None, "copy", False]
    else:
        attempts = [audio_index, "copy", False]
    last = None
    for attempt in attempts:
        try:
            subprocess.run(_ffmpeg_command(source, output, attempt), check=True, timeout=120 * 60)
            if attempt is False:
                log("WARN: audio could not be kept; transcoded video without audio "
                    "(audio streams: %s)" % probe_audio_streams(source))
            return
        except (OSError, subprocess.SubprocessError) as exc:
            last = exc
    raise JobError("ffmpeg failed: %s" % last, "transcode", True)


def replace_target_reference(graph, manifest, job_id):
    target = manifest["target"]
    path = target["path"]
    marker = "@[video-pending](%s)" % job_id
    final_ref = "@[video](video/%s.mp4)" % job_id
    for attempt in range(5):
        raw, etag = graph.read_bytes(path)
        if raw is None:
            raise JobError("target file not found", "reference", False)
        try:
            text = raw.decode("utf-8-sig")
            if target["kind"] == "blog-post":
                current = text
                if final_ref in current and marker not in current:
                    return False
                if current.count(marker) != 1:
                    raise JobError("target must contain exactly one pending marker", "reference", False)
                body = current.replace(marker, final_ref, 1).encode()
                content_type = "text/markdown; charset=utf-8"
            else:
                document = json.loads(text)
                records = document.get("comments" if target["kind"] == "blog-comment" else "posts")
                if not isinstance(records, list):
                    raise JobError("target records array is missing", "reference", False)
                record = next((item for item in records if isinstance(item, dict) and
                               str(item.get("id")) == target["id"]), None)
                if not record:
                    raise JobError("target record id not found", "reference", False)
                if target["kind"] == "blog-comment" and str(document.get("articleId")) != target["articleId"]:
                    raise JobError("comment articleId mismatch", "reference", False)
                topic = document.get("topic") or {}
                if target["kind"] == "forum-post" and str(topic.get("id")) != target["topicId"]:
                    raise JobError("forum topicId mismatch", "reference", False)
                current = record.get("content")
                if not isinstance(current, str):
                    raise JobError("target content is missing", "reference", False)
                if final_ref in current and marker not in current:
                    return False
                if current.count(marker) != 1:
                    raise JobError("target must contain exactly one pending marker", "reference", False)
                record["content"] = current.replace(marker, final_ref, 1)
                body = ("\ufeff" + json.dumps(document, ensure_ascii=False, indent=2)).encode()
                content_type = "application/json; charset=utf-8"
        except (UnicodeDecodeError, ValueError) as exc:
            raise JobError("invalid target document: %s" % exc, "reference", False) from exc
        response = graph.put_bytes(path, body, etag, content_type)
        if response.ok:
            if not target_has_final_ref(graph, manifest, job_id):
                raise JobError("reference write verification failed", "verify", True)
            return True
        if response.status_code in (409, 412):
            time.sleep(0.2 * (attempt + 1))
            continue
        graph.require(response, "update target reference")
    raise JobError("target has repeated ETag conflicts", "reference", True)


def target_has_final_ref(graph, manifest, job_id):
    target = manifest["target"]
    raw, _ = graph.read_bytes(target["path"])
    if raw is None:
        return False
    final_ref = "@[video](video/%s.mp4)" % job_id
    try:
        text = raw.decode("utf-8-sig")
        if target["kind"] == "blog-post":
            return final_ref in text
        document = json.loads(text)
        if target["kind"] == "blog-comment":
            if str(document.get("articleId")) != target["articleId"]:
                return False
            records = document.get("comments")
        else:
            if str((document.get("topic") or {}).get("id")) != target["topicId"]:
                return False
            records = document.get("posts")
        if not isinstance(records, list):
            return False
        record = next((item for item in records if isinstance(item, dict) and
                       str(item.get("id")) == target["id"]), None)
        return bool(record and isinstance(record.get("content"), str) and
                    final_ref in record["content"])
    except (UnicodeDecodeError, ValueError):
        return False


def output_matches_manifest(metadata, manifest):
    expected = manifest.get("output") or {}
    base_matches = bool(metadata and int(metadata.get("size") or 0) > 0 and
                        expected.get("id") and metadata.get("id") == expected["id"] and
                        int(metadata.get("size")) == int(expected.get("size") or 0))
    expected_ctag = expected.get("cTag")
    return base_matches and (not expected_ctag or metadata.get("cTag") == expected_ctag)


def source_matches_manifest(metadata, manifest):
    expected = manifest.get("source") or {}
    base_matches = bool(metadata and metadata.get("id") == expected.get("id") and
                        int(metadata.get("size") or 0) == int(expected.get("size") or 0))
    expected_ctag = expected.get("cTag")
    return base_matches and (not expected_ctag or metadata.get("cTag") == expected_ctag)


def notify(success, job_id, detail=""):
    key = os.environ.get("QY_WECHAT_API_KEY", "").strip()
    if not key:
        print("WARN: QY_WECHAT_API_KEY not set; skipping notification")
        return False
    title = "视频转码完成" if success else "视频转码失败"
    content = "### %s\n\n**任务：** %s" % (title, job_id)
    if detail:
        content += "\n\n**详情：** %s" % re.sub(r"\s+", " ", str(detail))[:500]
    try:
        response = requests.post(WECOM_URL, params={"key": key},
                                 json={"msgtype": "markdown", "markdown": {"content": content}},
                                 timeout=20)
        result = response.json()
        if not response.ok or result.get("errcode") != 0:
            print("WARN: WeCom notification failed: %s %s" % (response.status_code, result))
            return False
        return True
    except Exception as exc:
        print("WARN: WeCom notification failed: %s" % exc)
        return False


def process_job(graph, job_id):
    path = "video-jobs/%s.json" % job_id
    manifest = None
    try:
        manifest, _ = graph.read_json(path)
        if manifest is None:
            raise JobError("manifest not found", "manifest", False)
        validate_manifest(manifest, job_id)
        output_metadata = graph.metadata(manifest["output"]["path"])
        output_ready = output_matches_manifest(output_metadata, manifest)
        reference_ready = output_ready and target_has_final_ref(graph, manifest, job_id)
        if manifest.get("status") == "completed" and reference_ready:
            log("Job %s is already completed." % job_id)
            return manifest
        if manifest.get("status") == "completed":
            # Completed earlier, but the target reference was overwritten (for
            # example by a stale client write). The output is still valid, so
            # only restore the reference and notify again.
            if not output_ready:
                raise JobError("completed job output is missing or changed", "verify", False)
            log("Job %s completed earlier but the target reference is missing; restoring it." % job_id)
            manifest = update_manifest(graph, job_id, {
                "status": "updating-reference", "stage": "reference", "lastError": None})
        elif manifest.get("status") not in ("bound", "failed", "processing", "transcoding", "uploading", "updating-reference"):
            raise JobError("manifest status is not processable", "manifest", False)
        if reference_ready:
            completed = utcnow()
            result = update_manifest(graph, job_id, {
                "status": "completed", "stage": "completed", "completedAt": iso(completed),
                "cleanupEligibleAt": iso(completed + dt.timedelta(days=7)), "retryable": False,
                "lastError": None})
            notify(True, job_id)
            return result
        if not output_ready:
            source_metadata = graph.metadata(manifest["source"]["path"])
            if not source_matches_manifest(source_metadata, manifest):
                raise JobError("source identity does not match manifest", "download", False)
            update_manifest(graph, job_id, {"status": "processing", "stage": "download",
                                           "startedAt": manifest.get("startedAt") or iso(),
                                           "lastError": None})
            with tempfile.TemporaryDirectory(prefix="video-transcode-") as temp:
                source = os.path.join(temp, "source")
                output = os.path.join(temp, "output.mp4")
                downloaded = graph.download(manifest["source"]["path"], source)
                if downloaded != int(manifest["source"]["size"]):
                    raise JobError("downloaded size differs from manifest", "download", False)
                probe_video(source)
                update_manifest(graph, job_id, {"status": "transcoding", "stage": "transcode"})
                transcode(source, output)
                probe_video(output)
                update_manifest(graph, job_id, {"status": "uploading", "stage": "upload"})
                uploaded = graph.upload_large(manifest["output"]["path"], output)
                output_metadata = graph.metadata(manifest["output"]["path"])
                if (not output_metadata or int(output_metadata.get("size") or 0) <= 0 or
                        uploaded.get("id") != output_metadata.get("id")):
                    raise JobError("uploaded output metadata mismatch", "verify", True)
                output_record = dict(manifest["output"], id=output_metadata["id"],
                                      eTag=output_metadata["eTag"],
                                      cTag=output_metadata.get("cTag"),
                                      size=int(output_metadata["size"]))
                manifest = update_manifest(graph, job_id, {"output": output_record})
        output_metadata = graph.metadata(manifest["output"]["path"])
        if not output_matches_manifest(output_metadata, manifest):
            raise JobError("uploaded output identity does not match manifest", "verify", True)
        update_manifest(graph, job_id, {"status": "updating-reference", "stage": "reference"})
        replace_target_reference(graph, manifest, job_id)
        if not target_has_final_ref(graph, manifest, job_id):
            raise JobError("final reference verification failed", "verify", True)
        completed = utcnow()
        result = update_manifest(graph, job_id, {
            "status": "completed", "stage": "completed", "completedAt": iso(completed),
            "cleanupEligibleAt": iso(completed + dt.timedelta(days=7)), "retryable": False,
            "lastError": None})
        notify(True, job_id)
        return result
    except Exception as exc:
        error = exc if isinstance(exc, JobError) else JobError(str(exc), "unexpected", True)
        try:
            update_manifest(graph, job_id, {"status": "failed", "stage": error.stage,
                                           "retryable": error.retryable,
                                           "lastError": str(error)[:1000], "failedAt": iso()})
        except Exception as status_exc:
            print("WARN: could not persist failed status: %s" % status_exc)
        notify(False, job_id, error)
        raise error


def cleanup(graph, now=None, limit=100):
    now = now or utcnow()
    handled = 0
    scanned = 0
    for item in graph.list_jobs() or []:
        if handled >= limit:
            break
        name = str(item.get("name") or "")
        if not re.fullmatch(r"[0-9a-f-]{36}\.json", name):
            continue
        scanned += 1
        job_id = name[:-5]
        try:
            validate_job_id(job_id)
            manifest_path = "video-jobs/" + name
            manifest, _ = graph.read_json(manifest_path)
            validate_manifest(manifest, job_id)
            if manifest.get("status") != "completed" or not manifest.get("cleanupEligibleAt"):
                continue
            if parse_time(manifest["cleanupEligibleAt"]) > now:
                continue
            completed = parse_time(manifest.get("completedAt"))
            source_item = graph.metadata(manifest["source"]["path"])
            output_item = graph.metadata(manifest["output"]["path"])
            manifest_item = graph.metadata(manifest_path)
            if not manifest_item:
                continue
            if source_item:
                if not source_matches_manifest(source_item, manifest):
                    log("WARN: cleanup skipped %s: source identity mismatch" % job_id)
                    continue
                if not output_matches_manifest(output_item, manifest):
                    log("WARN: cleanup skipped %s: output identity mismatch" % job_id)
                    continue
                if not target_has_final_ref(graph, manifest, job_id):
                    log("WARN: cleanup skipped %s: final reference missing" % job_id)
                    continue
                if not graph.delete_item(source_item):
                    log("WARN: cleanup skipped %s: source changed concurrently" % job_id)
                    continue
                update_manifest(graph, job_id, {"sourceDeletedAt": iso(now), "stage": "cleaned"})
                handled += 1
            elif completed + dt.timedelta(days=30) <= now:
                # A manifest is deleted only after the source is known absent and the
                # completed job has survived a 30-day audit window.
                if (manifest.get("sourceDeletedAt") and
                        output_matches_manifest(output_item, manifest) and
                        target_has_final_ref(graph, manifest, job_id)):
                    if graph.delete_item(manifest_item):
                        handled += 1
        except Exception as exc:
            log("WARN: cleanup skipped %s: %s" % (name, type(exc).__name__))
    print("Cleanup: changed %d job(s), scanned %d." % (handled, scanned))
    return handled


def main(argv=None):
    global QUIET
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--job-id")
    group.add_argument("--cleanup", action="store_true")
    parser.add_argument(
        "--quiet", action="store_true",
        help="print one summary line instead of per-job detail (public logs)")
    args = parser.parse_args(argv)
    QUIET = bool(args.quiet)
    try:
        graph = GraphClient(authenticate())
        graph.resolve_blog()
        if args.cleanup:
            cleanup(graph)
        else:
            job_id = validate_job_id(args.job_id)
            process_job(graph, job_id)
            print("Transcode: completed")
    except Exception as exc:
        stage = getattr(exc, "stage", "unknown")
        if QUIET:
            print("ERROR: video job failed (stage=%s)" % stage, file=sys.stderr)
        else:
            print("ERROR: %s" % exc, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
