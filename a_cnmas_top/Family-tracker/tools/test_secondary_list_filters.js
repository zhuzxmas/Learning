// Verifies the collapsible filter panel + pinned tab bars for the secondary
// modules: 理财/借还款/储值卡/Celine/生活提醒/看病/车辆保养/健康(体重、血压).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

// --- Runtime check of the generic controller --------------------------------
const start = app.indexOf("function listFilterDefaultOpen() {");
assert.ok(start > 0, "list filter helpers exist");
const end = app.indexOf("const SPENDING_FILTER_OPEN_KEY", start);
assert.ok(end > start, "list filter helpers precede spending helpers");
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
    getAttribute(k) { return this.attrs[k]; },
    click() { if (this.onclick) this.onclick(); },
  };
};
const elements = {};
let narrowPortrait = true;
const sandbox = {
  sessionStorage,
  document: {
    getElementById: (id) => elements[id] || null,
  },
  window: { matchMedia: () => ({ matches: narrowPortrait }) },
};
vm.createContext(sandbox);
vm.runInContext(snippet + "\nthis.api = { listFilterRegister, listFilterFor, listFilterInit, listFilterIsOpen };", sandbox);
const { listFilterRegister, listFilterFor, listFilterInit, listFilterIsOpen } = sandbox.api;

// Register a list, phone portrait -> collapsed by default, active count on label.
elements.panelX = mkEl(); elements.panelX.classList.add("hidden");
elements.btnX = mkEl();
listFilterRegister("x", "keyX", "panelX", "btnX");
listFilterInit("x");
assert.equal(listFilterIsOpen("keyX"), false);
assert.equal(elements.panelX.classList.contains("hidden"), true);
assert.equal(elements.btnX.textContent, "筛选");
assert.equal(elements.btnX.attrs["aria-expanded"], "false");

// Active filter count shows while collapsed.
listFilterFor("x", 2);
assert.equal(elements.btnX.textContent, "筛选 (2)");

// Clicking expands and remembers the choice; label becomes 收起筛选.
elements.btnX.click();
assert.equal(sessionStorage.getItem("keyX"), "1");
assert.equal(elements.btnX.textContent, "收起筛选");
assert.equal(elements.btnX.attrs["aria-expanded"], "true");
elements.btnX.click();
assert.equal(sessionStorage.getItem("keyX"), "0");
assert.equal(elements.btnX.textContent, "筛选 (2)");

// Desktop defaults to expanded when nothing remembered.
delete store.keyX;
narrowPortrait = false;
listFilterInit("x");
assert.equal(listFilterIsOpen("keyX"), true);
assert.equal(elements.btnX.textContent, "收起筛选");

// --- Module wiring, markup and styles ---------------------------------------
const modules = [
  ["inv", "investApp", "invTabList", "invest"],
  ["brw", "borrowApp", "brwTabList", "borrow"],
  ["svc", "cardsApp", "svcTabList", "cards"],
  ["cel", "celineApp", "celTabList", "celine"],
  ["rem", "remindersApp", "remTabList", "reminders"],
  ["med", "medicalApp", "medTabList", "medical"],
  ["veh", "vehicleApp", "vehTabList", "vehicle"],
  ["hw", "healthApp", "hwTabList", "healthWeight"],
  ["hb", "healthApp", "hbTabList", "healthBp"],
];
for (const [prefix, appId, panelId] of modules) {
  // Registered with its own session key.
  assert.ok(app.includes(`listFilterRegister("${prefix}", `), `${prefix} registered`);
  // Markup: toggle in heading, filters wrapped in the collapsible panel.
  const p = html.indexOf(`id="${panelId}"`);
  assert.ok(p > 0, `${panelId} exists`);
  const seg = html.slice(p, html.indexOf('<div class="table-wrap">', p));
  assert.ok(seg.includes('class="table-head-row list-filter-head"'), `${prefix} heading class`);
  assert.ok(seg.includes(`id="${prefix}FilterToggle"`), `${prefix} toggle`);
  assert.ok(seg.includes(`aria-controls="${prefix}FilterPanel"`), `${prefix} aria-controls`);
  assert.ok(seg.includes(`id="${prefix}FilterPanel"`), `${prefix} panel`);
  assert.ok(seg.indexOf(`id="${prefix}FilterToggle"`) < seg.indexOf(`id="${prefix}FilterPanel"`), `${prefix} toggle before panel`);
  // Filters live inside the panel.
  for (const id of [`${prefix}FilterDate`, `${prefix}SearchInput`, `${prefix}ClearFilterBtn`, `${prefix}ShowAllBtn`]) {
    if (id.endsWith("FilterDate") && prefix === "rem") continue;
    if (seg.includes(`id="${id}"`)) {
      assert.ok(seg.indexOf(`id="${id}"`) > seg.indexOf(`id="${prefix}FilterPanel"`), `${id} inside panel`);
    }
  }
  // Render refreshes the toggle and init wires it.
  assert.ok(app.includes(`listFilterFor("${prefix}", `), `${prefix} render sync`);
  assert.ok(app.includes(`listFilterInit("${prefix}")`), `${prefix} init`);
}
// Reminders keeps its checkbox inside the panel.
const remSeg = html.slice(html.indexOf('id="remTabList"'), html.indexOf('<div class="table-wrap">', html.indexOf('id="remTabList"')));
assert.ok(remSeg.indexOf('id="remShowDone"') > remSeg.indexOf('id="remFilterPanel"'), "显示不再提醒 inside panel");
assert.ok(app.includes('listFilterFor("rem", (query ? 1 : 0) + (remShowDone ? 1 : 0));'));

// CSS: all tab bars pinned below top bar + mode bar; each list offset uses its
// own measured tabs height; shared single-line heading rules exist.
for (const sel of ["#investApp > .tabs", "#borrowApp > .tabs", "#cardsApp > .tabs", "#celineApp > .tabs",
  "#remindersApp > .tabs", "#medicalApp > .tabs", "#vehicleApp > .tabs"]) {
  assert.ok(css.includes(sel + ","), `${sel} present`);
}
assert.match(css, /#healthApp > \.sub-switch \{[^}]*position: sticky;[^}]*top: calc\(var\(--topbar-height/);
assert.match(css, /#hwSub > \.tabs,\s*#hbSub > \.tabs,\s*#hpSub > \.tabs \{[^}]*--hea-sub-height/);
assert.ok(app.includes('["#hpSub > .tabs", "--hp-tabs-height"]'));
assert.match(css, /#healthApp #hwTabList \.list-controls \{[^}]*--hea-sub-height[^}]*--hw-tabs-height/);
assert.match(css, /#healthApp #hbTabList \.list-controls \{[^}]*--hea-sub-height[^}]*--hb-tabs-height/);
const tabsBlock = css.slice(css.indexOf("#investApp > .tabs,"), css.indexOf("}", css.indexOf("#investApp > .tabs,")));
assert.match(tabsBlock, /top: calc\(var\(--topbar-height, 57px\) \+ var\(--modebar-height, 52px\)\);/);
for (const sel of ["#investApp > .tabs", "#borrowApp > .tabs", "#cardsApp > .tabs", "#celineApp > .tabs",
  "#remindersApp > .tabs", "#medicalApp > .tabs", "#vehicleApp > .tabs"]) {
  assert.ok(tabsBlock.includes(sel), `${sel} in pinned tabs group`);
}
const healthTabsBlock = css.slice(css.indexOf("#hwSub > .tabs,"), css.indexOf("}", css.indexOf("#hwSub > .tabs,")));
assert.ok(healthTabsBlock.includes("#hwSub > .tabs") && healthTabsBlock.includes("#hbSub > .tabs"), "health tabs pinned below sub-switch");
for (const [prefix, , prop] of [["inv", "", "inv"], ["brw", "", "brw"], ["svc", "", "svc"], ["cel", "", "cel"],
  ["rem", "", "rem"], ["med", "", "med"], ["veh", "", "veh"], ["hw", "", "hw"], ["hb", "", "hb"]]) {
  assert.match(css, new RegExp("--" + prop + "-tabs-height"), `${prefix} offset variable`);
}
assert.match(css, /\.list-filter-head h2 \{[^}]*white-space: nowrap;/);
assert.match(css, /\.list-filter-head \[id\$="RecordCount"\] \{[^}]*text-overflow: ellipsis;/);

// Height sync: all secondary tab bars are measured, and health sub-switch syncs.
for (const prop of ["inv", "brw", "svc", "cel", "rem", "med", "veh", "hw", "hb"]) {
  assert.ok(app.includes(`"--${prop}-tabs-height"`), `--${prop}-tabs-height synced`);
}
assert.match(app, /function heaSwitchSub\(name\) \{[\s\S]*syncStickyNavOffsets\(\);/);
assert.ok(app.includes('"--hea-sub-height"'), "health sub-switch height synced");

console.log("secondary list filter panels and pinned tabs tests passed");
