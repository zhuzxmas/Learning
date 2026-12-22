const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const StockRealization = require("../public/stock-realization.js");
const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
class Element {
  constructor() {
    this.children = []; this.classes = new Set();
    this.classList = {
      add: (...cs) => cs.forEach((c) => this.classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this.classes.delete(c)),
      contains: (c) => this.classes.has(c),
      toggle: (c, on) => on ? this.classes.add(c) : this.classes.delete(c),
    };
  }
  set innerHTML(value) { this.markup = value; this.children = []; }
  get innerHTML() { return this.markup; }
  appendChild(child) { this.children.push(child); }
}
class GroupElement extends Element {
  constructor() {
    super();
    this.style = {}; this.dataset = {}; this.attrs = {};
  }
  set className(v) {
    this.classes = new Set(String(v || "").split(/\s+/).filter(Boolean));
    for (const c of String(v || "").split(/\s+/).filter(Boolean)) this.classList.add(c);
  }
  get className() { return [...this.classes].join(" "); }
  setAttribute(k, v) { this.attrs[k] = v; }
  querySelectorAll(selector) {
    const cls = selector.replace(/^\./, "");
    const out = [];
    const walk = (el) => {
      for (const c of el.children || []) {
        if (c.classes && c.classes.has(cls)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}
const els = Object.fromEntries(["incChartYear", "incChartTitle", "incChartTotal",
  "incChartGrossTotal", "incChartHousingFund", "incChartSocialSecurity", "incChartIncomeTax",
  "incChartEmpty", "incWaterfall", "incMonthBars", "incCatLegend",
  "incGroupPie", "incGroupLegend", "incGroupNegNote", "incGroupDetails", "incMonthDetails",
  "incMonthHint"].map((key) => [key, new GroupElement()]));
const context = vm.createContext({
  StockRealization, els, document: { createElement: () => new GroupElement() },
  incomeRecords: [], stockRecords: [], incomeLoaded: true, stockLoaded: false,
  incTab: "chart", incChartStockReady: false, incChartYearVal: null,
  round2: (n) => Math.round(n * 100) / 100,
  fmtAmount: (n) => Number(n).toFixed(2), fmtInt: (n) => String(Math.round(n)), escapeHtml: (s) => String(s),
  MONTH_LABELS: Array.from({ length: 12 }, (_, i) => `${i + 1}月`),
  incCatColor: () => "#118DFF",
  stkBuildWaterfall: (_, steps) => { context.months = steps; },
});
vm.runInContext(app.match(/^const STK_(?:INCOME|REALIZED)\w* = .*;$/gm).join("\n"), context);
for (const name of ["stkSortTrades", "stkDeriveClosedCycles", "stkDeriveRealizedEvents",
  "stkRealizedRows", "stkRecordTotal", "stkRealizedSortKey", "stkRealizedYear",
  "stkIsGeneratedIncome", "stkIncomePayee", "stkRealizedByYearAccount", "stkReadLatestRecords",
  "incChartRows", "incListRows", "stkRealizedRowsSafe", "incCsvCell", "incBuildCsv",
  "incWriteExport", "incWriteExportSafe", "incYears", "incRenderChart", "incLoadChart", "incLoadStockForIncome",
  "incBuildCatLegend",
  "incBuildMonthBars", "incBuildWaterfall", "incHideMonthDetails", "incSyncMonthHint",
  "incBuildMonthDetails", "incToggleMonth", "incRender"]) {
  const match = app.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, "m"));
  assert.ok(match, name);
  vm.runInContext(match[0], context);
}
// Spy on the month-category map while still rendering the real month bars.
context.__recordMonthCat = (categories) => { context.monthCat = categories; };
vm.runInContext(`{
  const real = incBuildMonthBars;
  incBuildMonthBars = function (totals, categories, colorOf) {
    __recordMonthCat(categories);
    return real(totals, categories, colorOf);
  };
}`, context);
{
  const groups = app.match(/^\/\* Income category groups[^]*?^function incBuildGroupDetails\([^]*?^}/m);
  assert.ok(groups, "income group pie section");
  vm.runInContext(groups[0], context);
}
const trade = (id, date, shares, total, extra = {}) => ({
  id, date, shares, total, amount: total, code: "000001测试", account: "88主账户", ...extra,
});
const records = [
  trade("old-buy", "2024-12-01", -100, -1000),
  trade("old-close", "2025-01-01", 100, 1100.25),
  trade("buy", "2025-12-01", -100, -1000, { account: "15教育账户" }),
  trade("loss", "2026-01-01", 100, 900.10, { account: "15教育账户" }),
  trade("new-buy", "2026-02-01", -100, -1000),
  trade("sale", "2026-03-01", 40, 600.12, { realizationVersion: 2, incomeSyncEligible: false }),
  trade("close", "2026-04-01", 60, 900.23, { realizationVersion: 2 }),
  trade("dividend", "2026-05-01", 0, 25.34, { realizationVersion: 2, account: "未映射账户" }),
  trade("open-buy", "2026-06-01", -100, -800, { code: "000002" }),
];
context.incomeRecords = [
  { id: "salary", title: "工资", date: "2026-01-01", netAmount: 1000 },
  { id: "manual-stock", title: "股票投资收入", date: "2026-01-01", netAmount: 99999 },
  { id: "obsolete-stock", title: "股票投资收入", date: "2030-01-01", netAmount: 200 },
  { id: "synced", title: "股票投资收入", date: "2026-03-01", netAmount: 200.12,
    generated: true, source: { module: "stock", type: "realized-transaction" } },
];
async function main() {
  // Grouped pie: 工作收入 groups six titles; 股票投资收入+理财收益 become 投资理财.
  const sel = () => vm.runInContext("incGroupSelected", context);
  const grouped = context.incGroupTotals(new Map(Object.entries({
    "工资收入": 1000, "年终奖(含13薪)": 500, "出差补贴": 20, "理财收益": 30,
    "股票投资收入": 49.9, "闲鱼卖出": 5, "育儿补贴": 7, "自定义X": 1.5,
  })));
  assert.deepEqual(Array.from(grouped, (g) => g.name), ["工作收入", "投资理财", "育儿补贴", "其他", "自定义X"]);
  const byName = Object.fromEntries(Array.from(grouped, (g) => [g.name, g]));
  assert.equal(byName["工作收入"].val, 1520);
  assert.deepEqual(Array.from(byName["工作收入"].slices, (s) => s.name), ["工资收入", "年终奖(含13薪)", "出差补贴"]);
  assert.equal(byName["投资理财"].val, 79.9);
  assert.equal(byName["其他"].val, 5);
  assert.equal(byName["育儿补贴"].val, 7, "unlisted categories stay as their own group");
  assert.equal(byName["自定义X"].val, 1.5);

  context.incRenderChart();
  assert.equal(els.incChartTotal.textContent, "—", "do not show a mismatched total before stock loads");
  let downloads = 0;
  Object.assign(context, {
    incLoad: async () => {}, getToken: async () => "test-token",
    stkResolveFolder: async () => {}, stkReadETag: async () => "live",
    idbGet: async () => ({ etag: "stale", records: [] }),
    stkReadJson: async () => { downloads++; return { exists: true, etag: "live", data: { records } }; },
    idbSet: () => {}, STOCK_RECORDS_FILE: "stock-records.json",
    setStatus: (message) => { context.status = message; },
    incFillFilterSelects: () => {}, incRenderTable: () => {},
  });
  await context.incLoadChart();
  assert.equal(downloads, 1, "opening income first loads latest stock records");
  assert.equal(context.incChartStockReady, true);
  assert.equal(els.incChartTotal.textContent, "1426");
  // List rows share the chart basis: stored stock income is ignored and replaced
  // by the live stock realized rows (including unmapped accounts).
  {
    const listRows = context.incListRows(true);
    const rowTotal = listRows.reduce((s, r) => s + (Number(r.netAmount) || 0), 0);
    const chartTotal = context.incChartRows().reduce((s, r) => s + (Number(r.netAmount) || 0), 0);
    assert.equal(context.round2(rowTotal), context.round2(chartTotal), "list and chart totals match");
    assert.ok(!listRows.some((r) => r.id === "manual-stock" || r.id === "obsolete-stock"),
      "manual/obsolete stored stock income rows are excluded from the list");
    const synced = listRows.find((r) => r.title === "股票投资收入" && r.generated === true);
    assert.ok(synced, "live stock rows are generated/read-only in the list");
    assert.ok(context.stkIsGeneratedIncome(synced));
    assert.ok(synced.note.includes("已实现收益"));
  }
  assert.equal(context.monthCat[0].get("股票投资收入"), -99.9);
  assert.equal(context.monthCat[2].get("股票投资收入"), 200.12);
  assert.equal(context.monthCat[3].get("股票投资收入"), 300.23);
  assert.equal(context.monthCat[4].get("股票投资收入"), 25.34);
  assert.deepEqual(els.incChartYear.children.map((o) => o.value), ["2026", "2025"]);
  for (const year of ["2025", "2026"]) {
    context.incChartYearVal = year;
    context.incRenderChart();
    const expected = context.stkRealizedByYearAccount().yearTotals.get(year);
    const legend = els.incCatLegend.children.find((el) => el.innerHTML.includes("股票投资收入"));
    assert.ok(legend.innerHTML.includes(expected.toFixed(2)), "stock category matches stock page to cents");
    assert.equal(context.round2(context.monthCat.reduce((sum, m) => sum + (m.get("股票投资收入") || 0), 0)), expected);
  }
  // Existing chart updates on income renders, stock edits/deletes and rollback.
  const original = context.stockRecords.slice();
  context.incChartYearVal = "2026";
  context.incFillFilterSelects = () => {};
  context.incRenderTable = () => {};
  context.stockRecords = records.filter((r) => r.id !== "dividend");
  context.incRender();
  assert.equal(els.incChartTotal.textContent, "1400");
  context.stockRecords = context.stockRecords.map((r) => r.id === "close" ? { ...r, total: 1000.23 } : r);
  context.incRender();
  assert.equal(els.incChartTotal.textContent, "1500");
  context.stockRecords = original;
  context.incRender();
  assert.equal(els.incChartTotal.textContent, "1426");
  context.idbGet = async () => ({ etag: "live", records: original });
  await context.incLoadChart();
  assert.equal(downloads, 1, "validated cache avoids another download");
  context.stkReadETag = async () => { throw new Error("offline"); };
  await context.incLoadChart();
  assert.equal(els.incChartTotal.textContent, "—");
  assert.match(context.status, /offline/);
  context.stockRecords = [];
  context.incomeRecords = [];
  context.incChartStockReady = true;
  context.incRenderChart();
  assert.equal(els.incChartTotal.textContent, "0");
  assert.equal(els.incChartEmpty.classes.has("hidden"), false);
  assert.match(app, /function stkRender\(\) \{\s*if \(incomeLoaded && incTab === "chart"\) incRenderChart\(\);/,
    "stock edits refresh the income chart");

  // Negative group: excluded from pie slices, noted below the pie, still in legend.
  context.incChartStockReady = true;
  context.incChartYearVal = "2026";
  context.incomeRecords = [
    { id: "salary", title: "工资收入", date: "2026-01-01", netAmount: 1000 },
    { id: "bonus", title: "项目奖金收入", date: "2026-02-01", netAmount: 500 },
    { id: "invest", title: "理财收益", date: "2026-03-01", netAmount: 320 },
    { id: "refund", title: "看病报销", date: "2026-05-01", netAmount: -30 },
    { id: "xianyu", title: "闲鱼卖出", date: "2026-05-15", netAmount: 5 },
  ];
  context.stockRecords = [
    trade("loss-buy", "2026-03-20", -100, -1000),
    trade("loss-sell", "2026-04-01", 100, 800),
  ];
  // 工作收入 1500, 投资理财 320-200=120 (positive), 其他 5-30=-25 (negative).
  context.incRenderChart();
  {
    const bg = els.incGroupPie.style.background;
    assert.ok(bg.startsWith("conic-gradient("), "pie rendered from positive groups");
    const stops = bg.slice("conic-gradient(".length, -1).split(",");
    assert.equal(stops.length, 2, "negative 其他 group is not a pie slice");
    assert.match(stops[0], / 0% 92\.59\d*%$/, "工作收入 covers 1500 of the positive 1620 total");
    assert.match(stops[1], / 92\.59\d*% 100%$/, "投资理财 covers the remaining 120");
    assert.equal(els.incGroupNegNote.classes.has("hidden"), false);
    assert.match(els.incGroupNegNote.textContent, /其他 -25\.00/);
    assert.match(els.incGroupNegNote.textContent, /负值不参与饼图占比/);
    const negRow = els.incGroupLegend.children.find((r) => r.dataset.group === "其他");
    assert.ok(negRow, "negative group stays in legend");
    assert.ok(negRow.classes.has("neg"));
    assert.match(negRow.innerHTML, /-25\.00（负值）/);
    assert.ok(!/%\)/.test(negRow.innerHTML), "negative group shows no pie share");
    // Default selection = largest group 工作收入; details list its sub-categories.
    assert.equal(sel(), "工作收入");
    assert.ok(els.incGroupDetails.children[0].innerHTML.includes("工作收入"));
    assert.ok(els.incGroupDetails.children[0].innerHTML.includes("1500.00"));
    const table = els.incGroupDetails.children[1].children[0];
    const rows = table.children[1].children;
    assert.equal(rows.length, 3, "two sub-categories plus a 总计 row in 工作收入");
    assert.ok(rows[0].innerHTML.includes("工资收入") && rows[0].innerHTML.includes("1000.00"));
    assert.ok(rows[1].innerHTML.includes("项目奖金收入") && rows[1].innerHTML.includes("500.00"));
    assert.ok(rows[2].innerHTML.includes("总计") && rows[2].innerHTML.includes("1500.00") && rows[2].innerHTML.includes("100.0%"));
    assert.ok(rows[2].classes.has("inc-group-detail-total"));
    // Group legend ends with a 总计 row equal to the sum of all groups.
    const legendTotal = els.incGroupLegend.children[els.incGroupLegend.children.length - 1];
    assert.ok(legendTotal.classes.has("inc-group-total"));
    assert.ok(legendTotal.innerHTML.includes("总计") && legendTotal.innerHTML.includes("1595.00"), legendTotal.innerHTML);
    // Clicking 投资理财 selects it and shows its two sub-categories (含负的股票).
    const invRow = els.incGroupLegend.children.find((r) => r.dataset.group === "投资理财");
    invRow.onclick();
    assert.equal(sel(), "投资理财");
    const invRows = els.incGroupDetails.children[1].children[0].children[1].children;
    assert.equal(invRows.length, 3, "two sub-categories plus 总计");
    assert.ok(invRows.some((r) => r.innerHTML.includes("理财收益") && r.innerHTML.includes("320.00")));
    assert.ok(invRows.some((r) => r.innerHTML.includes("股票投资收入") && r.innerHTML.includes("-200.00")));
    assert.ok(invRows[2].innerHTML.includes("总计") && invRows[2].innerHTML.includes("120.00"));
    // Negative sub-category still listed with its negative amount.
    const negDetail = els.incGroupLegend.children.find((r) => r.dataset.group === "其他");
    negDetail.onclick();
    const otherRows = els.incGroupDetails.children[1].children[0].children[1].children;
    assert.ok(otherRows.some((r) => r.innerHTML.includes("看病报销") && r.innerHTML.includes("-30.00")));
    assert.ok(otherRows.some((r) => r.innerHTML.includes("闲鱼卖出") && r.innerHTML.includes("5.00")));
    assert.ok(otherRows[otherRows.length - 1].innerHTML.includes("总计") && otherRows[otherRows.length - 1].innerHTML.includes("-25.00"));
    // Monthly stacked chart: after 12 month columns a 合计 column with the year total.
    const monthCols = els.incMonthBars.children;
    assert.equal(monthCols.length, 13);
    assert.ok(monthCols[12].classes.has("mb-total"));
    assert.match(monthCols[12].innerHTML, /总计|合计/);
    assert.ok(monthCols[12].innerHTML.includes("合计"), monthCols[12].innerHTML);
    // The 合计 column no longer prints the amount above the bar.
    assert.ok(monthCols[12].innerHTML.includes('<div class="mb-val mb-total-val"></div>'));
    assert.ok(!monthCols[12].innerHTML.includes("1595"), "合计 column hides the amount");
    assert.ok(monthCols[12].innerHTML.includes("mb-total-fill"));
    // Default hint below the chart is visible until a month is clicked.
    assert.equal(els.incMonthHint.classes.has("hidden"), false);
    assert.match(html, /id="incMonthHint"[^>]*>点击柱子可以显示该月收入明细。</);
    assert.ok(html.indexOf('id="incMonthHint"') < html.indexOf('id="incMonthDetails"'),
      "hint sits above the detail list");
    // Mixed-sign year: positives use 85% of the track above a 15% zero axis
    // (independent of how big the negative amounts are), so bars never float.
    assert.ok(monthCols[0].innerHTML.includes("bottom:15%"), "zero axis fixed at 15% for mixed-sign years");
    assert.ok(monthCols[0].innerHTML.includes("bottom:15%;height:85%"),
      "positive bars fill the 85% band above the zero axis");
    assert.ok(monthCols[3].innerHTML.includes("height:15%"),
      "largest negative month uses the 15% band below the zero axis");
    assert.ok(monthCols[12].innerHTML.includes("mb-total-fill"),
      "total column shares the zero axis in a mixed-sign year");

    // Month bars are clickable: clicking 1月 shows only category totals below the chart.
    assert.equal(monthCols[0].dataset.month, "0");
    assert.equal(monthCols[12].dataset.month, undefined, "合计 column is not a month");
    assert.equal(els.incMonthDetails.classes.has("hidden"), true);
    monthCols[0].onclick();
    assert.equal(els.incMonthDetails.classes.has("hidden"), false);
    assert.equal(els.incMonthHint.classes.has("hidden"), true, "hint hides while details show");
    assert.ok(els.incMonthDetails.children[0].innerHTML.includes("2026年1月 收入分类"));
    {
      const rows = els.incMonthDetails.children[1].children[0].children[1].children;
      // 1月: 工资收入 1000 only.
      assert.equal(rows.length, 2, "one category plus 合计");
      assert.ok(rows[0].innerHTML.includes("工资收入") && rows[0].innerHTML.includes("1000.00"));
      assert.ok(rows[1].classes.has("inc-month-detail-total"));
      assert.ok(rows[1].innerHTML.includes("合计") && rows[1].innerHTML.includes("1000.00"));
    }
    assert.ok(monthCols[0].classes.has("mb-active"));
    assert.equal(monthCols[0].attrs["aria-expanded"], "true");
    // Clicking the same month collapses; clicking another month switches.
    monthCols[0].onclick();
    assert.equal(els.incMonthDetails.classes.has("hidden"), true);
    assert.equal(els.incMonthHint.classes.has("hidden"), false, "hint returns after collapsing");
    assert.ok(!monthCols[0].classes.has("mb-active"));
    monthCols[1].onclick();
    assert.equal(els.incMonthDetails.classes.has("hidden"), false);
    assert.ok(els.incMonthDetails.children[0].innerHTML.includes("2026年2月 收入分类"));
    assert.ok(els.incMonthDetails.children[1].children[0].children[1].children[0].innerHTML.includes("项目奖金收入"));
    monthCols[2].onclick();
    assert.ok(els.incMonthDetails.children[0].innerHTML.includes("2026年3月 收入分类"));
    // 5月 mixes 闲鱼卖出 5 and 看病报销 -30: negative value listed and marked red.
    monthCols[4].onclick();
    {
      const rows = els.incMonthDetails.children[1].children[0].children[1].children;
      assert.equal(rows.length, 3, "two categories plus 合计");
      assert.ok(rows[0].innerHTML.includes("闲鱼卖出") && rows[0].innerHTML.includes("5.00"));
      assert.ok(rows[1].innerHTML.includes("看病报销") && rows[1].innerHTML.includes("-30.00") &&
        rows[1].innerHTML.includes("inc-month-neg"));
      assert.ok(rows[2].classes.has("inc-month-detail-total"));
      assert.ok(rows[2].innerHTML.includes("合计") && rows[2].innerHTML.includes("-25.00"));
    }
    // Huge loss (5000) must not lift the positive bars into mid-air.
    const mixedStockRecords = context.stockRecords.slice();
    context.stockRecords = [
      trade("loss-buy", "2025-12-20", -100, -10000),
      trade("loss-sell", "2026-01-01", 100, 5000),
    ];
    context.incRenderChart();
    assert.ok(els.incMonthBars.children[0].innerHTML.includes("bottom:15%;height:85%"),
      "positive bars stay on the low zero axis regardless of loss size");
    context.stockRecords = mixedStockRecords;
    context.incRenderChart();
    // Positive-only year: bars start from the bottom (no 50% zero axis), and the
    // 合计 column fills the whole track just like the months share the bottom axis.
    context.incomeRecords = [
      { id: "only", title: "工资收入", date: "2026-07-01", netAmount: 700 },
    ];
    context.stockRecords = [];
    context.incRenderChart();
    {
      const cols = els.incMonthBars.children;
      assert.ok(cols[6].innerHTML.includes("bottom:0%;height:100%"), cols[6].innerHTML);
      assert.ok(!cols[6].innerHTML.includes("stk-zero"), "no 50% zero axis for positive-only year");
      assert.ok(cols[12].innerHTML.includes('<div class="mb-val mb-total-val"></div>'));
      assert.ok(cols[12].innerHTML.includes("mb-total-fill")
        && cols[12].innerHTML.includes('class="mb-total-fill"')
        && !cols[12].innerHTML.includes("stk-zero"));
    }
    context.incomeRecords = [
      { id: "salary", title: "工资收入", date: "2026-01-01", netAmount: 1000 },
      { id: "bonus", title: "项目奖金收入", date: "2026-02-01", netAmount: 500 },
      { id: "invest", title: "理财收益", date: "2026-03-01", netAmount: 320 },
      { id: "refund", title: "看病报销", date: "2026-05-01", netAmount: -30 },
      { id: "xianyu", title: "闲鱼卖出", date: "2026-05-15", netAmount: 5 },
    ];
    context.stockRecords = [
      trade("loss-buy", "2026-03-20", -100, -1000),
      trade("loss-sell", "2026-04-01", 100, 800),
    ];
    context.incRenderChart();
    const monthCols2 = els.incMonthBars.children;
    // Clicking the selected group again collapses the details.
    const otherRow = els.incGroupLegend.children.find((r) => r.dataset.group === "其他");
    // Selected month details persist across a re-render of the same year.
    const monthCols3 = els.incMonthBars.children;
    monthCols3[0].onclick();
    assert.equal(els.incMonthDetails.classes.has("hidden"), false);
    context.incRenderChart();
    assert.equal(els.incMonthDetails.classes.has("hidden"), false);
    assert.ok(els.incMonthDetails.children[0].innerHTML.includes("2026年1月 收入分类"));
    // Switching the year clears the selected month.
    context.incomeRecords.push({ id: "old", title: "工资收入", date: "2025-06-01", netAmount: 800 });
    context.incChartYearVal = "2025";
    context.incRenderChart();
    assert.equal(vm.runInContext("incChartYearVal", context), "2025");
    assert.equal(els.incMonthDetails.classes.has("hidden"), true);
    assert.equal(els.incMonthHint.classes.has("hidden"), false, "hint shows again after switching year");
    context.incChartYearVal = "2026";
    context.incRenderChart();
    els.incGroupLegend.children.find((r) => r.dataset.group === "其他").onclick();
    els.incGroupLegend.children.find((r) => r.dataset.group === "其他").onclick();
    assert.equal(sel(), null);
    assert.equal(els.incGroupDetails.classes.has("hidden"), true);
  }
  // Chart header: three extra totals (gross basis, housing fund, income tax) and
  // the year selector sits inline with the title (no 「年度：」 label).
  {
    context.incChartStockReady = true;
    context.incChartYearVal = "2026";
    context.incomeRecords = [
      { id: "salary", title: "工资收入", date: "2026-01-01", grossTotal: 20000, netAmount: 15000,
        socialSecurity: 1500, housingFund: 1200, incomeTax: 800 },
      { id: "bonus", title: "项目奖金收入", date: "2026-02-01", grossTotal: 8000, netAmount: 6400,
        socialSecurity: 700, housingFund: 400, incomeTax: 900 },
    ];
    context.stockRecords = [
      trade("buy-hf", "2026-03-01", -100, -1000),
      trade("sell-hf", "2026-04-01", 100, 1250),
    ];
    context.incRenderChart();
    // All header totals are whole numbers (no decimals).
    // 税后: 15000 + 6400 + 250 = 21650
    assert.equal(els.incChartTotal.textContent, "21650");
    // 税前口径: 20000 + 8000 + 股票税后 250 = 28250
    assert.equal(els.incChartGrossTotal.textContent, "28250");
    assert.equal(els.incChartHousingFund.textContent, "1600");
    assert.equal(els.incChartSocialSecurity.textContent, "2200");
    assert.equal(els.incChartIncomeTax.textContent, "1700");
    // Stock not ready -> all five totals show a placeholder.
    context.incChartStockReady = false;
    context.incRenderChart();
    for (const key of ["incChartTotal", "incChartGrossTotal", "incChartHousingFund",
      "incChartSocialSecurity", "incChartIncomeTax"]) {
      assert.equal(els[key].textContent, "—", key);
    }
  }
  // CSV mirror of income-records.json: list basis (live stock rows included),
  // 15-column header, BOM, Excel-safe quoting.
  {
    const csv = context.incBuildCsv();
    assert.equal(csv.charCodeAt(0), 0xFEFF, "CSV starts with UTF-8 BOM");
    const lines = csv.slice(1).split("\r\n").filter(Boolean);
    assert.equal(lines[0],
      "日期,分类,收款人,基本工资,加班费,奖金,其他收入,税前总收入,社保,公积金,个税,实际收入,备注,记录人,修改时间");
    assert.equal(lines.length, 1 + context.incListRows(true).length, "one line per list row");
    assert.ok(lines.some((l) => l.includes("股票投资收入")), "live stock income included");
    assert.equal(context.incCsvCell('a,b"c\nd'), '"a,b""c\nd"');
    assert.equal(context.incCsvCell(null), "");
  }
  // Spending settings page documents the annual summary (content + run logic + manual run).
  {
    const settingsHtml = html.slice(html.indexOf('id="tabSettings"'), html.indexOf('id="spendingApp"', html.indexOf('id="tabSettings"')));
    assert.ok(settingsHtml.includes("年度总结：内容与运行逻辑"));
    for (const needle of ["1 月 10 日", "annual-summary-event", "Annual Family Summary", "Run workflow",
      "ONEDRIVE_CLIENT_ID", "DEEPSEEK_API_KEY", "包含内容", "运行逻辑", "手动操作"]) {
      assert.ok(settingsHtml.includes(needle), needle);
    }
    const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");
    assert.match(css, /#incTabChart \.chart-title \{[^}]*position: sticky;/);
    assert.match(css, /#incTabChart \.chart-title \{[^}]*background: var\(--card\);/);
    assert.match(css, /#incomeApp > \.tabs \{[^}]*top: calc\(var\(--topbar-height/);
    // Spending tabs stick below the top bar + mode bar (same as income tabs),
    // and the spending list controls stay pinned just below the spending tabs.
    assert.match(css, /#spendingApp > \.tabs \{[^}]*top: calc\(var\(--topbar-height[^}]*--modebar-height/);
    assert.match(css, /#spendingApp > \.tabs \{[^}]*z-index: 1000/);
    assert.match(css, /#spendingApp #tabList \.list-controls \{[^}]*top: calc\(var\(--topbar-height[^}]*--modebar-height[^}]*--spending-tabs-height/);
    assert.ok(app.includes('setProperty("--spending-tabs-height"'), "spending tabs height is synced");
    assert.ok(!css.includes("#blogApp > .tabs {\n  top: calc(var(--topbar-height, 57px) + var(--modebar-height, 52px) + var(--spending-tabs-height"),
      "spending rule does not affect other modules");
  }
  // Labels: chart total is 税后合计, list summary is 税后合计.
  assert.ok(html.includes('<div class="chart-total-label">税后合计</div>'));
  assert.ok(!html.includes("实际收入合计"));
  assert.match(app, /税后合计 \$\{fmtAmount\(sum\)\}/);
  // Income chart section titles all use .chart-cell-title directly (no extra head wrapper).
  assert.ok(app.length > 0);
  const incChartHtml = html.slice(html.indexOf('id="incTabChart"'), html.indexOf('id="incTabSettings"'));
  assert.equal((incChartHtml.match(/class="chart-cell-title"/g) || []).length, 3,
    "three section titles in the income chart tab");
  assert.ok(!incChartHtml.includes('class="chart-cell-head"'),
    "no head wrapper around the 各月收入 title");
  // Header labels + year selector inside the title block, no 「年度：」 text.
  for (const label of ["税后合计", "税前合计（股票按税后计）", "个人缴纳公积金总额",
    "社保缴纳合计", "个税缴纳总额"]) {
    assert.ok(incChartHtml.includes(`>${label}<`), label);
  }
  assert.ok(!incChartHtml.includes("年度："), "no 年度: label");
  {
    const titleBlock = incChartHtml.slice(incChartHtml.indexOf('class="chart-title"'),
      incChartHtml.indexOf('id="incChartTotals"'));
    assert.ok(titleBlock.includes('id="incChartYear"'), "year selector inside the title block");
    assert.ok(!titleBlock.includes('class="chart-total-box"'), "totals are not inside the title row");
    const totalsBlock = incChartHtml.slice(incChartHtml.indexOf('id="incChartTotals"'),
      incChartHtml.indexOf('class="chart-cell"'));
    assert.equal((totalsBlock.match(/class="chart-total-box"/g) || []).length, 5,
      "five totals in the totals row");
    assert.ok(totalsBlock.indexOf("incChartHousingFund") < totalsBlock.indexOf("incChartSocialSecurity"));
    assert.ok(totalsBlock.indexOf("incChartSocialSecurity") < totalsBlock.indexOf("incChartIncomeTax"),
      "个税 after 社保");
  }
  console.log("income/stock chart parity, loading, dates, precision and refresh tests passed");
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
