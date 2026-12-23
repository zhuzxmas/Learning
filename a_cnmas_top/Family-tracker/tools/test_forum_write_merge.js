// Verifies forum topic writes never overwrite newer server content (such as a
// transcoder replacing @[video-pending] with @[video]): local stale posts are
// merged under the fresh remote posts, and new replies are appended to the
// latest server copy. Also checks the reply flow renders before video dispatch.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");

function sourceOf(name) {
  const match = app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, "m"));
  assert.ok(match, "missing function " + name);
  return match[0];
}

function makeSandbox(initialRemote) {
  let remote = JSON.parse(JSON.stringify(initialRemote));
  let puts = 0;
  let failFirst = true;
  const sandbox = {
    console: { warn() {}, log() {} },
    fetch: async (_url, options) => {
      puts++;
      if (failFirst) { failFirst = false; return { ok: false, status: 412, text: async () => "conflict" }; }
      const body = JSON.parse(options.body.replace(/^\uFEFF/, ""));
      remote = body.posts;
      return { ok: true, status: 200, json: async () => ({ eTag: "new-etag" }) };
    },
    forumReadTopic: async () => ({ posts: JSON.parse(JSON.stringify(remote)), etag: "fresh-etag" }),
    forumContentUrl: (p) => p,
    forumCurEtag: "stale-etag",
    forumCurPosts: [],
  };
  vm.createContext(sandbox);
  vm.runInContext(sourceOf("forumWriteTopic") + "\n" + sourceOf("forumAppendPost") +
    "\nthis.api = { forumWriteTopic, forumAppendPost };", sandbox);
  return { sandbox, getPosts: () => remote, getPuts: () => puts };
}

(async () => {
  const job = "123e4567-e89b-42d3-a456-426614174000";
  const pending = "@[video-pending](" + job + ")";
  const final = "@[video](video/" + job + ".mp4)";

  // 412 retry: remote already has the transcoded final ref; local stale copy
  // still has the pending marker plus a new local post. Remote must win.
  const topic = { id: "t1", title: "T" };
  const remote = [
    { id: "p1", author: "me", content: final },
  ];
  const local = [
    { id: "p1", author: "me", content: pending },
    { id: "p2", author: "me", content: "new reply" },
  ];
  {
    const { sandbox, getPosts, getPuts } = makeSandbox(remote);
    sandbox.forumCurPosts = local;
    await sandbox.api.forumWriteTopic("tok", topic, local);
    assert.ok(getPuts() >= 2, "retries after 412");
    const p1 = getPosts().find((p) => p.id === "p1");
    assert.equal(p1.content, final, "remote transcoded reference is preserved");
    assert.ok(getPosts().some((p) => p.id === "p2"), "local new post is kept");
    assert.equal(getPosts().find((p) => p.id === "p1").content.includes("video-pending"), false);
  }

  // forumAppendPost reads the latest server copy first and adds only the new post.
  {
    const { sandbox, getPosts } = makeSandbox([{ id: "p1", author: "me", content: final }]);
    await sandbox.api.forumAppendPost("tok", topic, { id: "p2", author: "me", content: "reply 2" });
    assert.equal(getPosts().length, 2);
    assert.equal(getPosts()[0].content, final, "existing server post untouched");
    assert.equal(getPosts()[1].id, "p2");
  }

  // Wiring: reply renders and scrolls before background video dispatch; the
  // dispatch is not awaited. Media resolution is backgrounded in forum render.
  const reply = sourceOf("forumReply");
  const scrollAt = reply.indexOf("scrollToRenderedItem(");
  const dispatchAt = reply.indexOf("bindAndDispatchVideoJobs(");
  assert.ok(scrollAt > 0 && dispatchAt > scrollAt, "scroll happens before video dispatch");
  assert.doesNotMatch(reply, /await bindAndDispatchVideoJobs/);
  assert.match(reply, /await forumAppendPost\(token, topic, post\)/);
  const saveTopic = sourceOf("forumSaveTopic");
  assert.ok(saveTopic.indexOf("forumOpenTopic(") < saveTopic.indexOf("bindAndDispatchVideoJobs("));
  assert.doesNotMatch(saveTopic, /await bindAndDispatchVideoJobs/);
  assert.match(sourceOf("forumRenderPosts"), /blogResolveImages\(token, els\.forumPosts\)\.catch/);
  assert.ok(app.includes("scheduleForumPendingRefresh(token)"));
  assert.ok(app.includes("FORUM_PENDING_POLL_MS = 15000"));
  assert.ok(app.includes("function forumAppendPost"));
  // Background binding/dispatch survives navigating away or reloading, and
  // opening the topic again resumes pending jobs that were never dispatched.
  assert.match(sourceOf("bindVideoManifest"), /method: "PUT", headers, keepalive: true/);
  assert.match(sourceOf("bindAndDispatchVideoJobs"), /CHAT_API_URL \+ "\/video-transcode"[\s\S]*?keepalive: true/);
  assert.ok(app.includes("function resumeForumPendingVideos(token)"));
  assert.match(sourceOf("forumRenderPosts"), /resumeForumPendingVideos\(token\)/);
  assert.match(sourceOf("resumeForumPendingVideos"), /manifest\.status !== "uploaded" && manifest\.status !== "bound"/);
  // A late dispatch failure only warns while still viewing the same topic.
  assert.match(reply, /if \(mode === "blog" && forumCurTopicId === topicId\) \{\s*setStatus\(/);
  assert.match(saveTopic, /if \(mode === "blog" && forumCurTopicId === id\) \{\s*setStatus\(/);
  console.log("forum write merge tests passed");
})();
