// Verifies the spending chart tab: title without "明细", year selector inline
// and sticky, all level-1 categories clickable, and drill-down tables showing
// level-2 totals and (on click) level-3 totals.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

function sourceOf(name) {
  const match = app.match(new RegExp(`^function ${name}\\([^]*?^}`, "m"));
  assert.ok(match, "missing function " + name);
  return match[0];
}

class El {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.classes = new Set();
    this.style = {}; this.dataset = {}; this.attrs = {}; this.textContent = "";
    this.title = ""; this.type = ""; this._markup = "";
    this.classList = {
      add: (...cs) => cs.forEach((c) => this.classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this.classes.delete(c)),
      contains: (c) => this.classes.has(c),
      toggle: (c, on) => { if (on) this.classes.add(c); else this.classes.delete(c); },
    };
  }
  set className(v) { this.classes = new Set(String(v || "").split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(" "); }
  set innerHTML(v) { this._markup = v; if (v === "") this.children = []; }
  get innerHTML() { return this._markup; }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = v; }
  querySelectorAll(sel) {
    const cls = sel.replace(/^\./, "");
    return this.children.filter((c) => c.classes && c.classes.has(cls));
  }
}

const keys = ["chartYear", "chartYearTitle", "chartTotal", "chartEmpty", "barChart",
  "pieChart", "pieLegend", "pieTitle", "chartDrillDetails"];
const els = Object.fromEntries(keys.map((k) => [k, new El("div")]));

const context = vm.createContext({
  els,
  document: { createElement: (tag) => new El(tag) },
  records: [],
  fmtAmount: (n) => Number(n).toFixed(2),
  fmtInt: (n) => String(Math.round(Number(n) || 0)),
  escapeHtml: (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  PIE_COLORS: ["#1", "#2", "#3", "#4", "#5", "#6", "#7", "#8"],
  ACCENT_L1: { "人情往来": "#E23DA8" },
  CHART_BLUE: "#118DFF",
  chartAgg: null, chartYearVal: null, selectedL1: null, drillL2: null,
});
const names = ["spendYears", "yearAgg", "chartSelectedEntry", "renderChart",
  "buildBars", "highlightBars", "buildPie", "renderChartDrillDetails"];
for (const n of names) vm.runInContext(sourceOf(n), context);

context.records = [
  { date: "2026-01-05", i_cat: "日常生活", ii_cat: "餐饮", iii_cat: "早餐", amount: 100 },
  { date: "2026-02-05", i_cat: "日常生活", ii_cat: "餐饮", iii_cat: "午餐", amount: 200 },
  { date: "2026-03-05", i_cat: "日常生活", ii_cat: "交通", iii_cat: "地铁", amount: 50 },
  { date: "2026-04-05", i_cat: "人情往来", ii_cat: "红包", iii_cat: "生日", amount: 400 },
  { date: "2026-05-05", i_cat: "人情往来", ii_cat: "礼物", iii_cat: "节日", amount: 50 },
  { date: "2026-06-05", i_cat: "医疗健康", ii_cat: "看病", iii_cat: "门诊", amount: 80 },
  { date: "2025-06-05", i_cat: "日常生活", ii_cat: "餐饮", iii_cat: "早餐", amount: 999 },
];
context.chartYearVal = "2026";
context.renderChart();

// Title has no "明细"; year selector is populated and selected.
assert.equal(els.chartYearTitle.textContent, "2026 年度家庭支出");
assert.ok(!els.chartYearTitle.textContent.includes("明细"));
assert.deepEqual([...els.chartYear.children].map((o) => o.value), ["2026", "2025"]);
assert.equal(els.chartYear.children[0].selected, true);

// yearAgg builds the level-3 hierarchy and sorts by amount desc.
const agg = context.yearAgg();
assert.equal(agg.year, "2026");
assert.equal(agg.total, 880);
assert.deepEqual([...agg.l1].map((e) => e.name), ["人情往来", "日常生活", "医疗健康"]);
const life = agg.l1.find((e) => e.name === "日常生活");
assert.equal(life.val, 350);
assert.deepEqual([...life.l2].map((e) => e.name), ["餐饮", "交通"]);
assert.equal(life.l2[0].val, 300);
assert.deepEqual([...life.l2[0].l3].map((e) => e.name), ["午餐", "早餐"]);
assert.deepEqual([...life.l2[0].l3].map((e) => e.val), [200, 100]);
assert.equal(life.l2[1].l3[0].name, "地铁");

// All three level-1 categories are clickable bars (no top-3 limit).
assert.equal(els.barChart.children.length, 3);
assert.deepEqual([...els.barChart.children].map((c) => c.dataset.l1), ["人情往来", "日常生活", "医疗健康"]);
assert.equal(els.barChart.children[0].classList.contains("active"), true);

// Drill table defaults to the selected level-1 category's level-2 totals.
const tableRows = () => els.chartDrillDetails.children[1].children[0].children[1].children;
assert.equal(els.chartDrillDetails.classList.contains("hidden"), false);
assert.match(els.chartDrillDetails.children[0].innerHTML, /人情往来 · 二级分类/);
assert.match(els.chartDrillDetails.children[0].innerHTML, /合计 450\.00/);
let rows = tableRows();
assert.equal(rows.length, 3, "2 level-2 rows + total row");
assert.match(rows[0].innerHTML, /红包/);
assert.match(rows[0].innerHTML, /400\.00/);
assert.match(rows[0].innerHTML, /88\.9%/);
assert.match(rows[1].innerHTML, /礼物/);
assert.match(rows[2].innerHTML, /合计/);

// Legend rows are clickable buttons (level-2 -> level-3 drill).
assert.equal(els.pieLegend.children.length, 3, "2 slices + total row");
assert.equal(els.pieLegend.children[0].tagName, "button");
assert.equal(els.pieLegend.children[0].dataset.l2, "红包");

// Click the second level-1 bar: pie + drill table switch to 日常生活.
els.barChart.children[1].onclick();
assert.equal(context.selectedL1, "日常生活");
assert.equal(els.barChart.children[1].classList.contains("active"), true);
assert.equal(els.barChart.children[0].classList.contains("active"), false);
assert.match(els.chartDrillDetails.children[0].innerHTML, /日常生活 · 二级分类/);
assert.match(els.pieTitle.textContent, /日常生活 明细/);

// Click the level-2 row 餐饮: its level-3 rows appear (午餐 200, 早餐 100).
rows = tableRows();
assert.match(rows[0].innerHTML, /餐饮/);
assert.match(rows[1].innerHTML, /交通/);
rows[0].onclick();
assert.equal(context.drillL2, "餐饮");
rows = tableRows();
assert.equal(rows.length, 5, "2 level-2 + 2 level-3 + total");
assert.equal(rows[1].className, "sp-drill-l3-row");
assert.match(rows[1].innerHTML, /午餐/);
assert.match(rows[1].innerHTML, /200\.00/);
assert.match(rows[1].innerHTML, /66\.7%/);
assert.match(rows[2].innerHTML, /早餐/);
assert.match(rows[2].innerHTML, /100\.00/);
assert.match(rows[0].innerHTML, /▾/, "expanded caret");

// Clicking the same legend row toggles the level-3 rows off.
const legendRow = els.pieLegend.children.find((c) => c.dataset.l2 === "餐饮");
legendRow.onclick();
assert.equal(context.drillL2, null);
assert.equal(tableRows().length, 3);

// A third level-1 category (previously unreachable via 最高1/第2/第3) works too.
els.barChart.children[2].onclick();
assert.match(els.chartDrillDetails.children[0].innerHTML, /医疗健康 · 二级分类/);
assert.match(tableRows()[0].innerHTML, /看病/);

// Markup: title text without 明细, selector inline in chart-title, no top-select.
const chartHtml = html.slice(html.indexOf('id="tabChart"'), html.indexOf('id="tabSettings"'));
assert.ok(!chartHtml.includes("年度家庭支出明细"));
assert.match(chartHtml, /<div class="chart-title">\s*<div class="chart-title-year" id="chartYearTitle">年度家庭支出<\/div>\s*<select id="chartYear"/);
assert.ok(!chartHtml.includes("topSelect"));
assert.ok(!chartHtml.includes("top-select"));
assert.ok(chartHtml.includes('id="chartDrillDetails"'));
assert.ok(!app.includes("topSelect"));
assert.ok(!app.includes("selectedRank"));

// CSS: sticky title row under the spending tabs, same pattern as income.
assert.match(css, /#tabChart \.chart-title \{[^}]*position: sticky;[^}]*top: calc\(var\(--topbar-height, 57px\) \+ var\(--modebar-height, 52px\) \+ var\(--spending-tabs-height, 44px\)\);/);
assert.match(css, /#tabChart \.chart-title \{[^}]*display: flex;/);
assert.match(css, /\.sp-drill-row \{ cursor: pointer; \}/);
assert.ok(!css.includes(".top-select"));
console.log("spending chart tests passed");
