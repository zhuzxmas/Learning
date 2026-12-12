const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const match = app.match(/^async function openDeepLink\(link\) \{[\s\S]*?^\}/m);
assert.ok(match, "openDeepLink should exist");
const body = match[0];

const successClear = body.indexOf('setStatus("");');
const catchStart = body.indexOf("} catch (e) {");
assert.ok(successClear > 0, "successful deep link should clear global status");
assert.ok(catchStart > successClear, "status clear must run only before the failure handler");
assert.match(body, /await loadBlogDeepLink\(token, link\.id\);/);
assert.match(body, /await loadForumDeepLink\(token, link\.id\);/);
assert.match(body, /setStatus\(message, "warn", 5000\);/);
assert.doesNotMatch(body, /finally\s*\{/);

console.log("deep link status tests passed");
