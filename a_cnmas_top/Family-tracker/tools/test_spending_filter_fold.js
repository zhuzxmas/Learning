// Verifies the collapsible spending-list filter panel: compact one-row sticky
// header, phone-portrait default collapsed with remembered manual toggles and
// the active filter count shown on the toggle button.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

const start = app.indexOf('const SPENDING_FILTER_OPEN_KEY = "familyTrackerSpendingFilterOpen";');
assert.ok(start > 0, "filter panel block exists");
const end = app.indexOf("function fillFilterSelect", start);
assert.ok(end > start, "filter helpers precede fillFilterSelect");
const snippet = app.slice(start, end);

const store = {};
const sessionStorage = {
  getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
};
const mkEl = () => {
  const classes = new Set();
  return {
    attrs: {},
    textContent: "",
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
    },
    setAttribute(k, v) { this.attrs[k] = v; },
  };
};
const panel = mkEl(); panel.classList.add("hidden");
const btn = mkEl();
let narrowPortrait = true;
const sandbox = {
  sessionStorage,
  els: { spendingFilterPanel: panel, spendingFilterToggle: btn },
  spendingFilterActiveCount: 0,
  window: { matchMedia: () => ({ matches: narrowPortrait }) },
};
vm.createContext(sandbox);
vm.runInContext(snippet + "\nthis.api = { initSpendingFilter, spendingFilterSet, spendingFilterIsOpen };", sandbox);
const { initSpendingFilter, spendingFilterSet, spendingFilterIsOpen } = sandbox.api;

// Phone portrait: default collapsed, button reads 筛选.
initSpendingFilter();
assert.equal(spendingFilterIsOpen(), false);
assert.equal(panel.classList.contains("hidden"), true);
assert.equal(btn.textContent, "筛选");
assert.equal(btn.attrs["aria-expanded"], "false");

// Manual expand is remembered across reloads in the same tab.
spendingFilterSet(true);
assert.equal(sessionStorage.getItem("familyTrackerSpendingFilterOpen"), "1");
assert.equal(panel.classList.contains("hidden"), false);
assert.equal(btn.textContent, "收起筛选");
assert.equal(btn.attrs["aria-expanded"], "true");

// A manual collapse is remembered too.
spendingFilterSet(false);
assert.equal(sessionStorage.getItem("familyTrackerSpendingFilterOpen"), "0");
assert.equal(panel.classList.contains("hidden"), true);

// Active filter count appears on the collapsed button.
sandbox.spendingFilterActiveCount = 2;
sandbox.spendingFilterSet(false);
assert.equal(btn.textContent, "筛选 (2)");
sandbox.spendingFilterActiveCount = 0;

// Desktop/landscape defaults to expanded when the user has not chosen.
delete store.familyTrackerSpendingFilterOpen;
narrowPortrait = false;
initSpendingFilter();
assert.equal(spendingFilterIsOpen(), true);
assert.equal(panel.classList.contains("hidden"), false);

// Markup: toggle lives in the heading row and controls the filter panel.
assert.ok(html.includes('id="spendingFilterToggle"'));
assert.ok(html.includes('aria-controls="spendingFilterPanel"'));
assert.ok(html.includes('id="spendingFilterPanel"'));
const listHtml = html.slice(html.indexOf('id="tabList"'), html.indexOf('id="tabChart"'));
assert.ok(listHtml.indexOf('id="spendingFilterToggle"') < listHtml.indexOf('id="spendingFilterPanel"'));
for (const id of ["filterDate", "searchInput", "clearFilterBtn", "showAllBtn", "catFilterL1", "catFilterL2", "catFilterL3"]) {
  const panelStart = listHtml.indexOf('id="spendingFilterPanel"');
  assert.ok(listHtml.indexOf(`id="${id}"`) > panelStart, `${id} stays inside the collapsible panel`);
}

// CSS: toggle/panel styles exist; collapsed panel is hidden; sticky rules for
// the spending tabs and list controls are untouched.
assert.match(css, /\.spending-filter-toggle \{[^}]*margin-left: auto;/);
assert.match(css, /\.spending-filter-panel\.hidden \{ display: none; \}/);
// Heading row (支出明细 + 显示全部xxx条 + 筛选) stays on one line on every screen,
// and the toggle shows a CSS triangle that flips with aria-expanded.
assert.match(css, /\.spending-list-head \{[^}]*flex-wrap: nowrap;/);
assert.match(css, /\.spending-filter-toggle::after \{[^}]*border-top: 5px solid currentColor;/);
assert.match(css, /\.spending-filter-toggle\[aria-expanded="true"\]::after \{[^}]*transform: rotate\(180deg\);/);
assert.match(css, /#spendingApp > \.tabs \{[^}]*top: calc\(var\(--topbar-height/);
assert.match(css, /#spendingApp #tabList \.list-controls \{[^}]*--spending-tabs-height/);

// Wiring: clicking the toggle flips the remembered state, render() refreshes
// the active count, and logout clears the remembered state.
assert.match(app, /els\.spendingFilterToggle\.onclick = \(\) => \{\s*spendingFilterSet\(els\.spendingFilterPanel\.classList\.contains\("hidden"\)\);/);
assert.match(app, /spendingFilterActiveCount =\s*\(dateFilterOn \? 1 : 0\) \+ \(catL1Val \? 1 : 0\) \+ \(searchText \? 1 : 0\);/);
assert.ok(app.includes("spendingFilterApply(spendingFilterIsOpen())"), "render refreshes toggle label");

console.log("spending filter collapsible panel tests passed");
