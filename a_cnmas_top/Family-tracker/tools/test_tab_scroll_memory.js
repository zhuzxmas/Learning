// Verifies the per-module/per-tab scroll memory: each spending/income tab keeps
// its own scroll offset instead of inheriting the shared window scroll.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const start = app.indexOf('const TAB_SCROLL_KEY = "familyTrackerTabScroll";');
assert.ok(start > 0, "scroll memory block exists");
const end = app.indexOf("function currentSpendingTab()", start);
assert.ok(end > start, "scroll helpers precede currentSpendingTab");
const snippet = app.slice(start, end);

const store = {};
const sessionStorage = {
  getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
};
const frames = [];
const scrollCalls = [];
const scrollRoot = { scrollHeight: 5000, scrollTop: 0, style: { overflowAnchor: "" } };
const sandbox = {
  sessionStorage,
  window: {
    scrollY: 0,
    pageYOffset: 0,
    innerHeight: 800,
    scrollTo: (opts) => { scrollCalls.push(opts); scrollRoot.scrollTop = opts.top; },
  },
  document: { scrollingElement: scrollRoot, documentElement: { clientHeight: 800 } },
  requestAnimationFrame: (fn) => { frames.push(fn); },
};
vm.createContext(sandbox);
vm.runInContext(snippet + "\nthis.api = { tabScrollSave, tabScrollLoad, tabScrollRestore, tabScrollRestorePosition };", sandbox);
const { tabScrollSave, tabScrollLoad, tabScrollRestore, tabScrollRestorePosition } = sandbox.api;

// Independent keys: saving one tab never touches another.
sandbox.window.scrollY = 320;
tabScrollSave("spending:list");
sandbox.window.scrollY = 1200;
tabScrollSave("spending:chart");
assert.equal(JSON.stringify(tabScrollLoad()), JSON.stringify({ "spending:list": 320, "spending:chart": 1200 }));
sandbox.window.scrollY = 55;
tabScrollSave("income:list");
assert.equal(tabScrollLoad()["income:list"], 55);
assert.equal(tabScrollLoad()["spending:list"], 320);

// Restoring applies immediately, then corrects twice after layout.
const flush = () => { while (frames.length) frames.shift()(); };
scrollCalls.length = 0;
tabScrollRestore("spending:chart");
assert.equal(scrollCalls[0].top, 1200, "restore applies immediately after switching");
assert.equal(scrollRoot.style.overflowAnchor, "none", "browser scroll anchoring is disabled during restore");
flush();
assert.equal(scrollCalls.at(-1).top, 1200);
assert.equal(scrollRoot.style.overflowAnchor, "", "scroll anchoring is restored after correction");

// Unknown keys restore to the top (no stale position from another tab).
scrollCalls.length = 0;
tabScrollRestore("spending:settings");
flush();
assert.equal(scrollCalls.at(-1).top, 0);
assert.equal(scrollCalls.at(-1).behavior, "auto");

// Clamped to the real max scroll when content is shorter than remembered.
sandbox.window.scrollY = 99999;
tabScrollSave("spending:list");
scrollRoot.scrollHeight = 2000; // max = 1200
scrollCalls.length = 0;
tabScrollRestore("spending:list");
flush();
assert.equal(scrollCalls.at(-1).top, 1200);

// A newer restore cancels the queued corrections from the old tab.
scrollRoot.scrollHeight = 5000;
scrollCalls.length = 0;
tabScrollRestorePosition(900);
tabScrollRestorePosition(40);
flush();
assert.equal(scrollCalls.at(-1).top, 40);
assert.ok(!scrollCalls.slice(2).some((call) => call.top === 900), "stale restore cannot move the new tab");

// Wiring: both tab switchers save/restore, mode switches save/restore, and
// add/edit forms reset to the top instead of inheriting another tab's offset.
assert.match(app, /function switchTab\(name\) \{[\s\S]*tabScrollSave\("spending:" \+ prev\)/);
assert.match(app, /function switchTab\(name\) \{[\s\S]*tabScrollRestore\("spending:" \+ name\)/);
assert.match(app, /function incSwitchTab\(name\) \{[\s\S]*tabScrollSave\("income:" \+ prev\)/);
assert.match(app, /function incSwitchTab\(name\) \{[\s\S]*tabScrollRestore\("income:" \+ name\)/);
assert.match(app, /async function setMode\(next, options\) \{[\s\S]*tabScrollSave\(prevKey\)/);
assert.match(app, /async function setMode\(next, options\) \{[\s\S]*tabScrollRestore\(nextKey\)/);
assert.ok(app.includes("saveCurrentTabScroll"));
assert.ok(app.includes('const SCROLL_MEMORY_TABS = new Set(["list", "chart", "settings"]);'));
assert.ok(app.includes("sessionStorage.removeItem(TAB_SCROLL_KEY)"), "cleared on logout");

console.log("tab scroll memory tests passed");
