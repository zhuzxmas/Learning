import datetime as dt
import io
import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))
import video_transcode as vt


JOB = "123e4567-e89b-42d3-a456-426614174000"
MARKER = "@[video-pending](%s)" % JOB
FINAL = "@[video](video/%s.mp4)" % JOB


def manifest(kind="blog-post"):
    targets = {
        "blog-post": {"kind": kind, "path": "posts/p.md", "id": "p"},
        "blog-comment": {"kind": kind, "path": "comments/p.json", "articleId": "p", "id": "c"},
        "forum-post": {"kind": kind, "path": "forum/t.json", "topicId": "t", "id": "r"},
    }
    return {"version": 1, "jobId": JOB, "status": "bound",
            "source": {"path": "video/source/%s.mov" % JOB, "size": 10,
                       "originalName": "clip.mov", "id": "source-id", "eTag": '"source-etag"'},
            "output": {"path": "video/%s.mp4" % JOB}, "target": targets[kind]}


class Response:
    def __init__(self, status=200, body=b"", data=None):
        self.status_code = status
        self.ok = 200 <= status < 300
        self.content = body
        self.text = body.decode(errors="replace") if isinstance(body, bytes) else str(body)
        self._data = data

    def json(self):
        if self._data is not None:
            return self._data
        return json.loads(self.content)


class ReferenceGraph:
    def __init__(self, data, conflicts=0):
        self.data = data
        self.conflicts = conflicts
        self.puts = 0

    def read_bytes(self, _path):
        body = self.data if isinstance(self.data, bytes) else self.data.encode()
        return body, '"etag-%d"' % self.puts

    def put_bytes(self, _path, body, _etag, _content_type):
        self.puts += 1
        if self.conflicts:
            self.conflicts -= 1
            return Response(412)
        self.data = body
        return Response(200)


class VideoTranscodeTests(unittest.TestCase):
    @staticmethod
    def with_output(data, item_id="output", etag='"out-etag"', size=20, ctag=None):
        record = {"id": item_id, "eTag": etag, "size": size}
        if ctag is not None:
            record["cTag"] = ctag
        data["output"].update(record)
        return record

    def test_blog_reference_exact_replacement(self):
        graph = ReferenceGraph(("before %s after" % MARKER).encode())
        self.assertTrue(vt.replace_target_reference(graph, manifest(), JOB))
        self.assertEqual(graph.data.decode(), "before %s after" % FINAL)

    def test_comment_updates_only_selected_content(self):
        doc = {"articleId": "p", "modified": "unchanged", "comments": [
            {"id": "other", "content": MARKER}, {"id": "c", "content": "x " + MARKER}]}
        graph = ReferenceGraph(json.dumps(doc))
        vt.replace_target_reference(graph, manifest("blog-comment"), JOB)
        saved = json.loads(graph.data.decode("utf-8-sig"))
        self.assertEqual(saved["comments"][0]["content"], MARKER)
        self.assertEqual(saved["comments"][1]["content"], "x " + FINAL)
        self.assertEqual(saved["modified"], "unchanged")

    def test_forum_reference_retries_etag_conflict(self):
        doc = {"topic": {"id": "t"}, "posts": [{"id": "r", "content": MARKER}]}
        graph = ReferenceGraph(json.dumps(doc), conflicts=2)
        with mock.patch.object(vt.time, "sleep"):
            vt.replace_target_reference(graph, manifest("forum-post"), JOB)
        self.assertEqual(graph.puts, 3)
        self.assertIn(FINAL, graph.data.decode("utf-8-sig"))

    def test_reference_is_idempotent(self):
        graph = ReferenceGraph(FINAL)
        self.assertFalse(vt.replace_target_reference(graph, manifest(), JOB))
        self.assertEqual(graph.puts, 0)

    def test_final_reference_is_checked_only_in_selected_record(self):
        doc = {"articleId": "p", "comments": [
            {"id": "other", "content": FINAL}, {"id": "c", "content": MARKER}]}
        graph = ReferenceGraph(json.dumps(doc))
        self.assertFalse(vt.target_has_final_ref(graph, manifest("blog-comment"), JOB))
        doc["comments"][1]["content"] = FINAL
        graph.data = json.dumps(doc)
        self.assertTrue(vt.target_has_final_ref(graph, manifest("blog-comment"), JOB))

    def test_write_verification_reuses_precise_target_check(self):
        doc = {"articleId": "p", "comments": [
            {"id": "other", "content": FINAL}, {"id": "c", "content": MARKER}]}
        graph = ReferenceGraph(json.dumps(doc))
        with mock.patch.object(vt, "target_has_final_ref", return_value=False) as verify:
            with self.assertRaisesRegex(vt.JobError, "verification failed"):
                vt.replace_target_reference(graph, manifest("blog-comment"), JOB)
        verify.assert_called_once_with(graph, manifest("blog-comment"), JOB)

    def test_path_validation_rejects_traversal_and_wrong_contract_paths(self):
        for path in ("../posts/a.md", "/posts/a.md", "posts\\a.md", "posts//a.md"):
            with self.assertRaises(vt.JobError):
                vt.safe_path(path, ("posts/",), ".md")
        bad = manifest()
        bad["source"]["path"] = "video/source/other.mov"
        with self.assertRaises(vt.JobError):
            vt.validate_manifest(bad, JOB)

    def test_manifest_accepts_mp4_sources_for_compression(self):
        data = manifest()
        data["source"]["path"] = "video/source/%s.mp4" % JOB
        data["source"]["originalName"] = "clip.mp4"
        vt.validate_manifest(data, JOB)
        data["source"]["path"] = "video/source/%s.webm" % JOB
        with self.assertRaises(vt.JobError):
            vt.validate_manifest(data, JOB)
        data["source"]["path"] = "video/source/other.mp4"
        with self.assertRaises(vt.JobError):
            vt.validate_manifest(data, JOB)

    def test_source_limit_is_350_mib(self):
        self.assertEqual(vt.MAX_SOURCE_BYTES, 350 * 1024 * 1024)
        data = manifest()
        data["source"]["size"] = vt.MAX_SOURCE_BYTES + 1
        with self.assertRaisesRegex(vt.JobError, "350 MiB"):
            vt.validate_manifest(data, JOB)
        data["source"]["size"] = vt.MAX_SOURCE_BYTES
        vt.validate_manifest(data, JOB)

    def test_content_identity_uses_ctag_instead_of_mutable_etag(self):
        data = manifest()
        data["source"]["cTag"] = '"source-content"'
        metadata = {
            "id": "source-id", "size": 10,
            "eTag": '"new-metadata-version"', "cTag": '"source-content"',
        }
        self.assertTrue(vt.source_matches_manifest(metadata, data))
        metadata["cTag"] = '"different-content"'
        self.assertFalse(vt.source_matches_manifest(metadata, data))

    def test_legacy_identity_without_ctag_falls_back_to_id_and_size(self):
        data = manifest()
        metadata = {
            "id": "source-id", "size": 10,
            "eTag": '"new-metadata-version"', "cTag": '"source-content"',
        }
        self.assertTrue(vt.source_matches_manifest(metadata, data))

    def test_output_identity_uses_ctag_when_recorded(self):
        data = manifest()
        metadata = self.with_output(data, ctag='"output-content"')
        metadata = dict(metadata, eTag='"new-metadata-version"')
        self.assertTrue(vt.output_matches_manifest(metadata, data))
        metadata["cTag"] = '"different-content"'
        self.assertFalse(vt.output_matches_manifest(metadata, data))

    def test_manifest_target_path_and_optional_refs_are_canonical(self):
        for field, value in (("path", "posts/other.md"),
                             ("marker", "@[video-pending](other)"),
                             ("finalRef", "@[video](video/other.mp4)")):
            bad = manifest()
            if field == "path":
                bad["target"][field] = value
            else:
                bad[field] = value
            with self.subTest(field=field), self.assertRaises(vt.JobError):
                vt.validate_manifest(bad, JOB)
        good = manifest()
        good.update({"marker": MARKER, "finalRef": FINAL})
        self.assertIs(vt.validate_manifest(good, JOB), good)

    def test_graph_refuses_missing_etag_on_read_and_update(self):
        session = mock.Mock()
        session.request.return_value = Response(200, data={})
        graph = vt.GraphClient("token", session)
        graph.base = "https://graph.test/drives/d/items/root"
        with self.assertRaisesRegex(vt.JobError, "omitted ETag"):
            graph.read_bytes("posts/p.md")
        with self.assertRaisesRegex(vt.JobError, "unconditional update"):
            graph.put_bytes("posts/p.md", b"x")
        self.assertEqual(session.request.call_count, 1)

    @mock.patch.object(vt, "notify")
    @mock.patch.object(vt, "replace_target_reference")
    @mock.patch.object(vt, "transcode")
    @mock.patch.object(vt, "probe_video", return_value=(1, 10))
    @mock.patch.object(vt, "update_manifest")
    def test_completed_job_is_idempotent(self, update, _probe, _transcode, _replace, notify):
        data = manifest()
        data.update({"status": "completed"})
        output = self.with_output(data)
        graph = mock.Mock()
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.return_value = output
        with mock.patch.object(vt, "target_has_final_ref", return_value=True):
            self.assertIs(vt.process_job(graph, JOB), data)
        update.assert_not_called()
        notify.assert_not_called()

    @mock.patch.object(vt, "notify")
    @mock.patch.object(vt, "replace_target_reference")
    @mock.patch.object(vt, "transcode")
    @mock.patch.object(vt, "probe_video", return_value=(1, 10))
    @mock.patch.object(vt, "update_manifest")
    def test_completed_job_with_lost_reference_is_repaired(self, update, _probe, transcode, replace, notify):
        # A stale client write can turn @[video](...) back into the pending
        # marker after the job completed; the output is valid, so restore it.
        data = manifest()
        data.update({"status": "completed", "completedAt": "2026-01-01T00:00:00Z"})
        output = self.with_output(data)
        graph = mock.Mock()
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.return_value = output
        update.side_effect = lambda _graph, _job, changes: dict(data, **changes)
        with mock.patch.object(vt, "target_has_final_ref", side_effect=[False, True]):
            result = vt.process_job(graph, JOB)
        transcode.assert_not_called()
        graph.download.assert_not_called()
        replace.assert_called_once()
        self.assertEqual(result["status"], "completed")
        notify.assert_called_once_with(True, JOB)

    @mock.patch.object(vt, "notify")
    @mock.patch.object(vt, "replace_target_reference")
    @mock.patch.object(vt, "transcode")
    @mock.patch.object(vt, "update_manifest")
    def test_existing_output_resumes_at_reference(self, update, transcode, replace, notify):
        data = manifest()
        data["status"] = "failed"
        output = self.with_output(data)
        graph = mock.Mock()
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.return_value = output
        update.side_effect = lambda _graph, _job, changes: dict(data, **changes)
        with mock.patch.object(vt, "target_has_final_ref", side_effect=[False, True]):
            result = vt.process_job(graph, JOB)
        transcode.assert_not_called()
        graph.download.assert_not_called()
        replace.assert_called_once_with(graph, data, JOB)
        self.assertEqual(result["status"], "completed")
        notify.assert_called_once_with(True, JOB)

    @mock.patch.object(vt, "notify")
    @mock.patch.object(vt, "transcode")
    @mock.patch.object(vt, "probe_video", return_value=(1, 10))
    @mock.patch.object(vt, "update_manifest")
    def test_unrecorded_existing_output_is_not_trusted(self, update, _probe, transcode, _notify):
        data = manifest()
        data["status"] = "failed"
        graph = mock.Mock()
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.side_effect = [
            {"id": "foreign", "eTag": '"f"', "size": 99},
            {"id": "source-id", "eTag": '"source-etag"', "size": 10},
        ]
        graph.download.side_effect = vt.JobError("stop", "download", False)
        update.side_effect = lambda _graph, _job, changes: dict(data, **changes)
        with self.assertRaisesRegex(vt.JobError, "stop"):
            vt.process_job(graph, JOB)
        graph.download.assert_called_once()
        transcode.assert_not_called()

    def test_cleanup_requires_expiry_output_and_final_reference(self):
        data = manifest()
        data.update({"status": "completed", "completedAt": "2026-01-01T00:00:00Z",
                     "cleanupEligibleAt": "2026-01-08T00:00:00Z"})
        graph = mock.Mock()
        graph.list_jobs.return_value = [{"name": JOB + ".json", "file": {}}]
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.side_effect = [
            {"id": "source-id", "eTag": '"source-etag"', "size": 10}, None,
            {"id": "manifest", "eTag": '"m"', "size": 10}]
        with mock.patch.object(vt, "target_has_final_ref", return_value=True):
            self.assertEqual(vt.cleanup(graph, dt.datetime(2026, 2, 1, tzinfo=dt.timezone.utc)), 0)
        graph.delete.assert_not_called()

    def test_cleanup_deletes_source_and_marks_manifest(self):
        data = manifest()
        data.update({"status": "completed", "completedAt": "2026-01-01T00:00:00Z",
                     "cleanupEligibleAt": "2026-01-08T00:00:00Z"})
        output = self.with_output(data)
        source = {"id": "source-id", "eTag": '"source-etag"', "size": 10}
        graph = mock.Mock()
        graph.list_jobs.return_value = [{"name": JOB + ".json", "file": {}}]
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.side_effect = [source, output,
                                      {"id": "manifest", "eTag": '"m"', "size": 10}]
        graph.delete_item.return_value = True
        with mock.patch.object(vt, "target_has_final_ref", return_value=True), \
                mock.patch.object(vt, "update_manifest") as update:
            self.assertEqual(vt.cleanup(graph, dt.datetime(2026, 2, 1, tzinfo=dt.timezone.utc)), 1)
        graph.delete_item.assert_called_once_with(source)
        self.assertIn("sourceDeletedAt", update.call_args.args[2])

    def test_cleanup_skips_source_when_conditional_delete_conflicts(self):
        data = manifest()
        data.update({"status": "completed", "completedAt": "2026-01-01T00:00:00Z",
                     "cleanupEligibleAt": "2026-01-08T00:00:00Z"})
        output = self.with_output(data)
        source = {"id": "source-id", "eTag": '"source-etag"', "size": 10}
        graph = mock.Mock()
        graph.list_jobs.return_value = [{"name": JOB + ".json", "file": {}}]
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.side_effect = [source, output,
                                      {"id": "manifest", "eTag": '"m"', "size": 10}]
        graph.delete_item.return_value = False
        with mock.patch.object(vt, "target_has_final_ref", return_value=True), \
                mock.patch.object(vt, "update_manifest") as update:
            self.assertEqual(vt.cleanup(graph, dt.datetime(2026, 2, 1, tzinfo=dt.timezone.utc)), 0)
        update.assert_not_called()

    def test_cleanup_manifest_needs_30_days_and_source_deleted_marker(self):
        data = manifest()
        data.update({"status": "completed", "completedAt": "2026-01-01T00:00:00Z",
                     "cleanupEligibleAt": "2026-01-08T00:00:00Z", "sourceDeletedAt": "2026-01-08T00:00:00Z"})
        output = self.with_output(data)
        manifest_item = {"id": "manifest", "eTag": '"m"', "size": 10}
        graph = mock.Mock()
        graph.list_jobs.return_value = [{"name": JOB + ".json", "file": {}}]
        graph.read_json.return_value = (data, '"e"')
        graph.metadata.side_effect = [None, output, manifest_item]
        graph.delete_item.return_value = True
        with mock.patch.object(vt, "target_has_final_ref", return_value=True):
            self.assertEqual(vt.cleanup(graph, dt.datetime(2026, 2, 2, tzinfo=dt.timezone.utc)), 1)
        graph.delete_item.assert_called_once_with(manifest_item)

    def test_conditional_delete_uses_item_id_and_if_match_and_skips_412(self):
        session = mock.Mock()
        session.request.return_value = Response(412)
        graph = vt.GraphClient("token", session)
        graph.base = "https://graph.test/drives/d/items/root"
        self.assertFalse(graph.delete_item({"id": "item/1", "eTag": '"etag"'}))
        _, url = session.request.call_args.args[:2]
        self.assertTrue(url.endswith("/items/item%2F1"))
        self.assertEqual(session.request.call_args.kwargs["headers"]["If-Match"], '"etag"')

    def test_upload_202_seeks_to_server_offset_without_bearer(self):
        session = mock.Mock()
        session.request.return_value = Response(200, data={"uploadUrl": "https://upload.test/session"})
        session.put.side_effect = [
            Response(202, data={"nextExpectedRanges": ["3-"]}),
            Response(201, data={"id": "out"}),
        ]
        graph = vt.GraphClient("secret", session)
        graph.base = "https://graph.test/drives/d/items/root"
        opened = mock.MagicMock()
        opened.__enter__.return_value = io.BytesIO(b"abcdef")
        with mock.patch.object(vt.os.path, "getsize", return_value=6), \
                mock.patch("builtins.open", return_value=opened):
            self.assertEqual(graph.upload_large("video/x.mp4", "file"), {"id": "out"})
        first, second = session.put.call_args_list
        self.assertEqual(first.kwargs["headers"]["Content-Range"], "bytes 0-5/6")
        self.assertEqual(second.kwargs["headers"]["Content-Range"], "bytes 3-5/6")
        self.assertNotIn("Authorization", first.kwargs["headers"])

    def test_upload_transient_queries_session_without_bearer(self):
        session = mock.Mock()
        session.request.return_value = Response(200, data={"uploadUrl": "https://upload.test/session"})
        session.put.side_effect = [Response(503), Response(201, data={"id": "out"})]
        session.get.return_value = Response(200, data={"nextExpectedRanges": ["2-"]})
        graph = vt.GraphClient("secret", session)
        graph.base = "https://graph.test/drives/d/items/root"
        opened = mock.MagicMock()
        opened.__enter__.return_value = io.BytesIO(b"abcdef")
        with mock.patch.object(vt.os.path, "getsize", return_value=6), \
                mock.patch("builtins.open", return_value=opened), \
                mock.patch.object(vt.time, "sleep"):
            graph.upload_large("video/x.mp4", "file")
        session.get.assert_called_once_with("https://upload.test/session", timeout=90)
        self.assertEqual(session.put.call_args_list[1].kwargs["headers"]["Content-Range"],
                         "bytes 2-5/6")

    def test_ffmpeg_command_audio_mapping(self):
        cmd = vt._ffmpeg_command("in.mov", "out.mp4", 1)
        self.assertIn("0:1", cmd)
        self.assertNotIn("0:a?", cmd)
        self.assertIn("aac", cmd)
        copy = vt._ffmpeg_command("in.mov", "out.mp4", "copy")
        self.assertIn("0:a:0", copy)
        self.assertIn("copy", copy)
        self.assertNotIn("aac", copy)
        no_audio = vt._ffmpeg_command("in.mov", "out.mp4", False)
        self.assertIn("-an", no_audio)
        self.assertNotIn("0:a?", no_audio)
        self.assertNotIn("aac", no_audio)
        unknown = vt._ffmpeg_command("in.mov", "out.mp4", None)
        self.assertIn("0:a?", unknown)
        self.assertNotIn("-an", unknown)
        self.assertIn("aac", unknown)

    def test_usable_audio_index_skips_none_codec(self):
        def probe(stdout):
            return mock.Mock(stdout=stdout)
        bad = json.dumps({"streams": [{"index": 1, "codec_name": "none"}]})
        with mock.patch.object(vt.subprocess, "run", return_value=probe(bad)):
            self.assertIs(vt.usable_audio_index("in.mov"), False)
        good = json.dumps({"streams": [{"index": 1, "codec_name": "none"},
                                       {"index": 2, "codec_name": "aac"}]})
        with mock.patch.object(vt.subprocess, "run", return_value=probe(good)):
            self.assertEqual(vt.usable_audio_index("in.mov"), 2)
        with mock.patch.object(vt.subprocess, "run", side_effect=OSError("no ffprobe")):
            self.assertIsNone(vt.usable_audio_index("in.mov"))

    def test_transcode_tries_copy_then_video_only(self):
        calls = []
        def run(cmd, **kwargs):
            calls.append(cmd)
            if len(calls) < 3:
                raise vt.subprocess.CalledProcessError(1, cmd)
            return mock.Mock(returncode=0)
        with mock.patch.object(vt, "usable_audio_index", return_value=None), \
                mock.patch.object(vt, "probe_audio_streams", return_value=[]), \
                mock.patch.object(vt.subprocess, "run", side_effect=run):
            vt.transcode("in.mov", "out.mp4")
        self.assertEqual(len(calls), 3)
        self.assertIn("0:a?", calls[0])
        self.assertIn("copy", calls[1])
        self.assertIn("-an", calls[2])

    def test_transcode_keeps_audio_by_copy_when_codec_unusable(self):
        calls = []
        def run(cmd, **kwargs):
            calls.append(cmd)
            if "copy" not in cmd:
                raise vt.subprocess.CalledProcessError(1, cmd)
            return mock.Mock(returncode=0)
        with mock.patch.object(vt, "usable_audio_index", return_value=False), \
                mock.patch.object(vt.subprocess, "run", side_effect=run):
            vt.transcode("in.mov", "out.mp4")
        self.assertEqual(len(calls), 1)
        self.assertIn("copy", calls[0])

    def test_notifications_are_best_effort(self):
        with mock.patch.dict(os.environ, {"QY_WECHAT_API_KEY": "key"}), \
                mock.patch.object(vt.requests, "post", side_effect=RuntimeError("offline")):
            self.assertFalse(vt.notify(False, JOB, "failed"))
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(vt.notify(True, JOB))

    def test_success_notification_payload(self):
        response = mock.Mock(ok=True, status_code=200)
        response.json.return_value = {"errcode": 0}
        with mock.patch.dict(os.environ, {"QY_WECHAT_API_KEY": "key"}), \
                mock.patch.object(vt.requests, "post", return_value=response) as post:
            self.assertTrue(vt.notify(True, JOB))
        payload = post.call_args.kwargs["json"]
        self.assertEqual(payload["msgtype"], "markdown")
        self.assertIn("视频转码完成", payload["markdown"]["content"])
        self.assertIn(JOB, payload["markdown"]["content"])


if __name__ == "__main__":
    unittest.main()
