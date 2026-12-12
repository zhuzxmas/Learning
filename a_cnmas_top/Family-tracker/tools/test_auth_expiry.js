const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const match = app.match(/^function isInteractionRequiredError\(error\) \{[\s\S]*?^\}/m);
assert.ok(match, "isInteractionRequiredError should exist");

class InteractionRequiredAuthError extends Error {}
const context = vm.createContext({ msal: { InteractionRequiredAuthError } });
vm.runInContext(match[0], context);
const classify = context.isInteractionRequiredError;

assert.equal(classify(new InteractionRequiredAuthError("expired")), true);
assert.equal(classify({ errorCode: "interaction_required" }), true);
assert.equal(classify({ errorCode: "login_required" }), true);
assert.equal(classify({ subError: "consent_required" }), true);
assert.equal(classify({ code: "invalid_grant" }), true);
assert.equal(classify({ errorCode: "network_error" }), false);
assert.equal(classify({ errorCode: "timed_out" }), false);
assert.equal(classify(new Error("temporary network failure")), false);
assert.equal(classify(null), false);

console.log("auth expiry tests passed");
