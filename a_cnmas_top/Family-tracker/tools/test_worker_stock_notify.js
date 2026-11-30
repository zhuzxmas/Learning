const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const nodeCrypto = require("node:crypto");

const source = fs.readFileSync(path.join(__dirname, "deepseek-worker.js"), "utf8")
  .replace("export default {", "globalThis.worker = {");

const requests = [];
const logs = [];
const context = {
  console: {
    log(value) { logs.push({ level: "info", value }); },
    warn(value) { logs.push({ level: "warn", value }); },
    error(value) { logs.push({ level: "error", value }); },
  },
  crypto: nodeCrypto.webcrypto,
  atob, btoa, TextEncoder, TextDecoder, Date, JSON,
  Response, Request, TransformStream, Headers, URL, setTimeout,
  fetch: async (url, options = {}) => {
    const href = String(url);
    requests.push({ url: href, options });
    if (href.includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "zhuzx2006@outlook.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    if (href.includes("qyapi.weixin.qq.com")) {
      return new Response(JSON.stringify({ errcode: 0, errmsg: "ok" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  },
};
vm.createContext(context);
vm.runInContext(source, context);

function env(extra = {}) {
  return Object.assign({ QY_WECHAT_API_KEY: "test-key" }, extra);
}

function post(payload, token = "test-token") {
  return new Request("https://api.cnmas.top/notify-stock-trade", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Origin": "https://a.cnmas.top",
      "Authorization": "Bearer " + token,
    },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

(async () => {
  const payload = {
    action: "add",
    trade: {
      code: "600132重庆啤酒", account: "15--7583教", date: "2026-11-30",
      shares: -100, price: 10, amount: -1000, commission: -5,
      stampTax: 0, transferFee: -0.01, total: -1005.01,
    },
    income: { generatedCount: 2, unmappedCycles: 0, unmatchedDividends: 1 },
    operator: "Nathan",
  };
  const ok = await context.worker.fetch(post(payload), env(), { waitUntil() {} });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });

  const hook = requests.find((r) => r.url.includes("qyapi.weixin.qq.com"));
  assert.ok(hook, "webhook called");
  assert.match(hook.url, /[?&]key=test-key/);
  const body = JSON.parse(hook.options.body);
  assert.equal(body.msgtype, "markdown");
  assert.match(body.markdown.content, /股票交易提醒/);
  assert.match(body.markdown.content, /新增交易（买入）/);
  assert.match(body.markdown.content, /600132重庆啤酒/);
  assert.match(body.markdown.content, /收入同步：生成 2 条/);
  assert.match(body.markdown.content, /操作人：Nathan/);

  requests.length = 0;
  const noKey = await context.worker.fetch(post(payload), env({ QY_WECHAT_API_KEY: "" }), { waitUntil() {} });
  assert.equal(noKey.status, 500);
  assert.equal(requests.filter((r) => r.url.includes("qyapi.weixin.qq.com")).length, 0);

  const bad = await context.worker.fetch(post("not-json"), env(), { waitUntil() {} });
  assert.equal(bad.status, 400);

  console.log("worker stock notify tests passed");
})().catch((error) => {
  console.error(JSON.stringify(logs, null, 2));
  console.error(error);
  process.exitCode = 1;
});
