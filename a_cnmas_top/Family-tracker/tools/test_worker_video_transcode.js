const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const GRAPH_TOKEN = "graph-secret-token";
const GITHUB_TOKEN = "github-secret-token";
const JOB_ID = "550e8400-e29b-41d4-a716-446655440000";
const RETRY_JOB_ID = "550e8400-e29b-41d4-a716-446655440001";
const SOURCE = fs.readFileSync(path.join(__dirname, "deepseek-worker.js"), "utf8")
  .replace("export default {", "globalThis.worker = {");
const requests = [];
const logs = [];
const cacheEntries = new Map();
const context = {
  console: {
    log(value) { logs.push({ level: "info", value }); },
    warn(value) { logs.push({ level: "warn", value }); },
    error(value) { logs.push({ level: "error", value }); },
  },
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
  caches: {
    default: {
      async match(key) { return cacheEntries.get(key.url); },
      async put(key, value) { cacheEntries.set(key.url, value); },
      async delete(key) { return cacheEntries.delete(key.url); },
    },
  },
  fetch: async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "owner@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  },
};
vm.createContext(context);
vm.runInContext(SOURCE, context);

function reset() {
  requests.length = 0;
  logs.length = 0;
}

async function request(body, options) {
  reset();
  const opts = options || {};
  const method = opts.method || "POST";
  const headers = { Origin: opts.origin || "https://a.cnmas.top" };
  if (opts.auth !== false) headers.Authorization = "Bearer " + GRAPH_TOKEN;
  if (opts.contentType !== false) headers["Content-Type"] = "application/json";
  if (opts.contentLength) headers["Content-Length"] = String(opts.contentLength);
  const requestBody = body === undefined ? undefined
    : (typeof body === "string" ? body : JSON.stringify(body));
  return context.worker.fetch(new Request("https://api.cnmas.top/video-transcode", {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : requestBody,
  }), {
    GH_DISPATCH_TOKEN: GITHUB_TOKEN,
    ALLOWED_EMAILS: "owner@example.com",
    ...(opts.env || {}),
  }, { waitUntil() {} });
}

(async () => {
  const success = await request({ schema: 1, job_id: JOB_ID });
  assert.equal(success.status, 202);
  assert.equal(success.headers.get("Access-Control-Allow-Origin"), "https://a.cnmas.top");
  assert.deepEqual(await success.json(), { ok: true });
  assert.equal(requests.length, 2);
  assert.ok(String(requests[0].url).includes("graph.microsoft.com"));
  const dispatch = requests[1];
  assert.ok(String(dispatch.url).includes("api.github.com/repos/zhuzxmas/Learning/dispatches"));
  assert.equal(dispatch.options.headers.Authorization, "Bearer " + GITHUB_TOKEN);
  assert.deepEqual(JSON.parse(dispatch.options.body), {
    event_type: "video-transcode-event",
    client_payload: { schema: 1, job_id: JOB_ID },
  });
  const dispatchLog = logs.find((entry) => entry.value.event === "github_dispatch").value;
  assert.equal(dispatchLog.dispatch_type, "video_transcode");
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes(GRAPH_TOKEN), false);
  assert.equal(serializedLogs.includes(GITHUB_TOKEN), false);
  assert.equal(serializedLogs.includes(JOB_ID), false);

  const duplicate = await request({ schema: 1, job_id: JOB_ID });
  assert.equal(duplicate.status, 202);
  assert.deepEqual(await duplicate.json(), { ok: true });
  assert.equal(requests.length, 1);
  assert.equal(requests.some((entry) => String(entry.url).includes("api.github.com")), false);

  const withoutSchema = await request({ job_id: RETRY_JOB_ID });
  assert.equal(withoutSchema.status, 400);
  assert.equal(requests.some((entry) => String(entry.url).includes("api.github.com")), false);

  context.fetch = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({ mail: "intruder@example.com" }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  };
  const denied = await request({ schema: 1, job_id: JOB_ID });
  assert.equal(denied.status, 403);
  assert.equal(requests.length, 1);

  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "owner@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  };
  for (const body of [
    {},
    { schema: 1, job_id: "../etc/passwd" },
    { schema: 1, job_id: JOB_ID.toUpperCase() },
    { schema: 1, job_id: "550e8400-e29b-41d4-a716-44665544000" },
    { schema: 1, job_id: "550e8400-e29b-01d4-a716-446655440000" },
    { schema: 1, job_id: "550e8400-e29b-61d4-a716-446655440000" },
    { schema: 1, job_id: "550e8400-e29b-41d4-7716-446655440000" },
    { schema: 1, job_id: "550e8400-e29b-41d4-c716-446655440000" },
    { job_id: JOB_ID, schema: 2 },
    { job_id: JOB_ID, filename: "secret.mp4" },
    [JOB_ID],
    null,
  ]) {
    const invalid = await request(body);
    assert.equal(invalid.status, 400, JSON.stringify(body));
    assert.equal(requests.some((entry) => String(entry.url).includes("api.github.com")), false);
  }

  for (const jobId of [
    "550e8400-e29b-11d4-8716-446655440010",
    "550e8400-e29b-21d4-9716-446655440011",
    "550e8400-e29b-31d4-a716-446655440012",
    "550e8400-e29b-41d4-b716-446655440013",
    "550e8400-e29b-51d4-8716-446655440014",
  ]) {
    const valid = await request({ schema: 1, job_id: jobId });
    assert.equal(valid.status, 202, jobId);
    assert.equal(requests.length, 2);
  }

  const oversized = await request(JSON.stringify({ job_id: JOB_ID, padding: "界".repeat(3000) }));
  assert.equal(oversized.status, 413);
  assert.equal(requests.some((entry) => String(entry.url).includes("api.github.com")), false);

  const declaredOversized = await request({ job_id: JOB_ID }, { contentLength: 8193 });
  assert.equal(declaredOversized.status, 413);

  const method = await request(undefined, { method: "GET" });
  assert.equal(method.status, 405);
  assert.equal(requests.length, 0);

  const preflight = await request(undefined, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "https://a.cnmas.top");
  assert.match(preflight.headers.get("Access-Control-Allow-Methods"), /POST/);
  assert.equal(requests.length, 0);

  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "owner@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("rejected secret URL https://example.invalid/private/file.mp4", { status: 403 });
  };
  const githubFailure = await request({ schema: 1, job_id: RETRY_JOB_ID });
  assert.equal(githubFailure.status, 502);
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(logs).includes("example.invalid"), false);
  assert.equal(JSON.stringify(logs).includes("file.mp4"), false);
  assert.equal(JSON.stringify(logs).includes(GITHUB_TOKEN), false);

  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "owner@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  };
  const retryAfterFailure = await request({ schema: 1, job_id: RETRY_JOB_ID });
  assert.equal(retryAfterFailure.status, 202);
  assert.equal(requests.length, 2);

  console.log("worker video transcode tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
