const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "deepseek-worker.js"), "utf8")
  .replace("export default {", "globalThis.worker = {");
const requests = [];
let graphEmail = "owner@example.com";
const context = {
  console: { log() {}, warn() {}, error() {} },
  crypto: crypto.webcrypto,
  atob,
  btoa,
  Date,
  JSON,
  Response,
  Request,
  TransformStream,
  Headers,
  TextEncoder,
  TextDecoder,
  URL,
  setTimeout,
  caches: { default: { async match() { return undefined; }, async put() {}, async delete() {} } },
  fetch: async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: graphEmail }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  },
};
vm.createContext(context);
vm.runInContext(SOURCE, context);

function env(overrides) {
  return {
    GH_BLOG_TOKEN: "blog-token",
    ALLOWED_EMAILS: "owner@example.com,family@example.com",
    BLOG_OWNER_EMAIL: "owner@example.com",
    ...(overrides || {}),
  };
}

async function post(body, options) {
  requests.length = 0;
  const opts = options || {};
  return context.worker.fetch(new Request("https://api.cnmas.top/blog-publish", {
    method: "POST",
    headers: {
      Origin: "https://a.cnmas.top",
      Authorization: "Bearer graph-token",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  }), env(opts.env), { waitUntil() {} });
}

(async () => {
  graphEmail = "owner@example.com";
  const ok = await post({ id: "2025-01-20-01", publish: true });
  assert.equal(ok.status, 202);
  assert.equal(requests.length, 2);
  assert.ok(String(requests[0].url).includes("graph.microsoft.com"));
  const dispatch = requests[1];
  assert.ok(String(dispatch.url).includes("api.github.com/repos/zhuzxmas/blog_source_code/dispatches"));
  assert.equal(dispatch.options.headers.Authorization, "Bearer blog-token");
  const payload = JSON.parse(dispatch.options.body);
  assert.equal(payload.event_type, "blog-publish-event");
  assert.equal(payload.client_payload.id, "2025-01-20-01");
  assert.equal(payload.client_payload.publish, true);

  const unpublish = await post({ id: "2025-01-20-01", publish: false });
  assert.equal(unpublish.status, 202);

  graphEmail = "family@example.com";
  const denied = await post({ id: "2025-01-20-01", publish: true });
  assert.equal(denied.status, 403);
  assert.equal(requests.length, 1);

  const deniedRefresh = await post({ id: "2025-01-20-01", publish: true, refresh: true });
  assert.equal(deniedRefresh.status, 403);

  const badId = await post({ id: "../../x", publish: true });
  assert.equal(badId.status, 400);

  const missingOwner = await post({ id: "2025-01-20-01", publish: true },
    { env: { BLOG_OWNER_EMAIL: "" } });
  assert.equal(missingOwner.status, 403);

  // Owner falls back to the existing STOCK_ADMIN_EMAIL secret.
  graphEmail = "owner@example.com";
  const fallbackOwner = await post({ id: "2025-01-20-01", publish: true },
    { env: { BLOG_OWNER_EMAIL: "", STOCK_ADMIN_EMAIL: "owner@example.com" } });
  assert.equal(fallbackOwner.status, 202);

  // BLOG_DEPLOY_TOKEN works as the dispatch token when GH_BLOG_TOKEN is absent.
  const deployToken = await post({ id: "2025-01-20-01", publish: false },
    { env: { GH_BLOG_TOKEN: "", BLOG_DEPLOY_TOKEN: "deploy-token" } });
  assert.equal(deployToken.status, 202);
  assert.equal(requests[1].options.headers.Authorization, "Bearer deploy-token");

  console.log("worker blog publish tests passed");
})();
