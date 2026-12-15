const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const publicDir = path.join(__dirname, "../public");
const app = fs.readFileSync(path.join(publicDir, "app.js"), "utf8");
const html = fs.readFileSync(path.join(publicDir, "index.html"), "utf8");
const css = fs.readFileSync(path.join(publicDir, "style.css"), "utf8");

assert.match(app, /const VIDEO_UPLOAD_CHUNK_BYTES = 5 \* 1024 \* 1024/);
assert.equal(5 * 1024 * 1024 % (320 * 1024), 0);
const uploadBody = app.match(/async function graphUploadSessionFile[\s\S]*?^\}/m)?.[0] || "";
assert.match(uploadBody, /createUploadSession/);
assert.match(uploadBody, /file\.slice\(offset, end\)/);
assert.doesNotMatch(uploadBody, /arrayBuffer/);
assert.match(uploadBody, /res\.status === 200 \|\| res\.status === 201/);
assert.match(uploadBody, /res\.status !== 202/);
assert.match(uploadBody, /nextExpectedRanges/);
assert.match(uploadBody, /Content-Range/);
assert.match(uploadBody, /VIDEO_UPLOAD_MAX_RETRIES/);
assert.match(uploadBody, /graphUploadSessionOffset\(session\.uploadUrl/);
assert.doesNotMatch(uploadBody.match(/fetch\(session\.uploadUrl,[\s\S]*?\n\s*\}\);/)?.[0] || "", /Authorization|Bearer/);
assert.match(app, /fetch\(uploadUrl, \{ method: "GET" \}\)/);
assert.match(app, /Retry-After/);

assert.match(app, /"video\/source\/" \+ jobId \+ "\." \+ ext/);
assert.match(app, /"video-jobs\/" \+ jobId \+ "\.json"/);
assert.match(app, /"@\[video-pending\]\(" \+ jobId \+ "\)"/);
assert.match(app, /"video\/" \+ jobId \+ "\.mp4"/);
assert.match(app, /CHAT_API_URL \+ "\/video-transcode"/);
assert.match(app, /body: JSON\.stringify\(\{ schema: 1, job_id: jobId \}\)/);
assert.match(app, /Authorization: "Bearer " \+ token/);

assert.match(app, /version: 1, jobId, status: "uploaded"/);
assert.match(app, /source:\s*\{[\s\S]*?size: file\.size/);
assert.match(app, /id: uploadedItem\.id/);
assert.match(app, /eTag: uploadedItem\.eTag/);
assert.match(app, /cTag: uploadedItem\.cTag \|\| null/);
assert.match(css, /\.forum-image-tools \.muted[^}]*overflow-wrap:\s*anywhere/s);
assert.match(css, /\.forum-image-tools \.muted\s*\{[^}]*flex:\s*1 1 100%/s);
assert.match(app, /hint\.textContent = "正在上传：" \+ Math\.floor/);
assert.match(app, /output: \{ path: "video\/" \+ jobId \+ "\.mp4" \}/);
assert.match(app, /status: "bound", target, marker/);
assert.match(app, /if \(manifest\.status !== "uploaded"\) return false/);
assert.match(app, /videoTargetsEqual\(manifest\.target, target\)/);
assert.match(app, /finalRef:/);
assert.match(app, /boundAt:/);
assert.match(app, /headers\["If-Match"\] = etag/);
assert.match(app, /blogVideoPendingIds\(markdown\)/);
assert.match(app, /kind: "blog-post", path: "posts\/" \+ id \+ "\.md", id/);
assert.match(app, /kind: "blog-comment", path: blogCommentPath\(blogViewId\), articleId: blogViewId, id: targetId/);
assert.match(app, /kind: "forum-post", path: "forum\/" \+ id \+ "\.json", topicId: id, id: postId/);
assert.match(app, /kind: "forum-post", path: "forum\/" \+ topicId \+ "\.json", topicId, id: targetId/);

assert.match(app, /\[0-9a-f\]\{8\}.*video-pending|video-pending.*\[0-9a-f\]\{8\}/s);
assert.ok(app.includes("视频正在后台转码，完成后刷新即可播放"));
assert.match(app, /blogStripVideoPendingMarkers\(md\)/);
assert.match(css, /\.video-pending-card/);
assert.match(css, /\.video-pending-card\s*\{\s*display: block/);
assert.match(app, /const selection = \{ start: target\.selectionStart/);
assert.match(app, /blogInsertAtSelection\(target/);
assert.match(app, /const pendingVideoUploads = new WeakMap\(\)/);
assert.match(app, /state = \{ count: 0, promise: Promise\.resolve\(\)/);
assert.match(app, /target\.readOnly = true/);
assert.match(app, /pendingVideoUploads\.has\(els\.blogCommentInput\)/);
assert.match(app, /await waitForPendingVideoUploads\(els\.blogBodyInput\)/);
assert.match(app, /await waitForPendingVideoUploads\(els\.blogCommentInput\)/);
assert.match(app, /await waitForPendingVideoUploads\(els\.forumBodyInput\)/);
assert.match(app, /await waitForPendingVideoUploads\(els\.forumReplyInput\)/);
assert.match(app, /blogInsertAtSelection\(target, text, selection\)[\s\S]*?inserted\+\+/);
assert.match(app, /VIDEO_PICKER_EXT = \/\\\.mp4\$\/i/);
assert.match(app, /const VIDEO_MAX_BYTES = 350 \* 1024 \* 1024/);
assert.match(app, /await createVideoManifest\(token, jobId, f, uploadedItem, ext\)/);
assert.doesNotMatch(app, /isMov \? "@\[video-pending\]/);
assert.equal((html.match(/保存后会在后台压缩为 MP4/g) || []).length, 4);
assert.equal((html.match(/单文件不超过 350MB/g) || []).length, 4);

function sourceOf(name) {
  const source = app.match(new RegExp("function " + name + "\\([^)]*\\) \\{[\\s\\S]*?^\\}", "m"));
  assert.ok(source, "missing function " + name);
  return source[0];
}

const pure = {
  VIDEO_PENDING_RE: /@\[video-pending\]\(([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\)/g,
};
for (const name of ["blogVideoPendingIds", "blogStripVideoPendingMarkers", "blogVideoNextOffset", "videoUploadRetryableStatus", "videoTargetsEqual", "blogEsc", "blogInline"]) {
  vm.runInNewContext(sourceOf(name), pure);
}
const id = "123e4567-e89b-42d3-a456-426614174000";
const marker = "@[video-pending](" + id + ")";
assert.deepEqual(Array.from(pure.blogVideoPendingIds("a " + marker + " " + marker)), [id]);
assert.equal(pure.blogStripVideoPendingMarkers("before " + marker + " after"), "before   after");
assert.deepEqual(Array.from(pure.blogVideoPendingIds("@[video-pending](123E4567-E89B-42D3-A456-426614174000)")), []);
assert.equal(pure.blogVideoNextOffset(["5242880-"], 10), 5242880);
assert.equal(pure.blogVideoNextOffset([], 10), 10);
assert.equal(pure.videoUploadRetryableStatus(429), true);
assert.equal(pure.videoUploadRetryableStatus(503), true);
assert.equal(pure.videoUploadRetryableStatus(400), false);
assert.equal(pure.videoTargetsEqual({ kind: "post", id: "1" }, { kind: "post", id: "1" }), true);
assert.equal(pure.videoTargetsEqual({ id: "1", nested: { b: 2, a: 1 } }, { nested: { a: 1, b: 2 }, id: "1" }), true);
assert.equal(pure.videoTargetsEqual({ kind: "post", id: "1" }, { kind: "post", id: "2" }), false);
const pendingHtml = pure.blogInline(pure.blogEsc(marker));
assert.match(pendingHtml, /video-pending-card/);
assert.match(pendingHtml, /^<span\b/);
assert.doesNotMatch(pendingHtml, /<div\b/);
assert.doesNotMatch(pendingHtml, /<(?:video|a)\b/);

console.log("video transcode UI tests passed");
