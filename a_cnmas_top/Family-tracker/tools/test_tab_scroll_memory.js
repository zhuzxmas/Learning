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
let scrollToArg = null;
const sandbox = {
  sessionStorage,
  window: {
    scrollY: 0,
    innerHeight: 800,
    scrollTo: (opts) => { scrollToArg = opts; },
  },
  document: { documentElement: { scrollHeight: 5000 } },
  requestAnimationFrame: (fn) => { frames.push(fn); },
};
vm.createContext(sandbox);
vm.runInContext(snippet + "\nthis.api = { tabScrollSave, tabScrollLoad, tabScrollRestore };", sandbox);
const { tabScrollSave, tabScrollLoad, tabScrollRestore } = sandbox.api;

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

// Restoring waits two frames and scrolls to the remembered position.
const flush = () => { while (frames.length) frames.shift()(); };
scrollToArg = null;
tabScrollRestore("spending:chart");
assert.equal(scrollToArg, null, "restore is deferred until after layout");
flush();
assert.equal(scrollToArg.top, 1200);

// Unknown keys restore to the top (no stale position from another tab).
scrollToArg = null;
tabScrollRestore("spending:settings");
flush();
assert.equal(scrollToArg.top, 0);
assert.equal(scrollToArg.behavior, "auto");

// Clamped to the real max scroll when content is shorter than remembered.
sandbox.window.scrollY = 99999;
tabScrollSave("spending:list");
sandbox.document.documentElement.scrollHeight = 2000; // max = 1200
scrollToArg = null;
tabScrollRestore("spending:list");
flush();
assert.equal(scrollToArg.top, 1200);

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
