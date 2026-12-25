const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const nodeCrypto = require("node:crypto");

const source = fs.readFileSync(path.join(__dirname, "deepseek-worker.js"), "utf8")
  .replace("export default {", "globalThis.worker = {");

const ENCRYPT_KEY = "test-encrypt-key";
const VERIFY_TOKEN = "test-verify-token";

// ---- Fake Cloudflare KV namespace (in-memory) --------------------------------
const kvStore = new Map();
const kv = {
  async get(key, type) {
    const raw = kvStore.get(key);
    if (raw == null) return null;
    return type === "json" ? JSON.parse(raw) : raw;
  },
  async put(key, value) {
    kvStore.set(key, String(value));
  },
  async delete(key) {
    kvStore.delete(key);
  },
};

const requests = [];
const logs = [];
let feishuMessageFixture = {
  subject: "测试邮件主题",
  head_from: { mail_address: "sender@example.com", name: "发件人甲" },
  to: [{ mail_address: "me@feishu.example", name: "我" }],
  internal_date: Date.UTC(2026, 11, 25, 1, 30), // 09:30 Beijing
  body_plain_text: "这是邮件正文摘要内容，用于企业微信通知。",
  attachments: [{ id: "a1" }, { id: "a2" }],
};
let feishuDetailShouldFail = false;
let feishuDetailStatus = 0;
let feishuTokenResponse = { code: 0, access_token: "u-token-1", expires_in: 7200, refresh_token: "r-token-1", refresh_token_expires_in: 604800, scope: "offline_access" };
let feishuTokenResponseOverride = null;
let feishuUserInfo = { name: "测试用户", open_id: "ou_test", user_id: "u_test", email: "me@feishu.example" };
const tokenRequests = [];
const subscriptionRequests = [];

const context = {
  console: {
    log(value) { logs.push({ level: "info", value }); },
    warn(value) { logs.push({ level: "warn", value }); },
    error(value) { logs.push({ level: "error", value }); },
  },
  crypto: nodeCrypto.webcrypto,
  atob, btoa, TextEncoder, TextDecoder, Date, JSON, Math,
  Response, Request, TransformStream, Headers, URL, setTimeout,
  fetch: async (url, options = {}) => {
    const href = String(url);
    requests.push({ url: href, options });
    if (href.includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "owner@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (href.includes("qyapi.weixin.qq.com")) {
      return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (href.includes("open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal")) {
      return new Response(JSON.stringify({
        code: 0, msg: "ok", tenant_access_token: "t-token", expire: 7200,
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (href.includes("/authen/v2/oauth/token")) {
      tokenRequests.push({ url: href, options });
      const response = feishuTokenResponseOverride || feishuTokenResponse;
      return new Response(JSON.stringify(response), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (href.includes("/authen/v1/user_info")) {
      return new Response(JSON.stringify({ code: 0, msg: "success", data: feishuUserInfo }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (href.includes("/event/subscribe")) {
      subscriptionRequests.push({ url: href, options });
      return new Response(JSON.stringify({ code: 0, msg: "success", data: {} }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (href.includes("/event/subscription")) {
      subscriptionRequests.push({ url: href, options });
      return new Response(JSON.stringify({
        code: 0, msg: "success", data: { event_types: [1] },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (href.includes("/mail/v1/user_mailboxes/") && href.includes("/messages/")) {
      if (feishuDetailShouldFail) {
        return new Response(JSON.stringify({ code: 999, msg: "error" }), {
          status: feishuDetailStatus || 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({
        code: 0, msg: "ok", data: { message: feishuMessageFixture },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(null, { status: 204 });
  },
};
vm.createContext(context);
vm.runInContext(source, context);

function env(extra = {}) {
  return Object.assign({
    QY_WECHAT_API_KEY: "test-key",
    ALLOWED_EMAILS: "owner@example.com",
    FEISHU_APP_ID: "cli_test_app",
    FEISHU_APP_SECRET: "app-secret",
    FEISHU_VERIFY_TOKEN: VERIFY_TOKEN,
    FEISHU_ENCRYPT_KEY: ENCRYPT_KEY,
    FEISHU_MAIL_KV: kv,
  }, extra);
}

// ---- Feishu payload helpers --------------------------------------------------
function encryptPayload(obj) {
  const key = nodeCrypto.createHash("sha256").update(ENCRYPT_KEY).digest();
  const iv = nodeCrypto.randomBytes(16);
  const cipher = nodeCrypto.createCipheriv("aes-256-cbc", key, iv);
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, data]).toString("base64");
}

function bodyBase64Url(value) {
  return Buffer.from(String(value), "utf8").toString("base64url");
}

function signedRequest(payloadObj, opts = {}) {
  const raw = JSON.stringify({ encrypt: encryptPayload(payloadObj) });
  const timestamp = opts.timestamp || "1766620000";
  const nonce = opts.nonce || "nonce-abc";
  const key = opts.key || ENCRYPT_KEY;
  const sig = opts.signature ||
    nodeCrypto.createHash("sha256").update(timestamp + nonce + key + raw).digest("hex");
  return new Request("https://api.cnmas.top/feishu/mail-webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Lark-Request-Timestamp": timestamp,
      "X-Lark-Request-Nonce": nonce,
      "X-Lark-Signature": sig,
    },
    body: raw,
  });
}

function mailEvent(overrides = {}) {
  const event = Object.assign({
    mail_address: "me@feishu.example",
    message_id: "msg-1",
    mailbox_type: 1,
  }, overrides);
  const payload = {
    schema: "2.0",
    header: {
      event_id: "evt-" + Math.random().toString(16).slice(2),
      event_type: "mail.user_mailbox.event.message_received_v1",
      create_time: "1766620000000",
      token: VERIFY_TOKEN,
      app_id: "cli_test_app",
      tenant_key: "tenant",
    },
    event,
  };
  return payload;
}

function wecomRequests() {
  return requests.filter((r) => r.url.includes("qyapi.weixin.qq.com"));
}
function lastWecomContent() {
  const list = wecomRequests();
  assert.ok(list.length, "wecom webhook called");
  return JSON.parse(list[list.length - 1].options.body).markdown.content;
}
function feishuDetailRequests() {
  return requests.filter((r) => r.url.includes("/mail/v1/user_mailboxes/"));
}
function clearRequests() { requests.length = 0; }

function waitUntil() {
  const tasks = [];
  return {
    waitUntil(p) { tasks.push(p); },
    async flush() { await Promise.all(tasks); },
  };
}

// Seed a valid user token in KV (simulates a completed OAuth authorization).
function seedUserToken(overrides = {}) {
  kvStore.set("feishu-user-token", JSON.stringify(Object.assign({
    access_token: "u-token-1",
    accessExpiresAt: Date.now() + 3600 * 1000,
    refresh_token: "r-token-1",
    refreshExpiresAt: Date.now() + 30 * 86400 * 1000,
    scope: "offline_access",
    mailAddress: "me@feishu.example",
    openId: "ou_test",
    userId: "u_test",
    updatedAt: new Date().toISOString(),
  }, overrides)));
}

(async () => {
  // 1) url_verification -> challenge
  {
    const ctx = waitUntil();
    const res = await context.worker.fetch(signedRequest({
      type: "url_verification", challenge: "chal-123", token: VERIFY_TOKEN,
    }), env(), ctx);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { challenge: "chal-123" });
  }

  // 1b) Plaintext url_verification (no encrypt field) -> JSON challenge
  {
    const res = await context.worker.fetch(new Request("https://api.cnmas.top/feishu/mail-webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "plain-chal", token: VERIFY_TOKEN }),
    }), env(), waitUntil());
    assert.equal(res.status, 200);
    assert.match(res.headers.get("Content-Type"), /application\/json/);
    assert.deepEqual(await res.json(), { challenge: "plain-chal" });
  }

  // 1c) Errors are JSON too
  {
    const res = await context.worker.fetch(new Request("https://api.cnmas.top/feishu/mail-webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "event", header: {} }),
    }), env(), waitUntil());
    assert.equal(res.status, 400);
    assert.match(res.headers.get("Content-Type"), /application\/json/);
    const body = await res.json();
    assert.ok(body.error);
  }

  // 2) Bad signature -> 401
  {
    const res = await context.worker.fetch(signedRequest(mailEvent(), { signature: "0".repeat(64) }), env(), waitUntil());
    assert.equal(res.status, 401);
    assert.match(res.headers.get("Content-Type"), /application\/json/);
    assert.ok((await res.json()).error);
  }

  // 3) Bad verify token -> 401
  {
    const payload = mailEvent();
    payload.header.token = "wrong-token";
    const res = await context.worker.fetch(signedRequest(payload), env(), waitUntil());
    assert.equal(res.status, 401);
  }

  // 4) Normal event -> ack immediately, async pushes summary
  {
    clearRequests();
    kvStore.clear();
    seedUserToken();
    feishuMessageFixture = {
      subject: "测试邮件主题",
      head_from: { mail_address: "sender@example.com", name: "发件人甲" },
      to: [{ mail_address: "me@feishu.example", name: "我" }],
      internal_date: Date.UTC(2026, 11, 25, 1, 30), // 09:30 Beijing
      body_plain_text: bodyBase64Url("这是邮件正文摘要内容，用于企业微信通知。"),
      attachments: [{ id: "a1" }, { id: "a2" }],
    };
    feishuDetailShouldFail = false;
    const ctx = waitUntil();
    const res = await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-normal" })), env(), ctx);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { code: 0 });
    await ctx.flush();

    const detail = feishuDetailRequests();
    assert.equal(detail.length, 1);
    assert.match(detail[0].url, /user_mailboxes\/me%40feishu\.example\/messages\/msg-normal/);
    assert.match(detail[0].url, /[?&]format=plain_text_full/);
    assert.equal(detail[0].options.headers.Authorization, "Bearer u-token-1");

    const content = lastWecomContent();
    assert.match(content, /📧 新邮件/);
    assert.match(content, /> 发件人：发件人甲 <sender@example\.com>/);
    assert.match(content, /> 主题：测试邮件主题/);
    assert.match(content, /> 时间：2026-12-25 09:30/);
    assert.doesNotMatch(content, /北京时间/);
    assert.match(content, /> 附件：2 个/);
    assert.match(content, /> 摘要：这是邮件正文摘要内容/);
  }

  // 4b) base64url HTML fallback is decoded, stripped and collapsed.
  {
    clearRequests();
    kvStore.clear();
    seedUserToken();
    feishuMessageFixture = {
      subject: "HTML 邮件",
      head_from: { mail_address: "html@example.com", name: "HTML 发件人" },
      to: [{ mail_address: "me@feishu.example", name: "我" }],
      internal_date: Date.UTC(2026, 11, 25, 1, 35),
      body_plain_text: "",
      body_html: bodyBase64Url("<html><style>.x{display:none}</style><body><p>第一段</p><p>第二段 &amp; 内容</p></body></html>"),
      attachments: [],
    };
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-html" })), env(), ctx);
    await ctx.flush();
    const content = lastWecomContent();
    assert.match(content, /> 摘要：第一段 第二段 & 内容/);
    assert.doesNotMatch(content, /PGh0bWw/);
  }

  // 5) Duplicate message_id -> only one wecom push
  {
    clearRequests();
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-normal" })), env(), ctx);
    await ctx.flush();
    assert.equal(wecomRequests().length, 0, "duplicate message should be skipped");
  }

  // 5b) User-identity event may omit mail_address: query mailbox "me" and
  // derive the displayed recipient from message.to.
  {
    clearRequests();
    kvStore.clear();
    seedUserToken({ mailAddress: "" });
    feishuMessageFixture = {
      subject: "无邮箱字段事件",
      head_from: { mail_address: "outside@example.com", name: "外部发件人" },
      to: [{ mail_address: "alias@feishu.example", name: "我的别名" }],
      internal_date: Date.UTC(2026, 11, 25, 1, 45),
      body_plain_text: "通过 me 查询邮件详情。",
      attachments: [],
    };
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({
      mail_address: undefined, message_id: "msg-without-address",
    })), env(), ctx);
    await ctx.flush();
    const detail = feishuDetailRequests();
    assert.equal(detail.length, 1);
    assert.match(detail[0].url, /user_mailboxes\/me\/messages\/msg-without-address/);
    const content = lastWecomContent();
    assert.match(content, /> 收件人：alias@feishu\.example/);
    assert.match(content, /> 主题：无邮箱字段事件/);
  }

  // 6) Ignore sender by exact email (set via settings API, which refreshes cache)
  {
    clearRequests();
    const save = await context.worker.fetch(new Request("https://api.cnmas.top/feishu-mail-settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://a.cnmas.top",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ ignore_senders: ["spam@example.com", "@promo.example.net"] }),
    }), env(), waitUntil());
    assert.equal(save.status, 200);
    feishuMessageFixture = Object.assign({}, feishuMessageFixture, {
      head_from: { mail_address: "spam@example.com", name: "垃圾邮件" },
    });
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-ignore-1" })), env(), ctx);
    await ctx.flush();
    assert.equal(wecomRequests().length, 0, "exact ignored sender skipped");
  }

  // 7) Detail failure -> fallback notification
  {
    clearRequests();
    kvStore.clear();
    seedUserToken();
    feishuDetailShouldFail = true;
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-fallback" })), env(), ctx);
    await ctx.flush();
    const content = lastWecomContent();
    assert.match(content, /📧 新邮件/);
    assert.match(content, /邮件详情获取失败/);
    assert.match(content, /me@feishu\.example/);
    feishuDetailShouldFail = false;
  }

  // 7b) Missing user token -> fallback notification with re-auth hint
  {
    clearRequests();
    kvStore.clear();
    feishuDetailShouldFail = false;
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-no-token" })), env(), ctx);
    await ctx.flush();
    const content = lastWecomContent();
    assert.match(content, /邮件详情获取失败/);
    assert.match(content, /\/feishu\/oauth\/start/);
    assert.equal(feishuDetailRequests().length, 0, "no detail request without user token");
  }

  // 7c) Expired user_access_token -> refresh rotated refresh_token and write back to KV
  {
    clearRequests();
    tokenRequests.length = 0;
    kvStore.clear();
    seedUserToken({ access_token: "u-old", accessExpiresAt: Date.now() - 1000 });
    feishuTokenResponse = {
      code: 0, access_token: "u-new", expires_in: 7200,
      refresh_token: "r-token-2", refresh_token_expires_in: 604800, scope: "offline_access",
    };
    feishuMessageFixture = {
      subject: "刷新测试", head_from: { mail_address: "sender@example.com", name: "发件人" },
      to: [{ mail_address: "me@feishu.example", name: "我" }],
      internal_date: Date.UTC(2026, 11, 25, 3, 0),
      body_plain_text: "正文", attachments: [],
    };
    feishuDetailShouldFail = false;
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-refresh" })), env(), ctx);
    await ctx.flush();
    assert.equal(tokenRequests.length, 1);
    const refreshBody = JSON.parse(tokenRequests[0].options.body);
    assert.equal(refreshBody.grant_type, "refresh_token");
    assert.equal(refreshBody.refresh_token, "r-token-1");
    const stored = JSON.parse(kvStore.get("feishu-user-token"));
    assert.equal(stored.access_token, "u-new");
    assert.equal(stored.refresh_token, "r-token-2");
    const detail = feishuDetailRequests();
    assert.equal(detail.length, 1);
    assert.equal(detail[0].options.headers.Authorization, "Bearer u-new");
    assert.match(lastWecomContent(), /主题：刷新测试/);
    feishuTokenResponse = { code: 0, access_token: "u-token-1", expires_in: 7200, refresh_token: "r-token-1", refresh_token_expires_in: 604800 };
  }

  // 7d) OAuth start -> 302 to authorize URL with state; callback -> exchange + store token
  {
    clearRequests();
    kvStore.clear();
    tokenRequests.length = 0;
    subscriptionRequests.length = 0;
    feishuTokenResponse = {
      code: 0, access_token: "u-auth-1", expires_in: 7200,
      refresh_token: "r-auth-1", refresh_token_expires_in: 604800,
      scope: "offline_access mail:event mail:user_mailbox.message:readonly",
    };
    const start = await context.worker.fetch(new Request(
      "https://api.cnmas.top/feishu/oauth/start?key=oauth-secret"), env({ FEISHU_OAUTH_SECRET: "oauth-secret" }), waitUntil());
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("Location"));
    assert.equal(location.origin + location.pathname, "https://accounts.feishu.cn/open-apis/authen/v1/authorize");
    assert.equal(location.searchParams.get("client_id"), "cli_test_app");
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.equal(location.searchParams.get("redirect_uri"), "https://api.cnmas.top/feishu/oauth/callback");
    assert.match(location.searchParams.get("scope"), /offline_access/);
    assert.match(location.searchParams.get("scope"), /mail:event/);
    assert.match(location.searchParams.get("scope"), /mail:user_mailbox\.message:readonly/);
    const state = location.searchParams.get("state");
    assert.ok(state && state.length >= 16);
    const savedState = JSON.parse(kvStore.get("feishu-oauth-state"));
    assert.equal(savedState.state, state);

    // Wrong state rejected
    const badState = await context.worker.fetch(new Request(
      "https://api.cnmas.top/feishu/oauth/callback?code=c1&state=wrong"), env(), waitUntil());
    assert.equal(badState.status, 200);
    assert.match(await badState.text(), /state/);

    // Correct state -> token exchanged + stored
    const cb = await context.worker.fetch(new Request(
      "https://api.cnmas.top/feishu/oauth/callback?code=code-1&state=" + state),
      env({ FEISHU_MAIL_USER: "me@feishu.example" }), waitUntil());
    assert.equal(cb.status, 200);
    assert.match(await cb.text(), /授权.*成功/);
    assert.equal(tokenRequests.length, 1);
    const exchangeBody = JSON.parse(tokenRequests[0].options.body);
    assert.equal(exchangeBody.grant_type, "authorization_code");
    assert.equal(exchangeBody.code, "code-1");
    assert.equal(exchangeBody.redirect_uri, "https://api.cnmas.top/feishu/oauth/callback");
    const token = JSON.parse(kvStore.get("feishu-user-token"));
    assert.equal(token.access_token, "u-auth-1");
    assert.equal(token.refresh_token, "r-auth-1");
    assert.equal(token.mailAddress, "me@feishu.example");
    assert.equal(token.openId, "ou_test");
    assert.ok(token.accessExpiresAt > Date.now());
    assert.equal(kvStore.has("feishu-oauth-state"), false, "state consumed");
    assert.equal(subscriptionRequests.length, 2, "subscribe then verify subscription");
    assert.match(subscriptionRequests[0].url, /user_mailboxes\/me\/event\/subscribe/);
    assert.equal(subscriptionRequests[0].options.headers.Authorization, "Bearer u-auth-1");
    assert.deepEqual(JSON.parse(subscriptionRequests[0].options.body), { event_type: 1 });
    assert.match(subscriptionRequests[1].url, /user_mailboxes\/me\/event\/subscription/);
    const subscription = JSON.parse(kvStore.get("feishu-mail-subscription"));
    assert.equal(subscription.eventType, 1);
    assert.equal(subscription.results[0].ok, true);

    // Start requires the configured key
    const noKey = await context.worker.fetch(new Request("https://api.cnmas.top/feishu/oauth/start"),
      env({ FEISHU_OAUTH_SECRET: "oauth-secret" }), waitUntil());
    assert.equal(noKey.status, 403);

    // Protected status endpoint reports the business-domain subscription.
    const status = await context.worker.fetch(new Request(
      "https://api.cnmas.top/feishu/mail/subscription-status?key=oauth-secret"),
      env({ FEISHU_OAUTH_SECRET: "oauth-secret" }), waitUntil());
    assert.equal(status.status, 200);
    const statusBody = await status.json();
    assert.equal(statusBody.ok, true);
    assert.equal(statusBody.eventType, 1);
    assert.equal(statusBody.results[0].mailboxId, "me");
    assert.equal(statusBody.results[0].subscribed, true);
    feishuTokenResponse = { code: 0, access_token: "u-token-1", expires_in: 7200, refresh_token: "r-token-1", refresh_token_expires_in: 604800 };
  }

  // 7e) Daily 04:00 Beijing cron refreshes an expired token even with no mail.
  {
    clearRequests();
    tokenRequests.length = 0;
    kvStore.clear();
    seedUserToken({ access_token: "u-idle-old", accessExpiresAt: Date.now() - 1000,
      refresh_token: "r-idle-old" });
    feishuTokenResponse = {
      code: 0, access_token: "u-idle-new", expires_in: 7200,
      refresh_token: "r-idle-new", refresh_token_expires_in: 604800,
      scope: "offline_access mail:event",
    };
    const ctx = waitUntil();
    await context.worker.scheduled({
      scheduledTime: Date.UTC(2026, 0, 1, 20, 0, 0), // Jan 2 04:00 Beijing
      cron: "0 20 * * *",
    }, env(), ctx);
    await ctx.flush();
    assert.equal(tokenRequests.length, 1);
    assert.equal(JSON.parse(tokenRequests[0].options.body).refresh_token, "r-idle-old");
    const stored = JSON.parse(kvStore.get("feishu-user-token"));
    assert.equal(stored.access_token, "u-idle-new");
    assert.equal(stored.refresh_token, "r-idle-new");
    feishuTokenResponse = { code: 0, access_token: "u-token-1", expires_in: 7200,
      refresh_token: "r-token-1", refresh_token_expires_in: 604800 };
  }

  // 8) Settings API: GET (auth required) + POST validation + write KV + ignore domain rule
  {
    clearRequests();
    feishuMessageFixture = {
      subject: "促销",
      head_from: { mail_address: "news@promo.example.net", name: "推广" },
      to: [{ mail_address: "me@feishu.example", name: "我" }],
      internal_date: Date.UTC(2026, 11, 25, 2, 0),
      body_plain_text: "广告正文",
      attachments: [],
    };
    const postSettings = (body, token = "test-token") => context.worker.fetch(
      new Request("https://api.cnmas.top/feishu-mail-settings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://a.cnmas.top",
          Authorization: "Bearer " + token,
        },
        body: JSON.stringify(body),
      }), env(), waitUntil());

    // Unauthorized (empty bearer -> authorize() returns null)
    const unauth = await context.worker.fetch(new Request("https://api.cnmas.top/feishu-mail-settings", {
      method: "GET",
      headers: { Authorization: "", Origin: "https://a.cnmas.top" },
    }), env(), waitUntil());
    assert.equal(unauth.status, 403);

    // Invalid rule rejected
    const bad = await postSettings({ ignore_senders: ["not-an-email"] });
    assert.equal(bad.status, 400);

    // Valid rules normalized + saved to KV
    const ok = await postSettings({
      ignore_senders: ["Spam@Example.com", "spam@example.com", "@Promo.Example.NET"],
    });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.deepEqual(okBody, {
      ok: true, ignore_senders: ["spam@example.com", "@promo.example.net"],
    });
    const stored = JSON.parse(kvStore.get("feishu-mail-settings"));
    assert.deepEqual(stored.ignore_senders, ["spam@example.com", "@promo.example.net"]);

    // GET returns mirror
    const got = await context.worker.fetch(new Request("https://api.cnmas.top/feishu-mail-settings", {
      method: "GET",
      headers: { Authorization: "Bearer test-token", Origin: "https://a.cnmas.top" },
    }), env(), waitUntil());
    assert.equal(got.status, 200);
    assert.deepEqual(await got.json(), {
      ok: true, ignore_senders: ["spam@example.com", "@promo.example.net"],
    });

    // Domain rule now active (cache refreshed by store) -> no wecom push
    clearRequests();
    seedUserToken();
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-domain-ignore" })), env(), ctx);
    await ctx.flush();
    assert.equal(wecomRequests().length, 0, "domain-suffix ignored sender skipped");
  }

  // 8b) Self-sent mail: skipped by default would be opt-in only; by default it notifies
  {
    clearRequests();
    kvStore.clear();
    seedUserToken();
    feishuMessageFixture = {
      subject: "给自己",
      head_from: { mail_address: "me@feishu.example", name: "我" },
      to: [{ mail_address: "me@feishu.example", name: "我" }],
      internal_date: Date.UTC(2026, 11, 25, 4, 0),
      body_plain_text: "自测正文", attachments: [],
    };
    const ctx = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-self-default" })), env(), ctx);
    await ctx.flush();
    assert.equal(wecomRequests().length, 1, "self-sent mail notifies by default");
    assert.match(lastWecomContent(), /主题：给自己/);

    clearRequests();
    const ctx2 = waitUntil();
    await context.worker.fetch(signedRequest(mailEvent({ message_id: "msg-self-skip" })),
      env({ FEISHU_MAIL_SKIP_SELF: "1" }), ctx2);
    await ctx2.flush();
    assert.equal(wecomRequests().length, 0, "skip-self flag skips own mail");
  }

  // 9) Missing KV binding -> POST returns 500 (without crashing)
  {
    const ctx = waitUntil();
    const res = await context.worker.fetch(new Request("https://api.cnmas.top/feishu-mail-settings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://a.cnmas.top",
        Authorization: "Bearer test-token",
      },
      body: JSON.stringify({ ignore_senders: ["a@b.com"] }),
    }), env({ FEISHU_MAIL_KV: undefined }), ctx);
    assert.equal(res.status, 500);
  }

  console.log("worker feishu mail tests passed");
})().catch((error) => {
  console.error(JSON.stringify(logs, null, 2));
  console.error(error);
  process.exitCode = 1;
});
