// Verifies virtual stock sub-accounts: ledger balance (in - out + adjust),
// tagged-trade holdings cost / realized P&L, normalization, form dropdown
// filtering and the holdings/settings markup. Sub-accounts never alter real
// account records, holdings or income attribution.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const StockRealization = require("../public/stock-realization.js");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

function sourceOf(name) {
  const match = app.match(new RegExp(`^(?:async )?function ${name}\\([^]*?^}`, "m"));
  assert.ok(match, "missing function " + name);
  return match[0];
}

class El {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.classes = new Set();
    this.classList = {
      add: (...cs) => cs.forEach((c) => this.classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this.classes.delete(c)),
      contains: (c) => this.classes.has(c),
      toggle: (c, on) => { if (on) this.classes.add(c); else this.classes.delete(c); },
    };
    this.style = {}; this.dataset = {};
  }
  set innerHTML(v) { this.children = []; this._markup = v; }
  get innerHTML() { return this._markup || ""; }
  appendChild(c) { this.children.push(c); return c; }
}

const els = {
  stkSubAccount: new El("select"),
  stkSubField: new El("div"),
  stkAccount: { value: "88主账户" },
  stkSubAccountsList: new El("div"),
  stkSubAccountsEmpty: new El("p"),
};
const context = vm.createContext({
  els,
  document: { createElement: (tag) => new El(tag) },
  StockRealization,
  stockRecords: [],
  stkSubData: { accounts: [], entries: [] },
  round2: (n) => Math.round((Number(n) || 0) * 100) / 100,
  fmtAmount: (n) => Number(n).toFixed(2),
  fmtInt: (n) => String(Math.round(Number(n) || 0)),
  escapeHtml: (v) => String(v),
  stkRealizedRows: () => [],
});
for (const n of ["stkNormSubAccounts", "stkSubAccountById", "stkSubLedger", "stkSubTradeStats",
  "stkSubAvailable", "stkSubBuyShortfall",
  "stkSubRenderSelect", "stkSubRebuildSelect", "stkSubAccountLabel"]) {
  vm.runInContext(sourceOf(n), context);
}

// Normalize: drops orphan entries, defaults type to in, rounds amount.
const norm = context.stkNormSubAccounts({
  accounts: [{ id: "a1", name: "父母养老", parentAccount: "88主账户", note: "" }],
  entries: [
    { id: "e1", subAccountId: "a1", date: "2026-01-01", type: "in", amount: 100000 },
    { id: "e2", subAccountId: "a1", date: "2026-02-01", type: "out", amount: 20000.555 },
    { id: "e3", subAccountId: "a1", date: "2026-03-01", type: "adjust", amount: -500.2 },
    { id: "e4", subAccountId: "ghost", date: "2026-03-01", type: "in", amount: 999 },
    { id: "e5", subAccountId: "a1", date: "2026-04-01", type: "weird", amount: 12.345 },
  ],
});
assert.equal(norm.accounts.length, 1);
assert.equal(norm.entries.length, 4, "orphan entry dropped");
assert.equal(norm.entries.find((e) => e.id === "e5").type, "in", "unknown type defaults to in");
assert.equal(norm.entries.find((e) => e.id === "e2").amount, 20000.56, "amount rounded to 2 decimals");

// Ledger: balance = in - out + adjust.
context.stkSubData = norm;
let led = context.stkSubLedger("a1");
assert.equal(led.in, 100012.35);
assert.equal(led.out, 20000.56);
assert.equal(led.adjust, -500.2);
assert.equal(led.balance, 79511.59);
assert.equal(context.stkSubAccountLabel("a1"), "父母养老");
assert.equal(context.stkSubAccountLabel("missing"), "");

// Tagged trades: holdings cost uses the same moving-average model, realized P&L
// only counts tagged records; untagged real records keep their own stats.
context.stockRecords = [
  { id: "b1", code: "000001测试", account: "88主账户", date: "2025-01-01", shares: -100, price: 10, amount: -1000, total: -1000, subAccountId: "a1" },
  { id: "s1", code: "000001测试", account: "88主账户", date: "2025-06-01", shares: 40, price: 12, amount: 480, total: 480, subAccountId: "a1", realizationVersion: 2, tradeOrder: 1 },
  { id: "b2", code: "000002其他", account: "88主账户", date: "2025-02-01", shares: -200, price: 5, amount: -1000, total: -1000 },
  { id: "s2", code: "000002其他", account: "88主账户", date: "2025-07-01", shares: 200, price: 6, amount: 1200, total: 1200, realizationVersion: 2, tradeOrder: 2 },
];
context.stkRealizedRows = (records) => records.filter((r) => r.id === "s1").map(() => ({ pnl: 80 }));
const stats = context.stkSubTradeStats("a1");
assert.equal(stats.trades, 2, "only tagged trades counted");
assert.equal(stats.cost, 600, "remaining 60 shares * 10 average cost");
assert.equal(stats.pnl, 80, "realized P&L sums stkRealizedRows of tagged records only");
assert.equal(stats.untagged, 0, "all trades of that stock/account are tagged");
assert.equal(stats.sells, 1, "one sell/dividend record counted");

// A same-stock untagged trade makes the tagged-only view incomplete (hint).
context.stockRecords.push(
  { id: "b3", code: "000001测试", account: "88主账户", date: "2025-03-01", shares: -10, price: 9, amount: -90, total: -90 });
const partial = context.stkSubTradeStats("a1");
assert.equal(partial.untagged, 1, "untagged same-stock record reported");
assert.equal(partial.trades, 2, "tagged trades still counted separately");

// Sell with zero realized P&L (e.g. missing tagged buys) is flagged.
context.stockRecords = context.stockRecords.filter((r) => r.id !== "b3");
const zeroCtxStats = (() => {
  const saved = context.stkRealizedRows;
  context.stkRealizedRows = () => [];
  const s = context.stkSubTradeStats("a1");
  context.stkRealizedRows = saved;
  return s;
})();
assert.equal(zeroCtxStats.pnl, 0);
assert.equal(zeroCtxStats.sells, 1, "zero P&L with sells triggers the hint");

// Real holdings are unchanged by the tag: untagged records still contribute.
const allHoldings = StockRealization.deriveHoldings(context.stockRecords);
const acctCost = allHoldings.filter((h) => h.account === "88主账户").reduce((s, h) => s + h.costBasis, 0);
assert.equal(acctCost, 600, "real account cost includes tagged + untagged positions");

// Dropdown only lists sub-accounts of the currently selected real account.
els.stkAccount.value = "88主账户";
context.stkSubData = {
  accounts: [
    { id: "a1", name: "父母养老", parentAccount: "88主账户" },
    { id: "a2", name: "教育金", parentAccount: "15教育账户" },
  ],
  entries: [],
};
context.stkSubRenderSelect("", "88主账户");
assert.deepEqual([...els.stkSubAccount.children].map((o) => o.textContent), ["不划分（仅计入真实账户）", "父母养老"]);
assert.equal(els.stkSubField.classList.contains("hidden"), false);
context.stkSubRenderSelect("a1", "88主账户");
assert.equal(els.stkSubAccount.value, "a1", "edit preselects the tagged sub-account");
context.stkSubRenderSelect("a2", "88主账户");
assert.equal(els.stkSubAccount.value, "", "sub-account of another account is not selectable");
context.stkSubRenderSelect("", "不存在账户");
assert.equal(els.stkSubField.classList.contains("hidden"), true, "no sub-accounts hides the field");

// Available amount = ledger balance - tagged holdings cost.
context.stkSubData = {
  accounts: [{ id: "a1", name: "父母养老", parentAccount: "88主账户" }],
  entries: [
    { id: "e1", subAccountId: "a1", date: "2026-01-01", type: "in", amount: 1000 },
    { id: "e2", subAccountId: "a1", date: "2026-02-01", type: "out", amount: 100 },
  ],
};
// After the tagged-trade section above, context.stockRecords has b1 (-100 @10) + s1 (40 @12) tagged = 600 cost.
let avail = context.stkSubAvailable("a1");
assert.equal(avail.balance, 900);
assert.equal(avail.cost, 600);
assert.equal(avail.available, 300);

// A buy costing 400 exceeds available 300 -> blocked with shortfall 100.
const buyShort = { id: "nb", code: "000003测试", account: "88主账户", date: "2026-03-01",
  shares: -20, price: 19, total: -400, subAccountId: "a1" };
let short = context.stkSubBuyShortfall(context.stockRecords, buyShort, false);
assert.ok(short, "insufficient buy is rejected");
assert.equal(short.available, 300);
assert.equal(short.need, 400);
assert.equal(short.short, 100);
assert.equal(short.sub.name, "父母养老");

// A buy costing exactly 300 is allowed.
const buyOk = { id: "nb2", code: "000003测试", account: "88主账户", date: "2026-03-01",
  shares: -20, price: 15, total: -300, subAccountId: "a1" };
assert.equal(context.stkSubBuyShortfall(context.stockRecords, buyOk, false), null);

// Untagged (no sub-account) buys are never checked; sells/dividends are never checked.
assert.equal(context.stkSubBuyShortfall(context.stockRecords,
  { id: "nb3", shares: -100, total: -99999, subAccountId: "" }, false), null);
assert.equal(context.stkSubBuyShortfall(context.stockRecords,
  { id: "ns", shares: 10, total: 500, subAccountId: "a1" }, false), null);
assert.equal(context.stkSubBuyShortfall(context.stockRecords,
  { id: "nd", shares: 0, total: 50, subAccountId: "a1" }, false), null);

// Editing an existing buy excludes that record's own cost from the check.
const ctx2 = context.stockRecords.slice();
ctx2.push({ id: "eb", code: "000004测试", account: "88主账户", date: "2026-04-01",
  shares: -10, price: 25, total: -250, subAccountId: "a1" });
// Its own cost (250) is excluded: available stays 300 and its 260 edit fits.
const editRec = ctx2[ctx2.length - 1];
assert.equal(context.stkSubBuyShortfall(ctx2, Object.assign({}, editRec, { total: -260 }), true), null);
// Editing it to 350 exceeds 300.
const editShort = context.stkSubBuyShortfall(ctx2, Object.assign({}, editRec, { total: -350 }), true);
assert.ok(editShort);
assert.equal(editShort.short, 50);

// Sub-account section lives in the settings tab, not the holdings tab.
const holdStart = html.indexOf('id="stkTabHoldings"');
const setStart = html.indexOf('id="stkTabSettings"');
const subStart = html.indexOf('id="stkSubAccountsSection"');
assert.ok(holdStart > 0 && setStart > holdStart && subStart > setStart,
  "sub-account section is inside settings, after holdings");
assert.ok(!app.includes('if (stkTab === "holdings") { stkRenderHoldings(); stkRenderSubAccounts(); }'));
assert.ok(app.includes('if (stkTab === "settings") stkRenderSubAccounts();'));
assert.ok(app.includes('if (name === "settings") { stkRenderHidden(); stkRenderFees(); stkRenderSubAccounts(); }'));
assert.ok(html.includes("可用金额"));
assert.ok(app.includes("还差"));

// Markup wiring.
assert.ok(html.includes('id="stkSubField"'));
assert.ok(html.includes('id="stkSubForm"'));
assert.ok(html.includes('id="stkSubFormName"'));
assert.ok(html.includes('id="stkSubFormParent"'));
assert.ok(html.includes('id="stkSubFormNote"'));
assert.ok(html.includes('id="stkSubFormSave"'));
assert.ok(html.includes('id="stkSubFormCancel"'));
assert.ok(html.includes('<select id="stkSubFormParent" required></select>'));
assert.ok(app.includes("function stkSubFillParentSelect("));
assert.ok(app.includes('ph.textContent = "请选择主账户"'));
assert.ok(app.includes('els.stkSubForm.addEventListener("submit", stkSubSaveForm)'));
assert.ok(!app.includes('prompt("新虚拟子账户名称'));
assert.ok(!app.includes('prompt("所属真实账户（"'));
assert.ok(css.includes(".stk-sub-form"));
assert.ok(html.includes('id="stkSubAccount"'));
assert.ok(html.includes('id="stkSubAccountsSection"'));
assert.ok(html.includes('id="stkSubAccountsList"'));
assert.ok(html.includes('id="stkSubAddBtn"'));
assert.ok(html.includes("<th>子账户</th>"));
assert.ok(html.includes("虚拟子账户说明"));
assert.ok(html.includes("stock-subaccounts.json"));
assert.ok(app.includes('const STOCK_SUBACCOUNTS_FILE = "stock-subaccounts.json"'));
assert.ok(app.includes('subAccountId: (els.stkSubAccount && els.stkSubAccount.value) || ""'));
assert.ok(app.includes('"虚拟子账户"'));
assert.ok(css.includes(".stk-subaccounts-list"));
assert.ok(css.includes(".stk-sub-ledger-table"));
assert.ok(css.includes(".stk-sub-hint"));
assert.ok(css.includes(".stk-sub-batch-btn"));
assert.ok(app.includes("async function stkSubMarkGroup("), "batch helper stays for legacy use");
// Holdings page no longer shows the "标记子账户" button.
assert.ok(!app.includes('batch.textContent = "标记子账户"'));
assert.ok(!html.includes("标记子账户"));
// Settings sub-account block is a collapsible <details>, collapsed by default.
assert.ok(html.includes('<details id="stkSubAccountsSection"'));
assert.ok(!/<details id="stkSubAccountsSection"[^>]*\bopen\b/.test(html), "default collapsed");
assert.ok(html.includes('class="stk-subaccounts-summary"'));
assert.ok(html.includes('class="stk-subaccounts-body"'));
assert.ok(css.includes("details[open] > .stk-subaccounts-summary::before"));
// Commission/rate settings use the same collapsed details pattern.
assert.ok(html.includes('<details class="cat-manager stk-fee-guide">'));
assert.ok(!/<details class="cat-manager stk-fee-guide"[^>]*\bopen\b/.test(html), "fees default collapsed");
assert.ok(html.includes('<summary class="stk-subaccounts-summary"><h3>佣金 / 费率设置</h3></summary>'));
assert.ok(css.includes("details.stk-fee-guide"));
console.log("stock sub-account tests passed");
