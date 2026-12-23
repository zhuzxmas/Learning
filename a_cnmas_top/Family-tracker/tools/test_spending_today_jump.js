// Verifies the first-open "jump to today's first spending row" behavior:
// target row selection (today / nearest earlier day / empty), scroll offset
// below the sticky header with a peek of the row above, one-shot semantics.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");

// Pull the today-jump helpers plus the per-tab scroll memory helpers so we can
// exercise the real code against a tiny fake DOM.
const jumpStart = app.indexOf("/* First open of the page: jump to today's first spending row");
const jumpEnd = app.indexOf("// Format a YYYY-MM-DD date as YY/MM/DD", jumpStart);
const scrollStart = app.indexOf('const TAB_SCROLL_KEY = "familyTrackerTabScroll";');
const scrollEnd = app.indexOf("function currentSpendingTab()", scrollStart);
assert.ok(jumpStart > 0 && jumpEnd > jumpStart, "today jump block exists");
assert.ok(scrollStart > 0 && scrollEnd > scrollStart, "tab scroll memory block exists");
const snippet = app.slice(scrollStart, scrollEnd) + "\n" + app.slice(jumpStart, jumpEnd);

const store = {};
const sessionStorage = {
  getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
};
const frames = [];
let scrollTop = 0;
const scrollCalls = [];
const scrollRoot = { scrollHeight: 4000, get scrollTop() { return scrollTop; }, set scrollTop(v) { scrollTop = v; }, style: { overflowAnchor: "" } };

function mkRow(date, top, hasPrev = true) {
  return {
    dataset: { date },
    getBoundingClientRect: () => ({ top }),
    previousElementSibling: hasPrev ? {} : null,
  };
}
let rows = [];
const els = {
  recordsBody: { querySelectorAll: () => rows },
};
const heights = { ".topbar": 57, ".mode-bar": 52, "#spendingApp > .tabs": 44, "#tabList .list-controls": 80 };
const sandbox = {
  sessionStorage,
  els,
  todayStr: () => "2026-12-23",
  window: {
    scrollY: 0,
    pageYOffset: 0,
    innerHeight: 800,
    scrollTo: (opts) => { scrollCalls.push(opts); scrollTop = opts.top; },
  },
  document: {
    scrollingElement: scrollRoot,
    documentElement: { clientHeight: 800 },
    querySelector: (sel) => (sel in heights ? { offsetHeight: heights[sel] } : null),
  },
  requestAnimationFrame: (fn) => { frames.push(fn); },
};
vm.createContext(sandbox);
vm.runInContext(snippet +
  "\nthis.api = { tabScrollRestore, tabScrollRestorePosition, spendingTodayTargetRow," +
  " spendingStickyTopHeight, scrollSpendingToTodayOnce, SPENDING_TODAY_PEEK_PX," +
  " getPending: () => spendingTodayJumpPending, setPending: (v) => { spendingTodayJumpPending = v; }" +
  " };", sandbox);

const { api } = sandbox;
const flush = () => { while (frames.length) frames.shift()(); };

// Sticky header height adds up every pinned bar.
assert.equal(api.spendingStickyTopHeight(), 57 + 52 + 44 + 80);
assert.equal(api.SPENDING_TODAY_PEEK_PX, 30);

// Today has rows: first row of today is the target (newest-first order).
rows = [mkRow("2026-12-24", 100, false), mkRow("2026-12-23", 200), mkRow("2026-12-23", 260), mkRow("2026-12-22", 300)];
assert.equal(api.spendingTodayTargetRow(), rows[1]);

// Target below the fold: scroll so the row sits just under the sticky header
// (233px) with the 30px peek of the row above visible.
rows = [mkRow("2026-12-24", 100, false), mkRow("2026-12-23", 600)];
scrollCalls.length = 0;
api.setPending(true);
assert.equal(api.scrollSpendingToTodayOnce(), true);
assert.equal(scrollCalls.at(-1).top, 600 - 233 - 30);
flush();
assert.equal(scrollTop, 600 - 233 - 30);
assert.equal(api.getPending(), false, "jump flag consumed after the first run");

// Target is the very first row (no row above): no peek room, never negative.
scrollTop = 0;
rows = [mkRow("2026-12-23", 10, false), mkRow("2026-12-22", 60)];
scrollCalls.length = 0;
api.setPending(true);
api.scrollSpendingToTodayOnce();
flush();
assert.equal(scrollCalls.at(-1).top, 0);

// No today row: falls back to the first row of the nearest earlier day.
rows = [mkRow("2026-12-24", 0, false), mkRow("2026-12-21", 300), mkRow("2026-12-20", 360)];
assert.equal(api.spendingTodayTargetRow(), rows[1]);

// Empty list: no target, scrolls to the top.
scrollTop = 0;
rows = [];
assert.equal(api.spendingTodayTargetRow(), null);
scrollCalls.length = 0;
api.setPending(true);
assert.equal(api.scrollSpendingToTodayOnce(), false);
flush();
assert.equal(scrollCalls.at(-1).top, 0);

// Wiring: jump is consumed once per page load and cleared on logout; the
// existing scroll memory still restores on later tab/mode switches.
assert.ok(app.includes("let spendingTodayJumpPending = true;"));
assert.ok(app.includes("let spendingTodayJumped = false;"));
assert.ok(/function finishLoad\(\) \{[\s\S]*?scrollSpendingToTodayOnce\(\)/.test(app));
assert.ok(/if \(name === "list" && spendingTodayJumpPending && spendingLoaded &&\s*scrollSpendingToTodayOnce\(\)\)/.test(app));
assert.ok(/logout\(\) \{[\s\S]*?spendingTodayJumpPending = true;/.test(app));
assert.ok(/if \(name === "chart"\) \{[\s\S]*?tabScrollRestore\("spending:chart"\)/.test(app));

console.log("spending today jump tests passed");
