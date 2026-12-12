const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");

assert.ok(app.includes('if (els.sbtDetailMailBtn) els.sbtDetailMailBtn.onclick'));
assert.ok(app.includes('if (els.brwRemovePersonBtn) els.brwRemovePersonBtn.onclick'));
assert.ok(app.includes('if (typeof BorrowPeople !== "undefined")'));
assert.match(app, /case "stocks": sbtWireEvents\(\);/);
assert.match(app, /case "borrow": brwWireEvents\(\); brwResetForm\(\);/);

// Never reset a category selection the user made while data was still loading.
assert.ok(app.includes("let formTouched"));
assert.ok(app.includes("function sanitizeCategoryTriple"));
assert.ok(app.includes('els.form.addEventListener("input", markFormTouched)'));
assert.ok(app.includes('els.form.addEventListener("change", markFormTouched)'));
assert.ok(app.includes("formTouched = false;"));
assert.ok(app.includes("sanitizeCategoryTriple(cur.i, cur.ii, cur.iii)"));
assert.match(app, /if \(els\.editId\.value\) \{[\s\S]*?setCategoryValues\(els\.iCat\.value/);
assert.match(app, /!formTouched && !els\.amount\.value && !els\.note\.value\.trim\(\)/);
assert.match(app, /isHiddenL3\(rec\.i_cat, rec\.ii_cat, rec\.iii_cat\)/);

// Validate a cached MSAL account before exposing forms. A 24-hour SPA refresh
// token can expire while the account metadata remains in localStorage.
assert.match(app, /if \(account\) \{[\s\S]*?await getToken\(account\);[\s\S]*?await onSignedIn\(\);/);
assert.match(app, /function isInteractionRequiredError\(error\)/);
assert.match(app, /if \(!isInteractionRequiredError\(e\)\)/);
assert.match(app, /forceRefresh: true/);
assert.match(app, /if \(!isInteractionRequiredError\(retryError\)\) throw retryError/);

// Preserve the active tracker form before a required full-page login and
// restore it only for the same account after the redirect.
assert.match(app, /saveAuthRedirectState\(\);[\s\S]*?acquireTokenRedirect\(req\)/);
assert.match(app, /const TRACKER_FORM_MODES = Object\.freeze\(\{/);
assert.match(app, /recordForm: "spending"/);
assert.match(app, /hbForm: "health"/);
assert.match(app, /state\.accountId !== accountId/);
assert.match(app, /restoreTrackerRedirectDraft\(redirectState\.draft\)/);
assert.match(app, /setCategoryValues\([\s\S]*?draft\.values\.iCat/);
assert.match(app, /config\.switchToForm\(\)/);
assert.match(app, /els\.appView\.addEventListener\("input", trackActiveTrackerForm\)/);

// A draft is cleared after a confirmed save, never by resetForm itself.
const resetBody = app.match(/function resetForm\(\) \{[\s\S]*?^\}/m)?.[0] || "";
assert.doesNotMatch(resetBody, /clearAuthRedirectState/);
assert.match(app, /if \(ok\) \{\s*clearAuthRedirectState\(\);\s*resetForm\(\);/);

console.log("boot resilience tests passed");
