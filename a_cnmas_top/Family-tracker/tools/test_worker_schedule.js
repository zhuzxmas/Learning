const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "deepseek-worker.js"), "utf8")
  .replace("export default {", "globalThis.worker = {");
const requests = [];
const logs = [];
const plain = (value) => JSON.parse(JSON.stringify(value));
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
  fetch: async (url, options) => {
    requests.push({ url, options });
    return new Response(null, { status: 204 });
  },
};
vm.createContext(context);
vm.runInContext(source, context);

async function run(isoTime) {
  requests.length = 0;
  logs.length = 0;
  let promise;
  context.worker.scheduled(
    { scheduledTime: Date.parse(isoTime), cron: "0 8,12,20,22 * * *" },
    { GH_DISPATCH_TOKEN: "test-token" },
    { waitUntil(value) { promise = value; } },
  );
  await promise;
  assert.equal(requests.length, 1);
  return { body: JSON.parse(requests[0].options.body), logs: logs.slice() };
}

async function runWeekend(isoTime) {
  requests.length = 0;
  let called = false;
  context.worker.scheduled(
    { scheduledTime: Date.parse(isoTime), cron: "0 8,12,20,22 * * *" },
    { GH_DISPATCH_TOKEN: "test-token" },
    { waitUntil() { called = true; } },
  );
  assert.equal(called, false);
  assert.equal(requests.length, 0);
}

async function runReminder(isoTime) {
  requests.length = 0;
  logs.length = 0;
  let promise;
  // All scheduled jobs share one Cron Trigger (`0 8,12,20,22 * * *`), so every
  // invocations report the same `cron` value; routing is by scheduled time.
  context.worker.scheduled(
    { scheduledTime: Date.parse(isoTime), cron: "0 8,12,20,22 * * *" },
    { GH_DISPATCH_TOKEN: "test-token" },
    { waitUntil(value) { promise = value; } },
  );
  await promise;
  assert.equal(requests.length, 1);
  return { body: JSON.parse(requests[0].options.body), logs: logs.slice() };
}

async function runAtBeijing20(isoTime) {
  requests.length = 0;
  logs.length = 0;
  let promise;
  context.worker.scheduled(
    { scheduledTime: Date.parse(isoTime), cron: "0 8,12,20,22 * * *" },
    { GH_DISPATCH_TOKEN: "test-token" },
    { waitUntil(value) { promise = value; } },
  );
  await promise;
  return {
    bodies: requests.map((request) => JSON.parse(request.options.body)),
    logs: logs.slice(),
  };
}

async function runBiweekly(isoTime) {
  requests.length = 0;
  logs.length = 0;
  let promise;
  context.worker.scheduled(
    { scheduledTime: Date.parse(isoTime), cron: "0 8,12,20,22 * * *" },
    { GH_DISPATCH_TOKEN: "test-token" },
    { waitUntil(value) { promise = value; } },
  );
  await promise;
  assert.equal(requests.length, 1);
  return { body: JSON.parse(requests[0].options.body), logs: logs.slice() };
}

function runBiweeklyNoop(isoTime, expectedStatus) {
  requests.length = 0;
  logs.length = 0;
  let called = false;
  context.worker.scheduled(
    { scheduledTime: Date.parse(isoTime), cron: "0 8,12,20,22 * * *" },
    { GH_DISPATCH_TOKEN: "test-token" },
    { waitUntil() { called = true; } },
  );
  assert.equal(called, false);
  assert.equal(requests.length, 0);
  assert.equal(logs[0].value.event, "scheduled_biweekly_summary");
  assert.equal(logs[0].value.status, expectedStatus);
}

(async () => {
  const monday = await run("2026-09-07T08:00:00Z");
  assert.equal(monday.body.event_type, "finance-batch-scheduled-event");
  assert.deepEqual(monday.body.client_payload, {
    beijing_date: "2026-09-07", light_mode: false, scheduled: true,
  });
  assert.deepEqual(plain(monday.logs[0].value),
    { event: "scheduled_finance", status: "started", beijing_date: "2026-09-07", mode: "full" });
  assert.deepEqual(Object.assign({}, plain(monday.logs[1].value), { duration_ms: 0 }),
    { event: "github_dispatch", dispatch_type: "scheduled", beijing_date: "2026-09-07",
      mode: "full", status: "accepted", github_status: 204, attempts: 1, duration_ms: 0 });
  assert.ok(monday.logs[1].value.duration_ms >= 0);
  assert.equal(JSON.stringify(monday.logs).includes("test-token"), false);

  const tuesday = await run("2026-09-08T08:00:00Z");
  assert.deepEqual(tuesday.body.client_payload, {
    beijing_date: "2026-09-08", light_mode: true, scheduled: true,
  });
  for (const day of ["09", "10", "11"]) {
    assert.equal((await run(`2026-09-${day}T08:00:00Z`)).body.client_payload.light_mode, true);
  }
  await runWeekend("2026-09-12T08:00:00Z");
  await runWeekend("2026-09-13T08:00:00Z");

  // Reminder cron fires every day (including weekends) as a repository_dispatch.
  const reminder = await runReminder("2026-12-03T20:00:00Z");
  assert.equal(reminder.body.event_type, "reminder-daily");
  assert.deepEqual(reminder.body.client_payload,
    { scheduled: true, beijing_date: "2026-12-04" });
  const reminderWeekend = await runReminder("2026-12-05T20:00:00Z");
  assert.equal(reminderWeekend.body.event_type, "reminder-daily");
  assert.deepEqual(reminderWeekend.body.client_payload,
    { scheduled: true, beijing_date: "2026-12-06" });

  // UTC noon is Beijing 20:00. Cleanup runs daily; annual also runs on January 10.
  const normalCleanup = await runAtBeijing20("2027-01-09T12:00:00Z");
  assert.equal(normalCleanup.bodies.length, 1);
  assert.equal(normalCleanup.bodies[0].event_type, "video-cleanup-event");
  assert.deepEqual(normalCleanup.bodies[0].client_payload,
    { scheduled: true, beijing_date: "2027-01-09" });
  assert.deepEqual(plain(normalCleanup.logs[0].value),
    { event: "scheduled_video_cleanup", status: "started", beijing_date: "2027-01-09" });
  assert.deepEqual(plain(normalCleanup.logs[1].value),
    { event: "scheduled_annual", status: "skipped_date", beijing_date: "2027-01-09" });
  assert.equal(normalCleanup.logs[2].value.dispatch_type, "video_cleanup");

  const annual = await runAtBeijing20("2027-01-10T12:00:00Z");
  assert.equal(annual.bodies.length, 2);
  const cleanupBody = annual.bodies.find((body) => body.event_type === "video-cleanup-event");
  const annualBody = annual.bodies.find((body) => body.event_type === "annual-summary-event");
  assert.deepEqual(cleanupBody.client_payload,
    { scheduled: true, beijing_date: "2027-01-10" });
  assert.deepEqual(annualBody.client_payload,
    { scheduled: true, year: 2026, beijing_date: "2027-01-10" });
  assert.deepEqual(plain(annual.logs[1].value),
    { event: "scheduled_annual", status: "started", year: 2026, beijing_date: "2027-01-10" });
  assert.ok(annual.logs.some((entry) => entry.value.dispatch_type === "annual"));
  assert.ok(annual.logs.some((entry) => entry.value.dispatch_type === "video_cleanup"));

  // UTC Friday 22:00 is Beijing Saturday 06:00. Even ISO weeks dispatch.
  const biweekly = await runBiweekly("2026-12-11T22:00:00Z");
  assert.equal(biweekly.body.event_type, "biweekly-summary-event");
  assert.deepEqual(biweekly.body.client_payload, {
    scheduled: true,
    beijing_date: "2026-12-12",
    summary_end_beijing: "2026-12-12 06:00",
    run_key: "biweekly-summary:2026-12-12T06:00+08:00",
  });
  assert.equal(biweekly.logs[0].value.iso_week, 50);
  assert.equal(biweekly.logs[1].value.dispatch_type, "biweekly_summary");
  runBiweeklyNoop("2026-12-18T22:00:00Z", "skipped_week");
  runBiweeklyNoop("2026-12-10T22:00:00Z", "skipped_weekday");

  requests.length = 0;
  logs.length = 0;
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "owner@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  };
  const stockResponse = await context.worker.fetch(new Request("https://api.cnmas.top/trigger-stock", {
    method: "POST",
    headers: { Authorization: "Bearer graph-token", "Content-Type": "application/json" },
    body: JSON.stringify({ stock: "H02249", force_reports: true, force_dividends: false }),
  }), { GH_DISPATCH_TOKEN: "github-token", ALLOWED_EMAILS: "owner@example.com,other@example.com", STOCK_ADMIN_EMAIL: "owner@example.com" }, { waitUntil() {} });
  assert.equal(stockResponse.status, 200);
  const stockLog = logs.find((entry) => entry.value.event === "github_dispatch").value;
  assert.equal(stockLog.status, "accepted");
  assert.equal(stockLog.dispatch_type, "stock");
  assert.equal(stockLog.force_reports, true);
  assert.equal(stockLog.force_dividends, false);
  const serializedLogs = JSON.stringify(logs);
  assert.equal(serializedLogs.includes("H02249"), false);
  assert.equal(serializedLogs.includes("graph-token"), false);
  assert.equal(serializedLogs.includes("github-token"), false);

  // Stock detail mail: admin-only, canonical code, dedicated dispatch event.
  requests.length = 0;
  logs.length = 0;
  const detailResponse = await context.worker.fetch(new Request(
    "https://api.cnmas.top/send-stock-detail-email", {
      method: "POST",
      headers: { Authorization: "Bearer graph-token", "Content-Type": "application/json" },
      body: JSON.stringify({ stock: "H01211", recipient: "attacker@example.com" }),
    }), { GH_DISPATCH_TOKEN: "github-token", ALLOWED_EMAILS: "owner@example.com,other@example.com", STOCK_ADMIN_EMAIL: "owner@example.com" }, { waitUntil() {} });
  assert.equal(detailResponse.status, 200);
  const detailDispatch = requests.find((request) => String(request.url).includes("api.github.com"));
  const detailBody = JSON.parse(detailDispatch.options.body);
  assert.deepEqual(detailBody, {
    event_type: "stock-detail-mail-event",
    client_payload: { stock: "01211.HK" },
  });
  const detailLog = logs.find((entry) => entry.value.event === "github_dispatch").value;
  assert.equal(detailLog.dispatch_type, "stock_detail_mail");
  assert.equal(JSON.stringify(logs).includes("01211"), false);
  assert.equal(JSON.stringify(detailBody).includes("attacker@example.com"), false);

  requests.length = 0;
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "other@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  };
  const denied = await context.worker.fetch(new Request(
    "https://api.cnmas.top/send-stock-detail-email", {
      method: "POST",
      headers: { Authorization: "Bearer graph-token", "Content-Type": "application/json" },
      body: JSON.stringify({ stock: "600104.SH" }),
    }), { GH_DISPATCH_TOKEN: "github-token", ALLOWED_EMAILS: "owner@example.com,other@example.com", STOCK_ADMIN_EMAIL: "owner@example.com" }, { waitUntil() {} });
  assert.equal(denied.status, 403);
  assert.equal(requests.some((request) => String(request.url).includes("api.github.com")), false);

  requests.length = 0;
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (String(url).includes("graph.microsoft.com")) {
      return new Response(JSON.stringify({ mail: "owner@example.com" }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(null, { status: 204 });
  };
  const invalid = await context.worker.fetch(new Request(
    "https://api.cnmas.top/send-stock-detail-email", {
      method: "POST",
      headers: { Authorization: "Bearer graph-token", "Content-Type": "application/json" },
      body: JSON.stringify({ stock: "../secret" }),
    }), { GH_DISPATCH_TOKEN: "github-token", ALLOWED_EMAILS: "owner@example.com,other@example.com", STOCK_ADMIN_EMAIL: "owner@example.com" }, { waitUntil() {} });
  assert.equal(invalid.status, 400);
  assert.equal(requests.some((request) => String(request.url).includes("api.github.com")), false);

  const invalidLongHk = await context.worker.fetch(new Request(
    "https://api.cnmas.top/send-stock-detail-email", {
      method: "POST",
      headers: { Authorization: "Bearer graph-token", "Content-Type": "application/json" },
      body: JSON.stringify({ stock: "H012345" }),
    }), { GH_DISPATCH_TOKEN: "github-token", ALLOWED_EMAILS: "owner@example.com,other@example.com", STOCK_ADMIN_EMAIL: "owner@example.com" }, { waitUntil() {} });
  assert.equal(invalidLongHk.status, 400);

  requests.length = 0;
  let attempts = 0;
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    attempts++;
    return new Response(null, { status: attempts < 3 ? 503 : 204 });
  };
  let retryPromise;
  context.worker.scheduled(
    { scheduledTime: Date.parse("2026-09-07T08:00:00Z") },
    { GH_DISPATCH_TOKEN: "test-token" },
    { waitUntil(value) { retryPromise = value; } },
  );
  await retryPromise;
  assert.equal(attempts, 3);
  console.log("worker schedule tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
