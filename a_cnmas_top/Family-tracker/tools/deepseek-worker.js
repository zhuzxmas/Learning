/* =============================================================================
 * DeepSeek proxy Worker  (for the family bookkeeping SPA "AI 对话" module)
 * -----------------------------------------------------------------------------
 * WHY THIS EXISTS
 *   The DeepSeek API key must never live in the browser (anyone could steal it
 *   from the static site and burn your quota). This Worker keeps the key secret,
 *   proxies chat-completion requests to DeepSeek, and only serves requests that
 *   come from one of the four allowed Microsoft accounts.
 *
 * HOW TO DEPLOY (all in the Cloudflare dashboard, no local tooling needed)
 *   1. Workers & Pages  ->  Create  ->  Create Worker.  Name it e.g. deepseek.
 *   2. Click "Edit code", DELETE the sample, PASTE this whole file, Deploy.
 *   3. Settings -> Variables -> "Add variable" under *Secrets*:
 *        Name:  DEEPSEEK_API_KEY   Value: <your DeepSeek API key>   (Encrypt)
 *        Name:  BAILIAN_API_KEY    Value: <your Aliyun Bailian key> (Encrypt)
 *          (Only needed for the "Qwen-*" models. The browser sends
 *           provider:"bailian" and this Worker proxies to DashScope's
 *           OpenAI-compatible endpoint, translating the thinking params.)
 *        Name:  GH_DISPATCH_TOKEN  Value: <GitHub fine-grained PAT>  (Encrypt)
 *          (PAT scope: repo zhuzxmas/Learning, Contents: Read and write —
 *           this also authorizes repository_dispatch. Used by POST /trigger-stock
 *           to kick off the single-stock finance batch.)
 *        Name:  WECOM_BOT_TOKEN        Value: <智能机器人 Token>        (Encrypt)
 *        Name:  WECOM_BOT_AES_KEY      Value: <智能机器人 EncodingAESKey> (Encrypt)
 *        Name:  QY_WECHAT_API_KEY      Value: <企业微信群机器人 Webhook Key> (Encrypt)
 *          Used by POST /notify-stock-trade to send stock trade alerts; same
 *          value as the GitHub Actions secret QY_Wechat_API_Key.
 *        Name:  WECOM_ALLOWED_USERIDS  Value: <comma-separated userids>  (optional)
 *        Name:  WECOM_ALLOWED_CHATIDS  Value: <comma-separated chatids>  (optional)
 *          The bot callback is https://api.cnmas.top/wecom-bot and accepts
 *          "wallpaper" from authorized group members. At least one of the
 *          two allow-lists must be configured; otherwise every command is
 *          rejected with the caller's userid/chatid so they can be added.
 *        Name:  PODCAST_INGEST_SECRET  Value: <random long string>       (Encrypt)
 *          Shared secret used by the iPhone Shortcut when it posts an Apple
 *          Podcasts episode URL to /podcast. Browser submissions from
 *          a.cnmas.top use the Microsoft Graph bearer token instead.
 *        Feishu mailbox -> Enterprise WeChat notifications (POST /feishu/mail-webhook):
 *        Name:  FEISHU_APP_ID          Value: <self-built app App ID>      (Variable)
 *        Name:  FEISHU_APP_SECRET      Value: <self-built app App Secret>  (Encrypt)
 *        Name:  FEISHU_VERIFY_TOKEN    Value: <event Verification Token>   (Encrypt)
 *        Name:  FEISHU_ENCRYPT_KEY     Value: <event Encrypt Key>          (Encrypt)
 *        Name:  FEISHU_OAUTH_SECRET    Value: <random string>              (Encrypt, optional)
 *          Protects GET /feishu/oauth/start (pass ?key=...). Without it the
 *          start route is open (still protected by the Feishu consent screen
 *          and FEISHU_MAIL_USER).
 *        Name:  FEISHU_MAIL_USER       Value: <feishu mailbox / open_id>   (Encrypt, recommended)
 *          Only this authorized user may be stored by the OAuth callback.
 *        Optional vars: FEISHU_MAIL_ADDRESS (fallback mailbox id),
 *          FEISHU_MAIL_ADDRESSES (comma-separated explicit mailbox ids;
 *          default "me" subscribes the authorized user's mailbox),
 *          FEISHU_MAIL_SKIP_SELF=1 (skip mail sent to yourself).
 *          Bind a KV namespace as FEISHU_MAIL_KV (Settings -> Bindings). It
 *          stores the private ignore-sender mirror ("feishu-mail-settings"),
 *          the OAuth state ("feishu-oauth-state") and the user token
 *          ("feishu-user-token"). Nothing is written to the git repo.
 *          One-time setup: open https://api.cnmas.top/feishu/oauth/start
 *          (add ?key=<FEISHU_OAUTH_SECRET>) and approve user-identity scopes
 *          incl. offline_access and mail:event (without mail:event Feishu does
 *          not push the mailbox event to a user-identity subscriber). The
 *          callback then calls the Mail business-domain subscribe API for
 *          mailbox "me", event_type 1.
 *   4. Settings -> Triggers -> Custom Domains -> Add  ->  api.cnmas.top
 *        (Cloudflare must be managing the cnmas.top DNS zone.)
 *   5. Done. The SPA talks to https://api.cnmas.top .
 *
 * SECURITY MODEL
 *   The browser sends its Microsoft Graph access token in the Authorization
 *   header. Personal-account Graph tokens are NOT plain JWTs, so instead of
 *   decoding them we simply call Graph /me with the token: if Graph accepts it
 *   AND the returned email is on the allow-list, the request is authorized.
 * ===========================================================================*/

// The static site's origin (used for CORS). Add more origins if needed.
const ALLOWED_ORIGINS = [
  "https://a.cnmas.top",
];

const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";
// Official DeepSeek Anthropic-compatible Messages API. Used by the official
// chat page so server tools such as deepseek_web_search/deepseek_read_url and
// the title extension remain available without exposing the provider key.
const DEEPSEEK_ANTHROPIC_URL = "https://api.deepseek.com/anthropic/v1/messages";
// Aliyun Bailian (DashScope) OpenAI-compatible endpoint, default workspace.
// Dedicated Bailian workspace gateway. This Worker sends OpenAI-compatible
// chat-completion payloads, so use the compatible-mode base (NOT /api/v1,
// which is the native DashScope protocol) and append /chat/completions.
const BAILIAN_URL = "https://llm-sa9owbvbbcplr8fy.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions";
const GRAPH_ME = "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,otherMails";

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Podcast-Ingest-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

// GitHub repository_dispatch config for single-stock and scheduled finance runs.
// GH_DISPATCH_TOKEN (a fine-grained PAT with Contents:write on this repo, which
// also authorizes dispatch) must be set as an encrypted Worker secret.
const GH_DISPATCH_REPO = "zhuzxmas/Learning";
const GH_STOCK_DISPATCH_EVENT = "finance-batch-stock-event";
const GH_SCHEDULE_DISPATCH_EVENT = "finance-batch-scheduled-event";
const GH_DETAIL_MAIL_EVENT = "stock-detail-mail-event";
const GH_WALLPAPER_DISPATCH_EVENT = "ms-power-automate-event";
const GH_PODCAST_EVENT = "podcast-completed-event";
const GH_VIDEO_TRANSCODE_EVENT = "video-transcode-event";
const GH_VIDEO_CLEANUP_EVENT = "video-cleanup-event";
// Life reminders: the Cloudflare cron below fires this every day so the GitHub
// workflow starts immediately instead of waiting in GitHub's schedule queue.
const GH_REMINDER_DISPATCH_EVENT = "reminder-daily";
const GH_ANNUAL_DISPATCH_EVENT = "annual-summary-event";
const GH_BIWEEKLY_SUMMARY_EVENT = "biweekly-summary-event";
const GH_BLOG_PUBLISH_EVENT = "blog-publish-event";
const BLOG_PUBLISH_PATH = "/blog-publish";
// One `0 8,12,20,22 * * *` (UTC) trigger serves all scheduled jobs. Because every
// firing reports the same `controller.cron`, route by Beijing date/hour instead:
// 04:00 reminder, even-ISO-week Sat 06:00 summary, 16:00 finance, and
// 20:00 video cleanup (plus the annual summary on Jan 10).
const REMINDER_BEIJING_HOUR = 4;
const BIWEEKLY_SUMMARY_BEIJING_HOUR = 6;
const FINANCE_BEIJING_HOUR = 16;
const ANNUAL_BEIJING_HOUR = 20;

// Beijing hour (0-23) of a Cron Trigger's scheduled time.
function beijingHour(scheduledTime) {
  return new Date(Number(scheduledTime) + 8 * 60 * 60 * 1000).getUTCHours();
}

function beijingIsoWeek(scheduledTime) {
  const date = new Date(Number(scheduledTime) + 8 * 60 * 60 * 1000);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.ceil((((date - yearStart) / 86400000) + 1) / 7);
}

function beijingWeekday(scheduledTime) {
  return new Date(Number(scheduledTime) + 8 * 60 * 60 * 1000).getUTCDay();
}

const PODCAST_PATH = "/podcast";
const VIDEO_TRANSCODE_PATH = "/video-transcode";
const DEEPSEEK_CHAT_PATH = "/deepseek-chat";
const DEEPSEEK_ANTHROPIC_PATH = "/deepseek-anthropic";
const PODCAST_MAX_BODY_BYTES = 8192;
const VIDEO_TRANSCODE_MAX_BODY_BYTES = 8192;
const VIDEO_TRANSCODE_DEDUPE_SECONDS = 60;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const WECOM_BOT_PATH = "/wecom-bot";
const WECOM_WEBHOOK_URL = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send";
const FEISHU_MAIL_PATH = "/feishu/mail-webhook";
const FEISHU_SETTINGS_PATH = "/feishu-mail-settings";
const FEISHU_API_BASE = "https://open.feishu.cn/open-apis";
const FEISHU_MAIL_EVENT = "mail.user_mailbox.event.message_received_v1";
const FEISHU_SETTINGS_KV_KEY = "feishu-mail-settings";
const FEISHU_USER_TOKEN_KV_KEY = "feishu-user-token";
const FEISHU_OAUTH_STATE_KV_KEY = "feishu-oauth-state";
const FEISHU_SUBSCRIPTION_KV_KEY = "feishu-mail-subscription";
const FEISHU_OAUTH_START_PATH = "/feishu/oauth/start";
const FEISHU_OAUTH_CALLBACK_PATH = "/feishu/oauth/callback";
const FEISHU_SUBSCRIBE_PATH = "/feishu/mail/subscribe";
const FEISHU_SUBSCRIPTION_STATUS_PATH = "/feishu/mail/subscription-status";
const FEISHU_AUTH_URL = "https://accounts.feishu.cn/open-apis/authen/v1/authorize";
const FEISHU_OAUTH_TOKEN_URL = FEISHU_API_BASE + "/authen/v2/oauth/token";
const FEISHU_USER_INFO_URL = FEISHU_API_BASE + "/authen/v1/user_info";
const FEISHU_OAUTH_REDIRECT_URI = "https://api.cnmas.top" + FEISHU_OAUTH_CALLBACK_PATH;
const FEISHU_OAUTH_SCOPES = [
  "offline_access",
  "mail:event",
  "mail:user_mailbox.message:readonly",
  "mail:user_mailbox.message.address:read",
  "mail:user_mailbox.message.body:read",
  "mail:user_mailbox.message.subject:read",
].join(" ");
const FEISHU_OAUTH_STATE_TTL = 600;
const FEISHU_USER_TOKEN_SKEW_MS = 60000;
const FEISHU_MAIL_EVENT_TYPE = 1; // Official SDK: EventTypeMessage = 1.
const FEISHU_MAX_BODY_BYTES = 262144;
const FEISHU_MAX_IGNORE_SENDERS = 100;
const FEISHU_DEDUPE_SECONDS = 3600;
const FEISHU_SETTINGS_CACHE_MS = 60000;
const FEISHU_SUMMARY_CHARS = 200;
const WECOM_MARKDOWN_MAX_BYTES = 4000;

let feishuUserTokenCache = { token: "", expiresAt: 0 };
let feishuUserTokenRefresh = null;
let feishuSettingsCache = { value: null, expiresAt: 0 };
const WECOM_COMMANDS = {
  "wallpaper": {
    eventType: GH_WALLPAPER_DISPATCH_EVENT,
    label: "Bing WallPaper action",
    url: "https://github.com/" + GH_DISPATCH_REPO + "/actions/workflows/BingWallPaper.yml",
  },
};

function workerLog(level, event, fields) {
  const entry = { event, ...fields };
  const method = level === "error" ? "error" : level === "warn" ? "warn" : "log";
  console[method](entry);
}

// ---------------------------------------------------------------------------
// Enterprise WeChat "智能机器人" API callback support
// ---------------------------------------------------------------------------
const WECOM_TEXT = new TextEncoder();
const WECOM_TEXT_DECODER = new TextDecoder();

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function xorBytes(a, b) {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i];
  return out;
}

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(String(value));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function safeEqual(a, b) {
  const left = String(a);
  const right = String(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function csvList(value) {
  return String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

async function loadWeComAes(env) {
  if (!env.WECOM_BOT_AES_KEY) throw new Error("WECOM_BOT_AES_KEY is not configured");
  const raw = String(env.WECOM_BOT_AES_KEY);
  const padded = raw + "=".repeat((4 - raw.length % 4) % 4);
  const keyBytes = base64ToBytes(padded);
  if (keyBytes.length !== 32) throw new Error("WECOM_BOT_AES_KEY must decode to 32 bytes");
  return {
    key: await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["encrypt", "decrypt"]),
    iv: keyBytes.slice(0, 16),
  };
}

function wecomSignature(token, timestamp, nonce, encrypted) {
  const raw = [String(token), String(timestamp), String(nonce), String(encrypted)].sort().join("");
  return crypto.subtle.digest("SHA-1", WECOM_TEXT.encode(raw)).then((digest) =>
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""));
}

async function aesBlockEncrypt(key, block) {
  const output = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: new Uint8Array(16) }, key, block));
  return output.slice(0, 16);
}

// WebCrypto always applies PKCS#7 padding, while WeCom pads to 32 bytes.
// Decrypt one raw AES block by appending a crafted block that decrypts to a
// valid full padding block; WebCrypto then strips only that extra block.
async function aesBlockDecrypt(key, block) {
  const extra = await aesBlockEncrypt(key, xorBytes(block, new Uint8Array(16).fill(16)));
  const output = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-CBC", iv: new Uint8Array(16) }, key, concatBytes(block, extra)));
  return output.slice(0, 16);
}

async function wecomAesDecrypt(key, iv, ciphertext) {
  if (!ciphertext.length || ciphertext.length % 16 !== 0) throw new Error("invalid ciphertext length");
  const blocks = [];
  let previous = iv;
  for (let offset = 0; offset < ciphertext.length; offset += 16) {
    const block = ciphertext.slice(offset, offset + 16);
    blocks.push(xorBytes(await aesBlockDecrypt(key, block), previous));
    previous = block;
  }
  const padded = concatBytes(...blocks);
  const pad = padded[padded.length - 1];
  if (pad < 1 || pad > 32 || pad > padded.length) throw new Error("invalid padding");
  for (let i = padded.length - pad; i < padded.length; i++) {
    if (padded[i] !== pad) throw new Error("invalid padding");
  }
  return padded.slice(0, padded.length - pad);
}

async function wecomAesEncrypt(key, iv, plaintext) {
  const pad = 32 - (plaintext.length % 32);
  const padded = concatBytes(plaintext, new Uint8Array(pad).fill(pad));
  const output = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-CBC", iv }, key, padded));
  // Drop WebCrypto's own extra PKCS#7 block.
  return output.slice(0, padded.length);
}

async function wecomDecryptMessage(env, encrypted) {
  const { key, iv } = await loadWeComAes(env);
  const plain = await wecomAesDecrypt(key, iv, base64ToBytes(encrypted));
  if (plain.length < 20) throw new Error("decrypted message too short");
  const messageLength = ((plain[16] << 24) | (plain[17] << 16) | (plain[18] << 8) | plain[19]) >>> 0;
  if (messageLength > plain.length - 20) throw new Error("invalid message length");
  const message = plain.slice(20, 20 + messageLength);
  const receiveId = WECOM_TEXT_DECODER.decode(plain.slice(20 + messageLength));
  if (receiveId !== "") throw new Error("unexpected receiveid");
  return WECOM_TEXT_DECODER.decode(message);
}

function wecomEnvelope(plaintext) {
  const message = WECOM_TEXT.encode(plaintext);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, message.length, false);
  return concatBytes(crypto.getRandomValues(new Uint8Array(16)), length, message);
}

async function wecomEncryptedReply(env, plaintext, nonce) {
  if (!env.WECOM_BOT_TOKEN) throw new Error("WECOM_BOT_TOKEN is not configured");
  const { key, iv } = await loadWeComAes(env);
  const encrypted = bytesToBase64(await wecomAesEncrypt(key, iv, wecomEnvelope(plaintext)));
  const timestamp = Math.floor(Date.now() / 1000);
  const replyNonce = nonce || String(Math.floor(Math.random() * 1e9));
  const signature = await wecomSignature(env.WECOM_BOT_TOKEN, timestamp, replyNonce, encrypted);
  return new Response(JSON.stringify({
    encrypt: encrypted, msgsignature: signature, timestamp, nonce: replyNonce,
  }), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function wecomCommand(text) {
  return String(text || "").replace(/@\S+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}

function wecomAuthorization(env, message) {
  const users = csvList(env.WECOM_ALLOWED_USERIDS);
  const chats = csvList(env.WECOM_ALLOWED_CHATIDS);
  const userid = String((message.from && message.from.userid) || "");
  const chatid = String(message.chatid || "");
  const userOk = users.length === 0 ? chatid !== "" : users.includes("*") || users.includes(userid);
  const chatOk = chats.length === 0 ? true : chats.includes("*") || chats.includes(chatid);
  return {
    ok: (users.length > 0 || chats.length > 0) && userOk && chatOk,
    userid, chatid,
  };
}

async function wecomSeenMessage(msgid) {
  if (!msgid || typeof caches === "undefined" || !caches.default) return false;
  try {
    const key = new Request("https://wecom-bot-dedupe.internal/" + encodeURIComponent(msgid));
    return !!(await caches.default.match(key));
  } catch {
    return false;
  }
}

async function wecomMarkMessage(msgid) {
  if (!msgid || typeof caches === "undefined" || !caches.default) return;
  try {
    await caches.default.put(
      new Request("https://wecom-bot-dedupe.internal/" + encodeURIComponent(msgid)),
      new Response("1", { headers: { "Cache-Control": "max-age=600" } }));
  } catch {
    // Dedupe is best-effort; GitHub dispatch already succeeded.
  }
}

function wecomTextReply(id, content) {
  return JSON.stringify({
    msgtype: "stream",
    stream: { id: String(id || "wecom-bot"), finish: true, content },
  });
}

async function handleWeComBot(request, env, ctx) {
  const url = new URL(request.url);
  const params = {
    signature: url.searchParams.get("msg_signature") || "",
    timestamp: url.searchParams.get("timestamp") || "",
    nonce: url.searchParams.get("nonce") || "",
    echostr: url.searchParams.get("echostr") || "",
  };
  if (!env.WECOM_BOT_TOKEN || !env.WECOM_BOT_AES_KEY) {
    workerLog("error", "wecom_bot", { status: "configuration_error" });
    return new Response("WeCom bot is not configured", { status: 500 });
  }
  if (!params.signature || !params.timestamp || !params.nonce) {
    workerLog("warn", "wecom_bot", { status: "missing_signature_parameters", method: request.method });
    return new Response("Missing signature parameters", { status: 400 });
  }
  workerLog("info", "wecom_bot", {
    status: "received", method: request.method,
    phase: request.method === "GET" ? "verify_url" : "message",
  });

  try {
    if (request.method === "GET") {
      if (!params.echostr) return new Response("Missing echostr", { status: 400 });
      const expected = await wecomSignature(
        env.WECOM_BOT_TOKEN, params.timestamp, params.nonce, params.echostr);
      if (!safeEqual(expected, params.signature)) {
        workerLog("warn", "wecom_bot", { status: "signature_rejected", phase: "verify_url" });
        return new Response("Invalid signature", { status: 403 });
      }
      const plaintext = await wecomDecryptMessage(env, params.echostr);
      return new Response(plaintext, {
        status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const rawBody = await request.text();
    if (rawBody.length > 65536) return new Response("Payload too large", { status: 413 });
    let body;
    try { body = JSON.parse(rawBody); } catch { return new Response("Invalid JSON", { status: 400 }); }
    if (!body || typeof body.encrypt !== "string") {
      return new Response("Missing encrypt", { status: 400 });
    }
    const expected = await wecomSignature(
      env.WECOM_BOT_TOKEN, params.timestamp, params.nonce, body.encrypt);
    if (!safeEqual(expected, params.signature)) {
      workerLog("warn", "wecom_bot", { status: "signature_rejected", phase: "message" });
      return new Response("Invalid signature", { status: 403 });
    }

    const plaintext = await wecomDecryptMessage(env, body.encrypt);
    let message;
    try { message = JSON.parse(plaintext); } catch { return new Response("Invalid message", { status: 400 }); }
    if (!message) return new Response("Invalid message", { status: 400 });
    if (message.msgtype !== "text") {
      // Events such as enter_chat and template-card clicks have no command.
      // Acknowledge without replying so WeCom does not treat it as an error.
      return new Response(null, { status: 204 });
    }

    const command = wecomCommand(message.text && message.text.content).slice(0, 80);
    const auth = wecomAuthorization(env, message);
    if (!auth.ok) {
      workerLog("warn", "wecom_bot", {
        status: "authorization_denied", command,
        configured: !!(env.WECOM_ALLOWED_USERIDS || env.WECOM_ALLOWED_CHATIDS),
      });
      return wecomEncryptedReply(env, wecomTextReply(message.msgid,
        "未授权。\nuserid: " + (auth.userid || "(empty)") +
        "\nchatid: " + (auth.chatid || "(empty)") +
        "\n请把上面的 userid 或 chatid 加入 Worker 的 WECOM_ALLOWED_USERIDS / WECOM_ALLOWED_CHATIDS。"),
        params.nonce);
    }

    if (await wecomSeenMessage(message.msgid)) {
      return wecomEncryptedReply(env, wecomTextReply(message.msgid, "该请求已处理，请勿重复发送。"), params.nonce);
    }

    const action = WECOM_COMMANDS[command];
    if (!action) {
      workerLog("info", "wecom_bot", { status: "unknown_command", command });
      return wecomEncryptedReply(env, wecomTextReply(message.msgid,
        "可用命令：\nwallpaper"), params.nonce);
    }

    try {
      await dispatchGitHub(env, action.eventType, { source: "wecom-bot" });
      await wecomMarkMessage(message.msgid);
      workerLog("info", "wecom_bot", {
        status: "dispatched", command, dispatch_type: "wallpaper",
      });
      return wecomEncryptedReply(env, wecomTextReply(message.msgid,
        "已提交 " + action.label + "。\n" + action.url), params.nonce);
    } catch (error) {
      workerLog("error", "wecom_bot", {
        status: "dispatch_failed", command, dispatch_type: "wallpaper",
      });
      return wecomEncryptedReply(env, wecomTextReply(message.msgid,
        "触发失败：" + ((error && error.message) || error)), params.nonce);
    }
  } catch (error) {
    workerLog("error", "wecom_bot", { status: "error", message: String(error && error.message || error).slice(0, 200) });
    return new Response("WeCom bot error", { status: 500 });
  }
}

function dispatchLogFields(eventType, payload) {
  if (eventType === GH_WALLPAPER_DISPATCH_EVENT && payload.source === "wecom-bot") {
    return { dispatch_type: "wallpaper" };
  }
  if (eventType === GH_PODCAST_EVENT) {
    return {
      dispatch_type: "podcast",
      source: payload.source,
    };
  }
  if (eventType === GH_VIDEO_TRANSCODE_EVENT) {
    return { dispatch_type: "video_transcode" };
  }
  if (eventType === GH_VIDEO_CLEANUP_EVENT) {
    return { dispatch_type: "video_cleanup", beijing_date: payload.beijing_date };
  }
  if (eventType === GH_STOCK_DISPATCH_EVENT || eventType === GH_DETAIL_MAIL_EVENT) {
    return {
      dispatch_type: eventType === GH_DETAIL_MAIL_EVENT ? "stock_detail_mail" : "stock",
      force_reports: payload.force_reports === true,
      force_dividends: payload.force_dividends === true,
    };
  }
  if (eventType === GH_ANNUAL_DISPATCH_EVENT) {
    return {
      dispatch_type: "annual",
      year: payload.year,
      beijing_date: payload.beijing_date,
    };
  }
  if (eventType === GH_BIWEEKLY_SUMMARY_EVENT) {
    return {
      dispatch_type: "biweekly_summary",
      beijing_date: payload.beijing_date,
      run_key: payload.run_key,
    };
  }
  if (eventType === GH_BLOG_PUBLISH_EVENT) {
    return {
      dispatch_type: "blog_publish",
      post_id: payload.id,
      publish: payload.publish === true,
    };
  }
  return {
    dispatch_type: "scheduled",
    beijing_date: payload.beijing_date,
    mode: payload.light_mode ? "light" : "full",
  };
}

async function dispatchGitHubTo(repo, token, eventType, clientPayload) {
  const started = Date.now();
  const logFields = dispatchLogFields(eventType, clientPayload);
  if (!token) {
    workerLog("error", "github_dispatch", {
      ...logFields, status: "configuration_error", duration_ms: 0,
    });
    throw new Error("GitHub dispatch token is not configured");
  }
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    let response;
    try {
      response = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + token,
          "Accept": "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "family-tracker-worker",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({ event_type: eventType, client_payload: clientPayload }),
      });
    } catch (error) {
      // The request may have reached GitHub even when its response was lost.
      // Do not retry this ambiguous case because that can create duplicate runs.
      workerLog("error", "github_dispatch", {
        ...logFields, status: "network_error", duration_ms: Date.now() - started,
      });
      throw error;
    }
    if (response && response.status === 204) {
      workerLog("info", "github_dispatch", {
        ...logFields, status: "accepted", github_status: 204,
        attempts: attempt + 1, duration_ms: Date.now() - started,
      });
      return;
    }
    if (response && response.status !== 429 && response.status < 500) {
      let detail = "";
      try { detail = await response.text(); } catch {}
      workerLog("error", "github_dispatch", {
        ...logFields, status: "rejected", github_status: response.status,
        attempts: attempt + 1, duration_ms: Date.now() - started,
      });
      throw new Error("GitHub dispatch failed " + response.status + (detail ? ": " + detail.slice(0, 300) : ""));
    }
    if (response) lastError = new Error("GitHub dispatch failed " + response.status);
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  workerLog("error", "github_dispatch", {
    ...logFields, status: "retry_exhausted", attempts: 3,
    duration_ms: Date.now() - started,
  });
  throw lastError || new Error("GitHub dispatch failed");
}

async function dispatchGitHub(env, eventType, clientPayload) {
  return dispatchGitHubTo(GH_DISPATCH_REPO, env.GH_DISPATCH_TOKEN, eventType, clientPayload);
}

// Public blog (blog.cnmas.top) publishing lives in the private source repo.
// BLOG_DEPLOY_TOKEN (or legacy GH_BLOG_TOKEN): fine-grained PAT with
// Contents:write on zhuzxmas/blog_source_code.
const GH_BLOG_REPO = "zhuzxmas/blog_source_code";

function blogDispatchToken(env) {
  return (env && (env.BLOG_DEPLOY_TOKEN || env.GH_BLOG_TOKEN)) || "";
}

async function dispatchBlogGitHub(env, clientPayload) {
  return dispatchGitHubTo(GH_BLOG_REPO, blogDispatchToken(env), GH_BLOG_PUBLISH_EVENT, clientPayload);
}

// The owner is the same admin address that already guards stock emails
// (STOCK_ADMIN_EMAIL); BLOG_OWNER_EMAIL is an optional override.
function isBlogOwner(email, env) {
  const owner = String(
    (env && (env.BLOG_OWNER_EMAIL || env.STOCK_ADMIN_EMAIL)) || "").trim().toLowerCase();
  return !!owner && String(email || "").toLowerCase() === owner;
}

async function handleBlogPublish(request, env, email, origin) {
  let body;
  try { body = await request.json(); } catch { body = null; }
  if (!body || typeof body !== "object") {
    return jsonError(400, "Invalid request body.", origin);
  }
  const id = String(body.id || "").trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) {
    return jsonError(400, "Invalid article id.", origin);
  }
  const publish = body.publish === true;
  // Only the blog owner may publish, refresh, or unpublish articles.
  if (!isBlogOwner(email, env)) {
    workerLog("warn", "blog_publish", { status: "denied", reason: "not_owner" });
    return jsonError(403, "Only the blog owner can publish or unpublish articles.", origin);
  }
  try {
    await dispatchBlogGitHub(env, { id, publish, published_at: new Date().toISOString(), requested_by: email });
  } catch (e) {
    return jsonError(502, "GitHub dispatch failed: " + ((e && e.message) || e), origin);
  }
  return new Response(JSON.stringify({ ok: true, id, publish }), {
    status: 202,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

function beijingSchedule(scheduledTime) {
  const beijing = new Date(Number(scheduledTime) + 8 * 60 * 60 * 1000);
  const weekday = beijing.getUTCDay();
  if (weekday === 0 || weekday === 6) return null;
  return {
    beijing_date: beijing.toISOString().slice(0, 10),
    light_mode: weekday >= 2 && weekday <= 5,
    scheduled: true,
  };
}

function beijingDate(scheduledTime) {
  return new Date(Number(scheduledTime) + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function notifyText(value, max = 80) {
  return String(value == null ? "" : value).replace(/[\r\n]+/g, " ").trim().slice(0, max);
}

function notifyMoney(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : "0.00";
}

function notifySignedMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0.00";
  const s = n.toFixed(2);
  return n > 0 ? "+" + s : s;
}

function notifyPrice(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(3) : "0.000";
}

function notifyRate(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(4) : "";
}

function buildStockTradeMessage(body) {
  const trade = (body && body.trade && typeof body.trade === "object") ? body.trade : {};
  const action = notifyText(body && body.action, 16);
  const actionLabel = action === "add" ? "新增交易"
    : action === "edit" ? "修改交易"
    : action === "delete" ? "删除交易" : "股票交易";
  const shares = Number(trade.shares) || 0;
  const isHk = String(trade.code || "").trim().toUpperCase().startsWith("H");
  const fx = Number(trade.fx);
  const side = action === "delete" ? ""
    : (shares < 0 ? "买入" : shares > 0 ? "卖出" : "股息/红利");
  const lines = [
    "### 股票交易提醒",
    "",
    "> 操作：" + actionLabel + (side ? "（" + side + "）" : ""),
    "> 股票：" + (notifyText(trade.code, 40) || "(未知)"),
  ];
  if (trade.account) lines.push("> 账户：" + notifyText(trade.account, 40));
  if (trade.date) lines.push("> 日期：" + notifyText(trade.date, 20));
  if (action !== "delete") {
    lines.push("> 股数：" + (Number.isFinite(Number(trade.shares)) ? String(Number(trade.shares)) : "0"));
    if (isHk) {
      lines.push("> 港股价格：HK$" + notifyPrice(trade.price));
      if (Number.isFinite(fx) && fx > 0) lines.push("> 汇率：" + notifyRate(fx));
      lines.push("> 成交金额（人民币）：" + notifyMoney(trade.amount));
    } else {
      lines.push("> 价格：" + notifyPrice(trade.price));
      lines.push("> 成交金额：" + notifyMoney(trade.amount));
    }
    lines.push("> 佣金：" + notifyMoney(trade.commission)
      + "　印花税：" + notifyMoney(trade.stampTax)
      + "　过户费：" + notifyMoney(trade.transferFee));
    lines.push("> 总金额：" + notifyMoney(trade.total));
  }
  const realized = (body && body.realized && typeof body.realized === "object")
    ? body.realized : null;
  const realizedPnl = realized ? Number(realized.pnl) : NaN;
  if (action === "delete") {
    if (Number.isFinite(realizedPnl)) {
      lines.push("> 已删除交易已实现收益：" + notifySignedMoney(realizedPnl)
        + "（将同步冲减收入）");
    }
  } else if (shares < 0) {
    lines.push("> 本次已实现收益：—（买入）");
  } else if (Number.isFinite(realizedPnl)) {
    const kind = notifyText(realized.kind, 16);
    let line = "> " + (kind === "dividend" ? "本次股息收益" : "本次已实现收益")
      + "：" + notifySignedMoney(realizedPnl);
    const proceeds = Number(realized.proceeds);
    const cost = Number(realized.costBasis);
    if (kind !== "dividend" && Number.isFinite(proceeds) && Number.isFinite(cost)) {
      line += "（卖出金额 " + notifyMoney(proceeds) + " / 成本 " + notifyMoney(cost) + "）";
    }
    lines.push(line);
  } else if (shares > 0) {
    lines.push("> 本次已实现收益：—");
  }
  const operator = notifyText(body && body.operator, 40);
  if (operator) lines.push("> 操作人：" + operator);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Feishu mailbox -> Enterprise WeChat notifications
// ---------------------------------------------------------------------------
function feishuHex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function feishuSha256Hex(text) {
  return feishuHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

// AES-256-CBC: key = SHA-256(encryptKey), iv = first 16 bytes of ciphertext,
// PKCS#7 padding (WebCrypto strips it on decrypt).
async function feishuDecrypt(encryptKey, encryptedBase64) {
  const keyBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encryptKey));
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["decrypt"]);
  const raw = base64ToBytes(encryptedBase64);
  if (raw.length < 32 || raw.length % 16 !== 0) throw new Error("invalid ciphertext");
  const iv = raw.slice(0, 16);
  const data = raw.slice(16);
  const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, data);
  return new TextDecoder().decode(plain);
}

function feishuNormalizeSenderRule(value) {
  const rule = String(value || "").trim().toLowerCase();
  if (!rule || rule.length > 254) return "";
  if (rule.startsWith("@")) {
    return /^@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(rule) ? rule : "";
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rule) ? rule : "";
}

function feishuNormalizeIgnoreList(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const rule = feishuNormalizeSenderRule(item);
    if (rule && !out.includes(rule)) out.push(rule);
    if (out.length >= FEISHU_MAX_IGNORE_SENDERS) break;
  }
  return out;
}

function feishuDedupeRequest(id) {
  return new Request("https://feishu-mail-dedupe.internal/" + encodeURIComponent(id));
}

const feishuSeenIds = new Set();

async function reserveFeishuMessage(id) {
  if (!id) return false;
  if (typeof caches !== "undefined" && caches.default) {
    try {
      const key = feishuDedupeRequest(id);
      if (await caches.default.match(key)) return true;
      await caches.default.put(key, new Response("1", {
        headers: { "Cache-Control": "max-age=" + FEISHU_DEDUPE_SECONDS },
      }));
      return false;
    } catch {
      // Fall through to the in-isolate guard.
    }
  }
  if (feishuSeenIds.has(id)) return true;
  if (feishuSeenIds.size > 2000) feishuSeenIds.clear();
  feishuSeenIds.add(id);
  return false;
}

async function feishuLoadSettings(env) {
  const now = Date.now();
  if (feishuSettingsCache.value && now < feishuSettingsCache.expiresAt) {
    return feishuSettingsCache.value;
  }
  let ignoreSenders = [];
  const kv = env && env.FEISHU_MAIL_KV;
  if (kv) {
    try {
      const stored = await kv.get(FEISHU_SETTINGS_KV_KEY, "json");
      if (stored && typeof stored === "object") {
        ignoreSenders = feishuNormalizeIgnoreList(stored.ignore_senders);
      }
    } catch (e) {
      workerLog("warn", "feishu_mail", {
        status: "settings_read_error", message: String((e && e.message) || e),
      });
    }
  }
  const value = { ignoreSenders };
  feishuSettingsCache = { value, expiresAt: now + FEISHU_SETTINGS_CACHE_MS };
  return value;
}

async function feishuStoreSettings(env, ignoreSenders) {
  const normalized = feishuNormalizeIgnoreList(ignoreSenders);
  const value = { ignoreSenders: normalized };
  feishuSettingsCache = { value, expiresAt: Date.now() + FEISHU_SETTINGS_CACHE_MS };
  const kv = env && env.FEISHU_MAIL_KV;
  if (!kv) return { ok: false, message: "Worker 未绑定 KV（FEISHU_MAIL_KV）。", ignoreSenders: normalized };
  if (typeof kv.put !== "function") {
    return { ok: false, message: "Worker 未绑定 KV（FEISHU_MAIL_KV）。", ignoreSenders: normalized };
  }
  await kv.put(FEISHU_SETTINGS_KV_KEY, JSON.stringify({
    version: 1, ignore_senders: normalized, updatedAt: new Date().toISOString(),
  }));
  return { ok: true, ignoreSenders: normalized };
}

// GET /feishu-mail-settings (Bearer Graph auth) -> current KV mirror
// POST /feishu-mail-settings {ignore_senders:[...]} -> validate + write KV mirror
async function handleFeishuSettings(request, env, origin) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const email = await authorize(token, env);
  if (!email) {
    return jsonError(403, "未授权：此账号无权使用该功能。", origin);
  }
  if (request.method === "GET") {
    const settings = await feishuLoadSettings(env);
    return new Response(JSON.stringify({ ok: true, ignore_senders: settings.ignoreSenders }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) },
    });
  }
  if (request.method !== "POST") {
    return jsonError(405, "Method not allowed", origin);
  }
  let body;
  try { body = await request.json(); } catch { body = null; }
  if (!body || !Array.isArray(body.ignore_senders)) {
    return jsonError(400, "缺少 ignore_senders 数组。", origin);
  }
  const invalid = body.ignore_senders.filter((item) => !feishuNormalizeSenderRule(item));
  if (invalid.length) {
    return jsonError(400, "忽略规则格式不合法（应为完整邮箱或 @域名）。", origin);
  }
  try {
    const result = await feishuStoreSettings(env, body.ignore_senders);
    if (!result.ok) return jsonError(500, result.message, origin);
    workerLog("info", "feishu_mail_settings", { status: "saved", count: result.ignoreSenders.length });
    return new Response(JSON.stringify({ ok: true, ignore_senders: result.ignoreSenders }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) },
    });
  } catch (e) {
    workerLog("error", "feishu_mail_settings", { status: "save_error", message: String((e && e.message) || e) });
    return jsonError(502, "写入 KV 失败：" + ((e && e.message) || e), origin);
  }
}

function feishuJsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// POST /feishu/mail-webhook — Feishu event callback (no Microsoft token).
// Feishu requires every response (success and failure) to be JSON.
async function handleFeishuMail(request, env, ctx) {
  if (request.method !== "POST") {
    return feishuJsonResponse({ error: "Method not allowed" }, 405);
  }
  const encryptKey = String((env && env.FEISHU_ENCRYPT_KEY) || "").trim();
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > FEISHU_MAX_BODY_BYTES) {
    return feishuJsonResponse({ error: "Payload too large" }, 413);
  }
  let rawBody;
  try { rawBody = await request.text(); } catch { return feishuJsonResponse({ error: "Bad body" }, 400); }
  if (new TextEncoder().encode(rawBody).length > FEISHU_MAX_BODY_BYTES) {
    return feishuJsonResponse({ error: "Payload too large" }, 413);
  }

  let envelope;
  try { envelope = JSON.parse(rawBody); } catch { envelope = null; }
  const isEncrypted = !!(envelope && typeof envelope.encrypt === "string");

  // Resolve payload first: encrypted envelope -> decrypt; plaintext -> as-is.
  let payload = null;
  if (isEncrypted) {
    if (!encryptKey) {
      workerLog("error", "feishu_mail", { status: "configuration_error", missing: "FEISHU_ENCRYPT_KEY" });
      return feishuJsonResponse({ error: "FEISHU_ENCRYPT_KEY is not configured" }, 500);
    }
    try {
      payload = JSON.parse(await feishuDecrypt(encryptKey, envelope.encrypt));
    } catch (e) {
      workerLog("warn", "feishu_mail", { status: "decrypt_error", message: String((e && e.message) || e) });
      // Fall through: maybe the body is actually a plaintext url_verification.
    }
  } else if (envelope && typeof envelope === "object") {
    payload = envelope;
  }

  if (!payload || typeof payload !== "object") {
    return feishuJsonResponse({ error: "Invalid payload" }, 400);
  }

  const verifyToken = String((env && env.FEISHU_VERIFY_TOKEN) || "").trim();

  // URL verification handshake (plaintext or decrypted). Feishu only checks the
  // echoed challenge, so don't gate this on signature headers.
  if (payload.type === "url_verification") {
    const token = String(payload.token || "");
    if (verifyToken && !safeEqual(token, verifyToken)) {
      workerLog("warn", "feishu_mail", { status: "bad_token" });
      return feishuJsonResponse({ error: "Invalid token" }, 401);
    }
    workerLog("info", "feishu_mail", { status: "url_verification_ok" });
    return feishuJsonResponse({ challenge: payload.challenge }, 200);
  }

  // Regular events must be encrypted + signed when an Encrypt Key is configured.
  if (encryptKey) {
    if (!isEncrypted) {
      workerLog("warn", "feishu_mail", { status: "plaintext_rejected" });
      return feishuJsonResponse({ error: "Encrypted payload required" }, 400);
    }
    // Signature: sha256(timestamp + nonce + encryptKey + rawBody)
    const timestamp = request.headers.get("X-Lark-Request-Timestamp") || "";
    const nonce = request.headers.get("X-Lark-Request-Nonce") || "";
    const signature = (request.headers.get("X-Lark-Signature") || "").toLowerCase();
    if (!timestamp || !nonce || !signature) {
      workerLog("warn", "feishu_mail", { status: "missing_signature_headers" });
      return feishuJsonResponse({ error: "Missing signature headers" }, 401);
    }
    const expected = await feishuSha256Hex(timestamp + nonce + encryptKey + rawBody);
    if (!safeEqual(expected, signature)) {
      workerLog("warn", "feishu_mail", { status: "bad_signature" });
      return feishuJsonResponse({ error: "Invalid signature" }, 401);
    }
  }

  const header = payload.header || {};
  if (verifyToken && !safeEqual(String(header.token || ""), verifyToken)) {
    workerLog("warn", "feishu_mail", { status: "bad_token" });
    return feishuJsonResponse({ error: "Invalid token" }, 401);
  }

  // Acknowledge immediately (Feishu retries when no response within 3 seconds).
  if (header.event_type === FEISHU_MAIL_EVENT) {
    const event = payload.event || {};
    const work = processFeishuMailEvent(env, event, header).catch((e) => {
      workerLog("error", "feishu_mail", { status: "process_error", message: String((e && e.message) || e) });
    });
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(work);
    else await work;
  }
  return feishuJsonResponse({ code: 0 }, 200);
}

function feishuAppCredentials(env) {
  const appId = String((env && env.FEISHU_APP_ID) || "").trim();
  const appSecret = String((env && env.FEISHU_APP_SECRET) || "").trim();
  if (!appId || !appSecret) throw new Error("FEISHU_APP_ID / FEISHU_APP_SECRET is not configured");
  return { appId, appSecret };
}

function feishuUserTokenKv(env) {
  const kv = env && env.FEISHU_MAIL_KV;
  return kv && typeof kv.get === "function" && typeof kv.put === "function" ? kv : null;
}

async function feishuReadUserToken(env) {
  const kv = feishuUserTokenKv(env);
  if (!kv) return null;
  try {
    const stored = await kv.get(FEISHU_USER_TOKEN_KV_KEY, "json");
    return stored && typeof stored === "object" ? stored : null;
  } catch (e) {
    workerLog("warn", "feishu_mail", { status: "user_token_read_error", message: String((e && e.message) || e) });
    return null;
  }
}

async function feishuWriteUserToken(env, token) {
  const kv = feishuUserTokenKv(env);
  if (!kv) throw new Error("FEISHU_MAIL_KV is not bound");
  await kv.put(FEISHU_USER_TOKEN_KV_KEY, JSON.stringify(token));
  if (token.access_token) {
    feishuUserTokenCache = { token: token.access_token, expiresAt: Number(token.accessExpiresAt) || 0 };
  }
}

// Exchange a refresh_token for a new user_access_token + rotated refresh_token.
// The previous refresh_token is single-use and becomes invalid immediately.
async function feishuRefreshUserToken(env, stored) {
  const { appId, appSecret } = feishuAppCredentials(env);
  if (!stored || !stored.refresh_token) throw new Error("no refresh_token stored; authorize again");
  const res = await fetch(FEISHU_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      grant_type: "refresh_token",
      client_id: appId,
      client_secret: appSecret,
      refresh_token: stored.refresh_token,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.code !== 0 || !data.access_token) {
    throw new Error("refresh_token failed: " + ((data && (data.error_description || data.error || data.code)) || res.status));
  }
  const now = Date.now();
  const expiresIn = Math.max(60, Number(data.expires_in || 7200));
  const next = {
    access_token: data.access_token,
    accessExpiresAt: now + expiresIn * 1000,
    refresh_token: data.refresh_token || stored.refresh_token,
    refreshExpiresAt: data.refresh_token_expires_in
      ? now + Math.max(60, Number(data.refresh_token_expires_in)) * 1000
      : (Number(stored.refreshExpiresAt) || 0),
    scope: data.scope || stored.scope || "",
    mailAddress: stored.mailAddress || "",
    openId: stored.openId || "",
    userId: stored.userId || "",
    updatedAt: new Date().toISOString(),
  };
  await feishuWriteUserToken(env, next);
  workerLog("info", "feishu_mail", { status: "user_token_refreshed" });
  return next;
}

// Returns a valid user_access_token, refreshing it when needed.
// Concurrent callers share one refresh so the single-use refresh_token is not replayed.
async function feishuUserAccessToken(env) {
  const now = Date.now();
  const stored = await feishuReadUserToken(env);
  if (!stored) throw new Error("no user token stored; open /feishu/oauth/start to authorize");
  if (stored.access_token && Number(stored.accessExpiresAt) - FEISHU_USER_TOKEN_SKEW_MS > now) {
    return { token: stored.access_token, record: stored };
  }
  if (!feishuUserTokenRefresh) {
    feishuUserTokenRefresh = feishuRefreshUserToken(env, stored)
      .finally(() => { feishuUserTokenRefresh = null; });
  }
  const refreshed = await feishuUserTokenRefresh;
  return { token: refreshed.access_token, record: refreshed };
}

// Daily cron keepalive: even when no mail arrives, redeem the rotating
// refresh_token before it expires. A valid access token is left untouched;
// after roughly two hours it naturally expires, so the next daily run refreshes.
async function feishuKeepaliveUserToken(env) {
  if (!feishuUserTokenKv(env)) {
    workerLog("info", "feishu_token_keepalive", { status: "skipped_no_kv" });
    return;
  }
  const stored = await feishuReadUserToken(env);
  if (!stored || !stored.refresh_token) {
    workerLog("info", "feishu_token_keepalive", { status: "skipped_not_authorized" });
    return;
  }
  try {
    const before = String(stored.access_token || "");
    const current = await feishuUserAccessToken(env);
    workerLog("info", "feishu_token_keepalive", {
      status: before && before === current.token ? "access_token_still_valid" : "refreshed",
      refresh_expires_at: Number(current.record && current.record.refreshExpiresAt) || 0,
    });
  } catch (e) {
    workerLog("error", "feishu_token_keepalive", {
      status: "failed", message: String((e && e.message) || e),
    });
  }
}

async function feishuGetMessage(env, mailAddress, messageId) {
  const { token } = await feishuUserAccessToken(env);
  const url = FEISHU_API_BASE + "/mail/v1/user_mailboxes/" + encodeURIComponent(mailAddress) +
    "/messages/" + encodeURIComponent(messageId) + "?format=plain_text_full";
  const res = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.code !== 0) {
    throw new Error("get message failed: " + ((data && (data.msg || data.code)) || res.status));
  }
  return (data.data && data.data.message) || {};
}

function feishuSubscriptionMailboxIds(env) {
  const explicit = String((env && env.FEISHU_MAIL_ADDRESSES) || "").trim();
  const legacy = String((env && env.FEISHU_MAIL_ADDRESS) || "").trim();
  const values = (explicit || legacy || "me").split(",")
    .map((value) => value.trim()).filter(Boolean);
  return [...new Set(values)];
}

async function feishuMailboxSubscriptionRequest(env, mailboxId, method) {
  const { token } = await feishuUserAccessToken(env);
  const base = FEISHU_API_BASE + "/mail/v1/user_mailboxes/" +
    encodeURIComponent(mailboxId) + "/event/";
  const isSubscribe = method === "subscribe";
  const res = await fetch(base + (isSubscribe ? "subscribe" : "subscription"), {
    method: isSubscribe ? "POST" : "GET",
    headers: {
      Authorization: "Bearer " + token,
      ...(isSubscribe ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    },
    ...(isSubscribe ? { body: JSON.stringify({ event_type: FEISHU_MAIL_EVENT_TYPE }) } : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.code !== 0) {
    throw new Error((isSubscribe ? "subscribe" : "subscription") +
      " failed for " + mailboxId + ": " +
      ((data && (data.msg || data.code)) || res.status));
  }
  return {
    mailboxId,
    eventTypes: Array.isArray(data.data && data.data.event_types)
      ? data.data.event_types : (isSubscribe ? [FEISHU_MAIL_EVENT_TYPE] : []),
  };
}

async function feishuSubscribeMailboxes(env) {
  const results = [];
  for (const mailboxId of feishuSubscriptionMailboxIds(env)) {
    try {
      await feishuMailboxSubscriptionRequest(env, mailboxId, "subscribe");
      const status = await feishuMailboxSubscriptionRequest(env, mailboxId, "subscription");
      const subscribed = status.eventTypes.includes(FEISHU_MAIL_EVENT_TYPE);
      results.push({ mailboxId, ok: subscribed, eventTypes: status.eventTypes });
    } catch (e) {
      results.push({ mailboxId, ok: false, error: String((e && e.message) || e) });
    }
  }
  const record = { eventType: FEISHU_MAIL_EVENT_TYPE, results, updatedAt: new Date().toISOString() };
  const kv = feishuUserTokenKv(env);
  if (kv) {
    try { await kv.put(FEISHU_SUBSCRIPTION_KV_KEY, JSON.stringify(record)); } catch {}
  }
  workerLog(results.every((item) => item.ok) ? "info" : "warn", "feishu_mail_subscription", {
    status: results.every((item) => item.ok) ? "subscribed" : "partial_failure",
    mailboxes: results.map((item) => ({ id: item.mailboxId, ok: item.ok, error: item.error || "" })),
  });
  return record;
}

async function feishuSubscriptionStatus(env) {
  const results = [];
  for (const mailboxId of feishuSubscriptionMailboxIds(env)) {
    try {
      const status = await feishuMailboxSubscriptionRequest(env, mailboxId, "subscription");
      results.push({
        mailboxId,
        ok: true,
        subscribed: status.eventTypes.includes(FEISHU_MAIL_EVENT_TYPE),
        eventTypes: status.eventTypes,
      });
    } catch (e) {
      results.push({ mailboxId, ok: false, subscribed: false, error: String((e && e.message) || e) });
    }
  }
  return { eventType: FEISHU_MAIL_EVENT_TYPE, results, checkedAt: new Date().toISOString() };
}

function feishuOAuthSecretAllowed(request, env) {
  const required = String((env && env.FEISHU_OAUTH_SECRET) || "").trim();
  if (!required) return true;
  return safeEqual(new URL(request.url).searchParams.get("key") || "", required);
}

async function handleFeishuSubscribe(request, env) {
  if (!feishuOAuthSecretAllowed(request, env)) {
    return feishuJsonResponse({ error: "Forbidden" }, 403);
  }
  const result = await feishuSubscribeMailboxes(env);
  const ok = result.results.length > 0 && result.results.every((item) => item.ok);
  return feishuJsonResponse({ ok, ...result }, ok ? 200 : 502);
}

async function handleFeishuSubscriptionStatus(request, env) {
  if (!feishuOAuthSecretAllowed(request, env)) {
    return feishuJsonResponse({ error: "Forbidden" }, 403);
  }
  try {
    const result = await feishuSubscriptionStatus(env);
    return feishuJsonResponse({ ok: result.results.every((item) => item.ok), ...result }, 200);
  } catch (e) {
    return feishuJsonResponse({ error: String((e && e.message) || e) }, 502);
  }
}

// ---------------------------------------------------------------------------
// Feishu user-identity OAuth (one-time setup for user_access_token/refresh_token)
// ---------------------------------------------------------------------------
function feishuEscapeHtml(text) {
  return String(text || "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function feishuOAuthPage(title, message) {
  return new Response(
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" + feishuEscapeHtml(title) + "</title>" +
    "<style>body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;padding:40px;color:#1f2937}" +
    "h1{font-size:20px}p{line-height:1.6;max-width:640px}</style></head><body>" +
    "<h1>" + feishuEscapeHtml(title) + "</h1><p>" + feishuEscapeHtml(message) + "</p></body></html>",
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

function feishuRandomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return feishuHex(arr);
}

// GET /feishu/oauth/start[?key=FEISHU_OAUTH_SECRET] -> 302 to Feishu consent page
async function handleFeishuOAuthStart(request, env) {
  const started = Date.now();
  workerLog("info", "feishu_oauth", { status: "start" });
  let appId;
  try { appId = feishuAppCredentials(env).appId; }
  catch (e) { return feishuOAuthPage("配置错误", String((e && e.message) || e)); }
  if (!feishuOAuthSecretAllowed(request, env)) {
    return new Response("Forbidden", { status: 403, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const kv = feishuUserTokenKv(env);
  if (!kv) return feishuOAuthPage("配置错误", "Worker 未绑定 KV（FEISHU_MAIL_KV）。");
  const state = feishuRandomHex(16);
  try {
    await kv.put(FEISHU_OAUTH_STATE_KV_KEY, JSON.stringify({ state, createdAt: new Date(started).toISOString() }), {
      expirationTtl: FEISHU_OAUTH_STATE_TTL,
    });
  } catch (e) {
    return feishuOAuthPage("配置错误", "保存授权状态失败：" + String((e && e.message) || e));
  }
  const url = new URL(FEISHU_AUTH_URL);
  url.searchParams.set("client_id", appId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", FEISHU_OAUTH_REDIRECT_URI);
  url.searchParams.set("scope", FEISHU_OAUTH_SCOPES);
  url.searchParams.set("state", state);
  url.searchParams.set("prompt", "consent");
  workerLog("info", "feishu_oauth", { status: "redirect", scopes: FEISHU_OAUTH_SCOPES });
  return new Response(null, { status: 302, headers: { Location: url.toString(), "Cache-Control": "no-store" } });
}

// GET /feishu/oauth/callback?code=...&state=...
async function handleFeishuOAuthCallback(request, env) {
  const params = new URL(request.url).searchParams;
  if (params.get("error")) {
    workerLog("warn", "feishu_oauth", { status: "denied", error: params.get("error") });
    return feishuOAuthPage("未授权", "飞书授权被取消或拒绝（" + params.get("error") + "）。");
  }
  const code = String(params.get("code") || "").trim();
  const state = String(params.get("state") || "").trim();
  if (!code || !state) return feishuOAuthPage("参数错误", "缺少 code 或 state。");
  const kv = feishuUserTokenKv(env);
  if (!kv) return feishuOAuthPage("配置错误", "Worker 未绑定 KV（FEISHU_MAIL_KV）。");
  let storedState = null;
  try {
    storedState = await kv.get(FEISHU_OAUTH_STATE_KV_KEY, "json");
  } catch {}
  if (!storedState || !safeEqual(String(storedState.state || ""), state)) {
    workerLog("warn", "feishu_oauth", { status: "bad_state" });
    return feishuOAuthPage("授权失败", "state 校验失败或已过期，请重新打开授权链接。");
  }
  // Consume the state so it cannot be replayed.
  try { await kv.delete(FEISHU_OAUTH_STATE_KV_KEY); } catch {}

  let appId, appSecret;
  try { ({ appId, appSecret } = feishuAppCredentials(env)); }
  catch (e) { return feishuOAuthPage("配置错误", String((e && e.message) || e)); }

  const now = Date.now();
  const tokenRes = await fetch(FEISHU_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: appId,
      client_secret: appSecret,
      code,
      redirect_uri: FEISHU_OAUTH_REDIRECT_URI,
    }),
  });
  const tokenData = await tokenRes.json().catch(() => null);
  if (!tokenRes.ok || !tokenData || tokenData.code !== 0 || !tokenData.access_token) {
    const detail = (tokenData && (tokenData.error_description || tokenData.error || tokenData.code)) || tokenRes.status;
    workerLog("error", "feishu_oauth", { status: "exchange_failed", detail: String(detail) });
    return feishuOAuthPage("授权失败", "用 code 换 token 失败：" + detail);
  }

  const token = {
    access_token: tokenData.access_token,
    accessExpiresAt: now + Math.max(60, Number(tokenData.expires_in || 7200)) * 1000,
    refresh_token: tokenData.refresh_token || "",
    refreshExpiresAt: tokenData.refresh_token_expires_in
      ? now + Math.max(60, Number(tokenData.refresh_token_expires_in)) * 1000 : 0,
    scope: tokenData.scope || "",
    mailAddress: "",
    openId: "",
    userId: "",
    updatedAt: new Date().toISOString(),
  };

  // Identify the authorized user (email / open_id) for the allow-list and mailbox id.
  let userInfo = null;
  try {
    const infoRes = await fetch(FEISHU_USER_INFO_URL, {
      headers: { Authorization: "Bearer " + token.access_token },
    });
    const infoData = await infoRes.json().catch(() => null);
    if (infoRes.ok && infoData && infoData.code === 0) userInfo = infoData.data || {};
  } catch {}

  const candidates = [];
  if (userInfo) {
    if (userInfo.email) candidates.push(userInfo.email);
    if (userInfo.enterprise_email) candidates.push(userInfo.enterprise_email);
    if (userInfo.open_id) candidates.push(userInfo.open_id);
    if (userInfo.user_id) candidates.push(userInfo.user_id);
  }
  const userEmail = String((userInfo && (userInfo.email || userInfo.enterprise_email)) || "").trim().toLowerCase();
  const allowedUser = String((env && env.FEISHU_MAIL_USER) || "").trim().toLowerCase();
  const allowedList = allowedUser ? allowedUser.split(",").map((s) => s.trim()).filter(Boolean) : [];
  if (allowedList.length) {
    const matched = candidates.some((c) => allowedList.includes(String(c).trim().toLowerCase()));
    if (!matched) {
      workerLog("warn", "feishu_oauth", { status: "user_not_allowed" });
      return feishuOAuthPage("授权失败", "当前飞书用户不在允许列表中（FEISHU_MAIL_USER）。");
    }
  }
  token.mailAddress = userEmail;
  token.openId = String((userInfo && userInfo.open_id) || "");
  token.userId = String((userInfo && userInfo.user_id) || "");

  try {
    await feishuWriteUserToken(env, token);
  } catch (e) {
    return feishuOAuthPage("授权失败", "保存 token 失败：" + String((e && e.message) || e));
  }
  workerLog("info", "feishu_oauth", {
    status: "success",
    has_refresh: !!token.refresh_token,
    scope: token.scope,
    has_mail_event: /\bmail:event\b/.test(token.scope || ""),
    has_mail_address: !!token.mailAddress,
  });
  if (!token.refresh_token) {
    return feishuOAuthPage("授权成功（缺少 refresh_token）",
      "已保存 user_access_token，但飞书没有返回 refresh_token。请确认应用已开通 offline_access 并重新授权。");
  }
  const subscription = await feishuSubscribeMailboxes(env);
  const subscribed = subscription.results.length > 0 &&
    subscription.results.every((item) => item.ok);
  if (!subscribed) {
    const detail = subscription.results.map((item) =>
      item.mailboxId + "：" + (item.ok ? "成功" : (item.error || "订阅失败"))).join("；");
    return feishuOAuthPage("授权成功，但邮箱事件订阅失败",
      "用户 token 已保存。专项订阅结果：" + detail +
      "。请检查邮箱 ID，或稍后调用 /feishu/mail/subscribe?key=... 重试。");
  }
  return feishuOAuthPage("授权和邮箱事件订阅成功",
    "飞书邮箱通知已完成授权及专项订阅，可以关闭此页面。");
}

function feishuStripHtml(html) {
  return String(html || "")
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&");
}

// Feishu returns body_plain_text/body_html as base64url, not display text.
// Keep a safe fallback because old/test payloads may already contain plain text.
function feishuDecodeBody(value) {
  const original = String(value || "");
  if (!original) return "";
  const compact = original.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9_-]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    return original;
  }
  try {
    const standard = compact.replace(/-/g, "+").replace(/_/g, "/");
    const padded = standard + "=".repeat((4 - standard.length % 4) % 4);
    const bytes = base64ToBytes(padded);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // Reject binary-looking output and fall back to the original value.
    const controls = (decoded.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g) || []).length;
    if (decoded && controls <= Math.max(1, Math.floor(decoded.length * 0.02))) return decoded;
  } catch {}
  return original;
}

function feishuCollapseText(text) {
  return String(text || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
}

function feishuTruncateBytes(text, maxBytes) {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const size = enc.encode(ch).length;
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out + "…";
}

function feishuBeijingTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  const shifted = new Date(n + 8 * 3600 * 1000);
  return shifted.toISOString().slice(0, 16).replace("T", " ");
}

function feishuIsIgnoredSender(address, mailAddress, rules, skipSelf) {
  const addr = String(address || "").trim().toLowerCase();
  const own = String(mailAddress || "").trim().toLowerCase();
  if (!addr) return false;
  if (skipSelf && own && addr === own) return true;
  return rules.some((rule) => rule.startsWith("@") ? addr.endsWith(rule) : addr === rule);
}

function buildFeishuMailSummary({ mailAddress, subject, fromName, fromAddr, dateMs, attachments, summary }) {
  const lines = [];
  lines.push("**📧 新邮件**");
  if (mailAddress) lines.push("> 收件人：" + feishuCollapseText(mailAddress));
  const fromText = fromName && fromAddr ? fromName + " <" + fromAddr + ">" : (fromAddr || fromName || "未知发件人");
  lines.push("> 发件人：" + feishuCollapseText(fromText));
  lines.push("> 主题：" + (feishuCollapseText(subject) || "（无主题）"));
  const when = feishuBeijingTime(dateMs);
  if (when) lines.push("> 时间：" + when);
  lines.push("> 附件：" + (Number(attachments) || 0) + " 个");
  if (summary) lines.push("> 摘要：" + feishuCollapseText(summary));
  return feishuTruncateBytes(lines.join("\n"), WECOM_MARKDOWN_MAX_BYTES);
}

async function sendWecomMarkdown(env, content) {
  const key = String((env && env.QY_WECHAT_API_KEY) || "").trim();
  if (!key) throw new Error("QY_WECHAT_API_KEY is not configured");
  const res = await fetch(WECOM_WEBHOOK_URL + "?key=" + encodeURIComponent(key), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ msgtype: "markdown", markdown: { content } }),
  });
  const sent = await res.json().catch(() => null);
  if (!res.ok || !sent || sent.errcode !== 0) {
    throw new Error("wecom error: " + ((sent && sent.errmsg) || res.status));
  }
}

async function processFeishuMailEvent(env, event, header) {
  const eventMailAddress = String(event.mail_address || "").trim();
  const messageId = String(event.message_id || "").trim();
  const dedupeId = messageId || String((header && header.event_id) || "").trim();
  if (!messageId) {
    workerLog("warn", "feishu_mail", { status: "missing_fields" });
    return;
  }
  if (await reserveFeishuMessage(dedupeId)) {
    workerLog("info", "feishu_mail", { status: "duplicate_skipped" });
    return;
  }

  const settings = await feishuLoadSettings(env);
  const stored = await feishuReadUserToken(env);
  const configuredMailAddress = String((env && env.FEISHU_MAIL_ADDRESS) || "").trim();
  const storedMailAddress = String((stored && stored.mailAddress) || "").trim();
  // User-identity mailbox events may omit mail_address. The Mail API officially
  // accepts "me" as user_mailbox_id, so use it rather than dropping the event.
  const mailboxId = eventMailAddress || configuredMailAddress || storedMailAddress || "me";
  workerLog("info", "feishu_mail", {
    status: "event_received",
    has_mail_address: !!eventMailAddress,
    using_me: mailboxId === "me",
    has_subscriber: Array.isArray(event.subscriber && event.subscriber.user_ids) ||
      Array.isArray(event.subscriber),
    mailbox_type: event.mailbox_type != null ? event.mailbox_type : null,
  });

  let message = null;
  let detailError = "";
  try {
    message = await feishuGetMessage(env, mailboxId, messageId);
  } catch (e) {
    detailError = String((e && e.message) || e);
    workerLog("warn", "feishu_mail", { status: "detail_error", message: detailError });
  }

  let content;
  if (message) {
    const from = message.head_from || message.from || {};
    const fromAddr = String(from.mail_address || "").trim();
    const fromName = String(from.name || "").trim();
    const firstTo = Array.isArray(message.to)
      ? message.to.find((item) => item && item.mail_address) : null;
    const displayMailAddress = eventMailAddress || configuredMailAddress || storedMailAddress ||
      String((firstTo && firstTo.mail_address) || "").trim() || "当前授权邮箱";
    const skipSelf = String((env && env.FEISHU_MAIL_SKIP_SELF) || "").trim() === "1";
    if (feishuIsIgnoredSender(fromAddr, displayMailAddress, settings.ignoreSenders, skipSelf)) {
      workerLog("info", "feishu_mail", { status: "ignored_sender" });
      return;
    }
    const plainText = feishuDecodeBody(message.body_plain_text);
    const htmlText = feishuStripHtml(feishuDecodeBody(message.body_html));
    const plain = plainText || htmlText || message.body_preview || "";
    content = buildFeishuMailSummary({
      mailAddress: displayMailAddress,
      subject: message.subject || "",
      fromName,
      fromAddr,
      dateMs: message.internal_date,
      attachments: Array.isArray(message.attachments) ? message.attachments.length : 0,
      summary: feishuCollapseText(plain).slice(0, FEISHU_SUMMARY_CHARS),
    });
  } else {
    // Detail lookup failed: still notify, without sender/subject.
    const hint = /no user token stored|refresh_token/i.test(detailError)
      ? "\n> 飞书用户授权缺失或已过期，请重新打开 /feishu/oauth/start 授权。"
      : "";
    content = feishuTruncateBytes(
      "**📧 新邮件**\n> 收件人：" +
      feishuCollapseText(eventMailAddress || configuredMailAddress || storedMailAddress || "当前授权邮箱") +
      "\n> 邮件详情获取失败，请到飞书邮箱查看。" + hint, WECOM_MARKDOWN_MAX_BYTES);
  }

  try {
    await sendWecomMarkdown(env, content);
  } catch (e) {
    workerLog("error", "feishu_mail", { status: "wecom_error", message: String((e && e.message) || e) });
    return;
  }
  workerLog("info", "feishu_mail", { status: "sent", detail: message ? "full" : "fallback" });
}

function jsonError(status, message, origin) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

function parseApplePodcastUrl(value) {
  let url;
  try { url = new URL(String(value || "")); } catch { return null; }
  if (url.protocol !== "https:") return null;
  if (url.hostname.toLowerCase() !== "podcasts.apple.com") return null;
  if (url.username || url.password) return null;
  const episodeId = String(url.searchParams.get("i") || "").trim();
  if (!/^\d{1,20}$/.test(episodeId)) return null;
  url.hash = "";
  return { episodeUrl: url.toString(), episodeId };
}

function normalizeCompletedAt(value) {
  if (!value) return new Date().toISOString();
  const parsed = new Date(String(value));
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

async function readPodcastBody(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > PODCAST_MAX_BODY_BYTES) {
    return { error: "请求体过大。", status: 413 };
  }
  let text;
  try { text = await request.text(); } catch { return { error: "无法读取请求体。", status: 400 }; }
  if (new TextEncoder().encode(text).length > PODCAST_MAX_BODY_BYTES) {
    return { error: "请求体过大。", status: 413 };
  }
  let body;
  try { body = JSON.parse(text); } catch { return { error: "请求体不是合法 JSON。", status: 400 }; }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "请求体必须是 JSON 对象。", status: 400 };
  }
  return { body };
}

async function readVideoTranscodeBody(request) {
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > VIDEO_TRANSCODE_MAX_BODY_BYTES) {
    return { error: "请求体过大。", status: 413 };
  }
  let text;
  try { text = await request.text(); } catch { return { error: "无法读取请求体。", status: 400 }; }
  if (new TextEncoder().encode(text).length > VIDEO_TRANSCODE_MAX_BODY_BYTES) {
    return { error: "请求体过大。", status: 413 };
  }
  let body;
  try { body = JSON.parse(text); } catch { return { error: "请求体不是合法 JSON。", status: 400 }; }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "请求体必须是 JSON 对象。", status: 400 };
  }
  const keys = Object.keys(body);
  if (keys.length !== 2 || !keys.includes("job_id") || !keys.includes("schema") ||
      body.schema !== 1) {
    return { error: "请求字段不合法。", status: 400 };
  }
  if (typeof body.job_id !== "string" || !UUID_RE.test(body.job_id)) {
    return { error: "job_id 必须是规范小写 UUID。", status: 400 };
  }
  return { jobId: body.job_id };
}

function videoTranscodeDedupeKey(jobId) {
  return new Request("https://video-transcode-dedupe.internal/" + jobId);
}

async function reserveVideoTranscodeJob(jobId) {
  if (typeof caches === "undefined" || !caches.default) return false;
  try {
    const key = videoTranscodeDedupeKey(jobId);
    if (await caches.default.match(key)) return true;
    await caches.default.put(key, new Response("1", {
      headers: { "Cache-Control": "max-age=" + VIDEO_TRANSCODE_DEDUPE_SECONDS },
    }));
  } catch {
    // Cache is only a best-effort abuse guard; dispatch remains available.
  }
  return false;
}

async function releaseVideoTranscodeJob(jobId) {
  if (typeof caches === "undefined" || !caches.default) return;
  try { await caches.default.delete(videoTranscodeDedupeKey(jobId)); } catch {}
}

async function authorizePodcast(request, env) {
  const ingestKey = request.headers.get("X-Podcast-Ingest-Key") || "";
  if (ingestKey) {
    if (!env.PODCAST_INGEST_SECRET) {
      return { ok: false, status: 500, message: "服务端未配置 PODCAST_INGEST_SECRET。" };
    }
    if (!safeEqual(ingestKey, env.PODCAST_INGEST_SECRET)) {
      return { ok: false, status: 403, message: "未授权：Podcast 记录密钥无效。" };
    }
    return { ok: true, via: "secret" };
  }
  const auth = request.headers.get("Authorization") || "";
  const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const email = await authorize(token, env);
  if (!email) {
    return { ok: false, status: 403, message: "未授权：此账号无权记录 Podcast。" };
  }
  return { ok: true, via: "graph", email };
}

// Validate the caller by using their token against Microsoft Graph.
// Returns the lower-cased email if allowed, otherwise null.
async function authorize(token, env) {
  if (!token) return null;
  const allowedEmails = csvList(env && env.ALLOWED_EMAILS).map((e) => e.toLowerCase());
  let res;
  try {
    res = await fetch(GRAPH_ME, { headers: { Authorization: "Bearer " + token } });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let me;
  try { me = await res.json(); } catch { return null; }
  const candidates = [];
  if (me.mail) candidates.push(me.mail);
  if (me.userPrincipalName) candidates.push(me.userPrincipalName);
  if (Array.isArray(me.otherMails)) candidates.push(...me.otherMails);
  const lc = candidates.map((e) => String(e).toLowerCase());
  return lc.find((e) => allowedEmails.includes(e)) || null;
}

// Resolve which upstream (URL + API key) to use and rewrite the request body
// for that provider. The browser sends `provider:"bailian"` for "Qwen-*" models.
//   - DeepSeek official: pass the body through unchanged (thinking:{type:...}).
//   - Bailian (DashScope OpenAI-compatible): the thinking switch is a top-level
//     boolean `enable_thinking`, NOT `thinking:{type:...}`. Translate it.
// Returns { url, key, body } or { error } when the provider key is missing.
function resolveUpstream(payload, env) {
  const provider = String(payload && payload.provider || "deepseek").toLowerCase();
  // Never forward our internal routing field to the upstream API.
  const body = { ...payload };
  delete body.provider;

  if (provider === "bailian") {
    if (!env.BAILIAN_API_KEY) {
      return { error: "服务端未配置 BAILIAN_API_KEY。" };
    }
    // Translate DeepSeek-style thinking control -> Bailian enable_thinking.
    const wantThink = body.thinking && body.thinking.type === "enabled";
    delete body.thinking;
    body.enable_thinking = !!wantThink;
    // reasoning_effort only makes sense when thinking is on.
    if (!wantThink) delete body.reasoning_effort;
    return { url: BAILIAN_URL, key: env.BAILIAN_API_KEY, body };
  }

  // Default: DeepSeek official, body unchanged.
  return { url: DEEPSEEK_URL, key: env.DEEPSEEK_API_KEY, body };
}

// Proxy the official Anthropic-compatible Messages stream. The browser sends
// its Graph token for authorization; DeepSeek receives only the Worker secret.
async function handleDeepSeekAnthropic(request, env, ctx, origin) {
  if (!env.DEEPSEEK_API_KEY) {
    return jsonError(500, "服务端未配置 DEEPSEEK_API_KEY。", origin);
  }
  let bodyText;
  try {
    bodyText = await request.text();
  } catch {
    return jsonError(400, "无法读取请求体。", origin);
  }
  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch {
    return jsonError(400, "请求体不是合法 JSON。", origin);
  }
  if (!payload || !Array.isArray(payload.messages)) {
    return jsonError(400, "缺少 messages。", origin);
  }

  const started = Date.now();
  const { readable, writable } = new TransformStream();
  const headers = new Headers(corsHeaders(origin));
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("Connection", "keep-alive");

  const pump = (async () => {
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    try {
      const upstream = await fetch(DEEPSEEK_ANTHROPIC_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.DEEPSEEK_API_KEY,
        },
        body: bodyText,
      });
      if (!upstream.ok || !upstream.body) {
        let detail = "";
        try { detail = await upstream.text(); } catch {}
        const message = "DeepSeek 返回错误 " + upstream.status +
          (detail ? "：" + detail.slice(0, 500) : "");
        workerLog("error", "ai_chat", {
          status: "upstream_error", provider: "deepseek-anthropic",
          upstream_status: upstream.status, duration_ms: Date.now() - started,
        });
        await writer.write(enc.encode(
          "data: " + JSON.stringify({ type: "error", error: { message } }) + "\n\n"));
        await writer.close();
        return;
      }
      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) await writer.write(value);
      }
      await writer.close();
      workerLog("info", "ai_chat", {
        status: "completed", provider: "deepseek-anthropic",
        upstream_status: upstream.status, duration_ms: Date.now() - started,
      });
    } catch (error) {
      const message = "代理流出错：" + ((error && error.message) || error);
      workerLog("error", "ai_chat", {
        status: "stream_error", provider: "deepseek-anthropic",
        duration_ms: Date.now() - started,
      });
      try {
        await writer.write(enc.encode(
          "data: " + JSON.stringify({ type: "error", error: { message } }) + "\n\n"));
      } catch {}
      try { await writer.close(); } catch {}
    }
  })();
  ctx.waitUntil(pump);

  return new Response(readable, { status: 200, headers });
}

export default {
  async scheduled(controller, env, ctx) {
    const hour = beijingHour(controller.scheduledTime);
    const beijing_date = beijingDate(controller.scheduledTime);
    if (hour === REMINDER_BEIJING_HOUR) {
      workerLog("info", "scheduled_reminder", { status: "started", beijing_date });
      // Keep Feishu's single-use refresh token rotating even during long
      // periods with no incoming mail. Keepalive failure must not block the
      // existing life-reminder dispatch.
      ctx.waitUntil(Promise.allSettled([
        dispatchGitHub(env, GH_REMINDER_DISPATCH_EVENT, {
          scheduled: true, beijing_date,
        }),
        feishuKeepaliveUserToken(env),
      ]));
      return;
    }
    if (hour === ANNUAL_BEIJING_HOUR) {
      const tasks = [dispatchGitHub(env, GH_VIDEO_CLEANUP_EVENT, {
        scheduled: true, beijing_date,
      })];
      workerLog("info", "scheduled_video_cleanup", { status: "started", beijing_date });
      if (beijing_date.slice(5) === "01-10") {
        const year = Number(beijing_date.slice(0, 4)) - 1;
        workerLog("info", "scheduled_annual", { status: "started", year, beijing_date });
        tasks.push(dispatchGitHub(env, GH_ANNUAL_DISPATCH_EVENT, {
          scheduled: true, year, beijing_date,
        }));
      } else {
        workerLog("info", "scheduled_annual", { status: "skipped_date", beijing_date });
      }
      ctx.waitUntil(Promise.all(tasks));
      return;
    }
    if (hour === BIWEEKLY_SUMMARY_BEIJING_HOUR) {
      const iso_week = beijingIsoWeek(controller.scheduledTime);
      if (beijingWeekday(controller.scheduledTime) !== 6) {
        workerLog("info", "scheduled_biweekly_summary", {
          status: "skipped_weekday", beijing_date, iso_week,
        });
        return;
      }
      if (iso_week % 2 !== 0) {
        workerLog("info", "scheduled_biweekly_summary", {
          status: "skipped_week", beijing_date, iso_week,
        });
        return;
      }
      const payload = {
        scheduled: true,
        beijing_date,
        summary_end_beijing: beijing_date + " 06:00",
        run_key: "biweekly-summary:" + beijing_date + "T06:00+08:00",
      };
      workerLog("info", "scheduled_biweekly_summary", {
        status: "started", beijing_date, iso_week, run_key: payload.run_key,
      });
      ctx.waitUntil(dispatchGitHub(env, GH_BIWEEKLY_SUMMARY_EVENT, payload));
      return;
    }
    if (hour !== FINANCE_BEIJING_HOUR) {
      workerLog("info", "scheduled", { status: "skipped_hour", beijing_date, hour });
      return;
    }
    const payload = beijingSchedule(controller.scheduledTime);
    if (!payload) {
      workerLog("info", "scheduled_finance", { status: "skipped_weekend" });
      return;
    }
    workerLog("info", "scheduled_finance", {
      status: "started", beijing_date: payload.beijing_date,
      mode: payload.light_mode ? "light" : "full",
    });
    ctx.waitUntil(dispatchGitHub(env, GH_SCHEDULE_DISPATCH_EVENT, payload));
  },

  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || ALLOWED_ORIGINS[0];
    const pathname = new URL(request.url).pathname;

    // Enterprise WeChat intelligent-bot callback: authenticated by WeCom's
    // encrypted signature, not by the Microsoft Graph bearer token below.
    if (pathname === WECOM_BOT_PATH) {
      return handleWeComBot(request, env, ctx);
    }

    // Feishu mailbox event callback: authenticated by Feishu's signature.
    if (pathname === FEISHU_MAIL_PATH) {
      return handleFeishuMail(request, env, ctx);
    }

    // Feishu user-identity OAuth setup (one-time browser flow).
    if (pathname === FEISHU_OAUTH_START_PATH) {
      if (request.method !== "GET") return feishuJsonResponse({ error: "Method not allowed" }, 405);
      return handleFeishuOAuthStart(request, env);
    }
    if (pathname === FEISHU_OAUTH_CALLBACK_PATH) {
      if (request.method !== "GET") return feishuJsonResponse({ error: "Method not allowed" }, 405);
      return handleFeishuOAuthCallback(request, env);
    }
    if (pathname === FEISHU_SUBSCRIBE_PATH) {
      if (request.method !== "POST") return feishuJsonResponse({ error: "Method not allowed" }, 405);
      return handleFeishuSubscribe(request, env);
    }
    if (pathname === FEISHU_SUBSCRIPTION_STATUS_PATH) {
      if (request.method !== "GET") return feishuJsonResponse({ error: "Method not allowed" }, 405);
      return handleFeishuSubscriptionStatus(request, env);
    }

    // CORS preflight.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    const allowReadOnlySettingsGet =
      pathname === FEISHU_SETTINGS_PATH && request.method === "GET";
    if (request.method !== "POST" && !allowReadOnlySettingsGet) {
      return jsonError(405, "Method not allowed", origin);
    }

    if (pathname === PODCAST_PATH) {
      const caller = await authorizePodcast(request, env);
      if (!caller.ok) {
        workerLog("warn", "authorization", { status: "denied", route: PODCAST_PATH });
        return jsonError(caller.status || 403, caller.message || "未授权。", origin);
      }
      const parsedBody = await readPodcastBody(request);
      if (parsedBody.error) {
        return jsonError(parsedBody.status || 400, parsedBody.error, origin);
      }
      const body = parsedBody.body;
      const episode = parseApplePodcastUrl(body.episode_url);
      if (!episode) {
        return jsonError(400, "请提供包含数字 i 单集编号的 https://podcasts.apple.com 链接。", origin);
      }
      if (body.episode_id != null && String(body.episode_id).trim() !== episode.episodeId) {
        return jsonError(400, "episode_id 与链接中的 i 参数不一致。", origin);
      }
      const completedAt = normalizeCompletedAt(body.completed_at);
      if (!completedAt) {
        return jsonError(400, "completed_at 不是合法时间。", origin);
      }
      const source = String(body.source || "ios-shortcut").trim().toLowerCase();
      if (!/^[a-z0-9-]{1,32}$/.test(source)) {
        return jsonError(400, "source 格式不合法。", origin);
      }
      try {
        await dispatchGitHub(env, GH_PODCAST_EVENT, {
          episode_url: episode.episodeUrl,
          episode_id: episode.episodeId,
          completed_at: completedAt,
          source,
        });
      } catch (e) {
        return jsonError(502, "GitHub 触发失败：" + ((e && e.message) || e), origin);
      }
      return new Response(JSON.stringify({
        ok: true, episode_id: episode.episodeId, dispatched: true,
      }), {
        status: 202,
        headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
      });
    }

    // Extract the bearer token and authorize the caller.
    const auth = request.headers.get("Authorization") || "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    const email = await authorize(token, env);
    if (!email) {
      workerLog("warn", "authorization", { status: "denied", route: new URL(request.url).pathname });
      return jsonError(403, "未授权：此账号无权使用 AI 对话。", origin);
    }

    if (pathname === DEEPSEEK_ANTHROPIC_PATH) {
      return handleDeepSeekAnthropic(request, env, ctx, origin);
    }

    if (pathname === FEISHU_SETTINGS_PATH) {
      return handleFeishuSettings(request, env, origin);
    }

    if (pathname !== DEEPSEEK_CHAT_PATH && pathname !== "/" &&
        pathname !== "/trigger-stock" && pathname !== "/send-stock-detail-email" &&
        pathname !== "/notify-stock-trade" && pathname !== VIDEO_TRANSCODE_PATH &&
        pathname !== BLOG_PUBLISH_PATH) {
      return jsonError(404, "Not found", origin);
    }

    if (pathname === BLOG_PUBLISH_PATH) {
      return handleBlogPublish(request, env, email, origin);
    }

    if (pathname === VIDEO_TRANSCODE_PATH) {
      const parsedBody = await readVideoTranscodeBody(request);
      if (parsedBody.error) {
        return jsonError(parsedBody.status, parsedBody.error, origin);
      }
      if (await reserveVideoTranscodeJob(parsedBody.jobId)) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 202,
          headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
        });
      }
      try {
        await dispatchGitHub(env, GH_VIDEO_TRANSCODE_EVENT, {
          schema: 1,
          job_id: parsedBody.jobId,
        });
      } catch {
        await releaseVideoTranscodeJob(parsedBody.jobId);
        return jsonError(502, "GitHub 触发失败。", origin);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 202,
        headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
      });
    }

    // -------- Single-stock finance-batch trigger (GitHub repository_dispatch) --------
    if (new URL(request.url).pathname === "/trigger-stock") {
      let body;
      try { body = await request.json(); } catch { body = null; }
      let stock = body ? String(body.stock || "").trim() : "";
      const forceReports = !!(body && body.force_reports === true);
      const forceDividends = !!(body && body.force_dividends === true);
      // HK codes look like H02018 (or 02018.HK); A-shares are 6 digits.
      if (/^[Hh]\d+$/.test(stock)) {
        stock = "H" + stock.slice(1).padStart(5, "0");
      } else if (/\.HK$/i.test(stock)) {
        stock = "H" + stock.replace(/\D/g, "").padStart(5, "0");
      } else {
        stock = stock.replace(/\D/g, "");
        if (stock.length !== 6) {
          return jsonError(400, "缺少合法的股票代码（A股6位数字或 H+港股代码）。", origin);
        }
      }
      try {
        await dispatchGitHub(env, GH_STOCK_DISPATCH_EVENT, {
          stock,
          force_reports: forceReports,
          force_dividends: forceDividends,
        });
      } catch (e) {
        return jsonError(502, "GitHub 触发失败：" + ((e && e.message) || e), origin);
      }
      return new Response(JSON.stringify({ ok: true, stock }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
      });
    }

    if (pathname === "/notify-stock-trade") {
      let body;
      try { body = await request.json(); } catch { body = null; }
      if (!body || typeof body !== "object") {
        return jsonError(400, "无效的请求内容。", origin);
      }
      const key = String(env.QY_WECHAT_API_KEY || "").trim();
      if (!key) {
        workerLog("error", "stock_notify", { status: "configuration_error" });
        return jsonError(500, "未配置企业微信 Webhook（QY_WECHAT_API_KEY）。", origin);
      }
      const content = buildStockTradeMessage(body);
      let sent = null;
      try {
        const res = await fetch(WECOM_WEBHOOK_URL + "?key=" + encodeURIComponent(key), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ msgtype: "markdown", markdown: { content } }),
        });
        sent = await res.json().catch(() => null);
        if (!res.ok || !sent || sent.errcode !== 0) {
          workerLog("error", "stock_notify", {
            status: "wecom_error",
            code: sent && sent.errcode,
          });
          return jsonError(502, "企业微信发送失败：" +
            ((sent && sent.errmsg) || res.status), origin);
        }
      } catch (e) {
        workerLog("error", "stock_notify", {
          status: "network_error", message: String((e && e.message) || e),
        });
        return jsonError(502, "企业微信发送失败：" + ((e && e.message) || e), origin);
      }
      workerLog("info", "stock_notify", {
        status: "sent", action: notifyText(body.action, 16),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
      });
    }

    if (new URL(request.url).pathname === "/send-stock-detail-email") {
      const stockAdminEmail = String(env.STOCK_ADMIN_EMAIL || "").trim().toLowerCase();
      if (!stockAdminEmail || email !== stockAdminEmail) {
        workerLog("warn", "authorization", { status: "denied", route: "/send-stock-detail-email" });
        return jsonError(403, "仅管理员可发送股票详情邮件。", origin);
      }
      let body;
      try { body = await request.json(); } catch { body = null; }
      let stock = body ? String(body.stock || "").trim().toUpperCase() : "";
      if (/^H\d{1,5}$/.test(stock)) stock = stock.slice(1).padStart(5, "0") + ".HK";
      else if (/^\d{5}\.HK$/.test(stock)) stock = stock;
      else if (/^\d{6}\.(SH|SZ)$/.test(stock)) stock = stock;
      else return jsonError(400, "缺少合法的股票代码。", origin);
      try {
        await dispatchGitHub(env, GH_DETAIL_MAIL_EVENT, { stock });
      } catch (error) {
        return jsonError(502, "GitHub 邮件任务触发失败：" + ((error && error.message) || error), origin);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
      });
    }

    // Read the chat request body from the browser.
    let payload;
    try {
      payload = await request.json();
    } catch {
      return jsonError(400, "请求体不是合法 JSON。", origin);
    }
    if (!payload || !Array.isArray(payload.messages)) {
      return jsonError(400, "缺少 messages。", origin);
    }
    const aiStarted = Date.now();
    const aiProvider = String(payload.provider || "deepseek").toLowerCase() === "bailian"
      ? "bailian" : "deepseek";
    workerLog("info", "ai_chat", {
      status: "started", provider: aiProvider,
    });

    // IMPORTANT (thinking-mode fix):
    //   When thinking is enabled, DeepSeek can take many seconds to send its
    //   first byte/response headers while it "reasons". If we `await fetch()`
    //   and only then return, Cloudflare sees the Worker produce nothing for a
    //   while and terminates the connection -> the browser gets
    //   ERR_CONNECTION_CLOSED. To avoid that we return a streaming Response
    //   *immediately* (headers go out right away), then fetch DeepSeek in the
    //   background and pump its bytes into the stream as they arrive.
    const { readable, writable } = new TransformStream();

    const headers = new Headers(corsHeaders(origin));
    headers.set("Content-Type", "text/event-stream; charset=utf-8");
    headers.set("Cache-Control", "no-store");
    headers.set("Connection", "keep-alive");

    // Return the stream immediately, but keep the pump alive for logging and cleanup.
    const pump = (async () => {
      const writer = writable.getWriter();
      const enc = new TextEncoder();
      let terminalLogged = false;
      const logTerminal = (level, status, fields) => {
        if (terminalLogged) return;
        terminalLogged = true;
        workerLog(level, "ai_chat", {
          status, provider: aiProvider, duration_ms: Date.now() - aiStarted,
          ...(fields || {}),
        });
      };
      try {
        // Pick upstream (DeepSeek official or Bailian) and rewrite the body.
        const up = resolveUpstream(payload, env);
        if (up.error) {
          logTerminal("error", "configuration_error");
          await writer.write(enc.encode("data: " + JSON.stringify({ error: up.error }) + "\n\n"));
          await writer.write(enc.encode("data: [DONE]\n\n"));
          await writer.close();
          return;
        }
        const providerName = String(payload.provider || "deepseek").toLowerCase() === "bailian" ? "百炼" : "DeepSeek";

        let dsRes;
        try {
          dsRes = await fetch(up.url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Authorization": "Bearer " + up.key,
            },
            body: JSON.stringify(up.body),
          });
        } catch (e) {
          logTerminal("error", "network_error");
          const msg = "无法连接 " + providerName + "：" + ((e && e.message) || e);
          await writer.write(enc.encode("data: " + JSON.stringify({ error: msg }) + "\n\n"));
          await writer.write(enc.encode("data: [DONE]\n\n"));
          await writer.close();
          return;
        }

        if (!dsRes.ok || !dsRes.body) {
          let detail = "";
          try { detail = await dsRes.text(); } catch {}
          const msg = providerName + " 返回错误 " + dsRes.status + (detail ? "：" + detail.slice(0, 500) : "");
          logTerminal("error", "upstream_error", { upstream_status: dsRes.status });
          await writer.write(enc.encode("data: " + JSON.stringify({ error: msg }) + "\n\n"));
          await writer.write(enc.encode("data: [DONE]\n\n"));
          await writer.close();
          return;
        }

        // Passthrough: copy the upstream SSE bytes straight to the browser.
        const reader = dsRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) await writer.write(value);
        }
        await writer.close();
        logTerminal("info", "completed", { upstream_status: dsRes.status });
      } catch (e) {
        logTerminal("error", "stream_error");
        try {
          const msg = "代理流出错：" + ((e && e.message) || e);
          await writer.write(enc.encode("data: " + JSON.stringify({ error: msg }) + "\n\n"));
          await writer.write(enc.encode("data: [DONE]\n\n"));
        } catch {}
        try { await writer.close(); } catch {}
      }
    })();
    ctx.waitUntil(pump);

    return new Response(readable, { status: 200, headers });
  },
};
