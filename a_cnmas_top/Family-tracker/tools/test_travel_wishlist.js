const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

for (const id of [
  "travelTabWishBtn", "travelTabWish", "travelTabWishEdit", "travelWishNewBtn",
  "travelWishSearch", "travelWishStatusFilter", "travelWishList", "travelWishEditId",
  "travelWishTitleInput", "travelWishPriorityInput", "travelWishStatusInput",
  "travelWishTargetInput", "travelWishNoteInput", "travelWishPeopleBox",
  "travelWishPeopleExtra", "travelWishSaveBtn", "travelWishCancelBtn",
]) {
  assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
}

assert.match(app, /let travelWishlist = \[\]/);
assert.match(app, /JSON\.stringify\(\{ records: travelRecords, wishlist: travelWishlist, customPeople: travelCustomPeople \}\)/);
assert.match(app, /const wishById = \{\}/);
assert.match(app, /travelConvertWishlistId/);
assert.match(app, /if \(tab === "list" \|\| tab === "wish"\) travelConvertWishlistId = ""/);
assert.match(app, /status: "done"/);
assert.match(app, /travelRecordId: rec\.id/);
assert.match(css, /\.travel-wish-list/);
assert.match(css, /\.travel-wish-status-planned/);
assert.match(app, /remarkText\.className = "travel-remark-text"/);
assert.match(app, /remarkText\.title = remark/);
assert.match(css, /\.travel-remark-text\s*\{[^}]*text-overflow:\s*ellipsis/s);
assert.match(css, /#travelTable td:nth-child\(4\)\s*\{[^}]*white-space:\s*nowrap/s);

const context = vm.createContext({});
for (const name of ["travelWishStatus", "travelWishStatusLabel", "travelWishPriority", "travelWishCmp"]) {
  const match = app.match(new RegExp(`^function ${name}\\([^]*?^}`, "m"));
  assert.ok(match, name);
  vm.runInContext(match[0], context);
}
assert.equal(context.travelWishStatus("bad"), "idea");
assert.equal(context.travelWishStatusLabel("planned"), "计划中");
assert.equal(context.travelWishPriority(9), 3);
assert.equal(context.travelWishPriority(0), 1);
const sorted = [
  { status: "done", priority: 3, modified: "2026-01-03" },
  { status: "idea", priority: 3, modified: "2026-01-01" },
  { status: "planned", priority: 1, modified: "2026-01-02" },
].sort(context.travelWishCmp);
assert.deepEqual(sorted.map((item) => item.status), ["planned", "idea", "done"]);

for (const id of [
  "travelDateInput", "travelEndDateInput", "travelSpendTotal", "travelBlogSelect",
  "travelBlogOpenBtn", "blogViewTravel", "travelSpendToggle", "travelSpendArrow",
  "travelSpendDetail",
]) {
  assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
}
assert.match(html, /<th>日期<\/th><th>地点<\/th><th>人员<\/th><th>备注<\/th><th>博客文章<\/th><th>操作<\/th>/);
assert.doesNotMatch(html, /<th>经度<\/th>/);
assert.match(app, /function travelEndDate\(r\)/);
assert.match(app, /function travelTripSpend\(list, start, end\)/);
assert.match(app, /travelRecords\.forEach\(\(r\) => \{ if \(r && !r\.endDate\) r\.endDate = r\.date \|\| ""; \}\);/);
assert.match(app, /function blogRenderTravelLinks\(articleId\)/);
assert.match(app, /function travelLiteLoad\(\)/);
assert.match(css, /\.travel-blog-link/);
assert.match(css, /tr\.travel-row-highlight/);
assert.match(css, /\.blog-view-travel-link/);

assert.match(app, /function travelTripSpendRecords\(list, start, end\)/);
assert.match(app, /function travelRenderSpendDetail\(\)/);
assert.match(app, /table\.id = "travelSpendTable"/);
assert.match(app, /\["日期", "一级分类", "二级分类", "三级分类", "金额", "备注"\]/);
assert.match(app, /tr\.className = dateBand \? "date-band-b" : "date-band-a"/);
assert.doesNotMatch(app, /function travelRenderSpendDetail[\s\S]*?textContent = "编辑"[\s\S]*?function travelRefreshSpend/);
assert.match(css, /#travelSpendTable tbody tr\.date-band-a/);
assert.match(css, /#travelSpendTable tbody tr\.date-band-b/);
assert.match(css, /#travelSpendTable thead \{ display: none; \}/);
assert.match(css, /\.travel-spend-bar\s*\{[^}]*margin:\s*16px 0 0/s);
assert.match(css, /\.travel-spend-detail\s*\{/);

const travelCtx = vm.createContext({});
for (const name of ["travelEndDate", "travelTripSpendRecords", "travelTripSpend"]) {
  const m = app.match(new RegExp(`^function ${name}\\([^]*?^}`, "m"));
  assert.ok(m, name);
  vm.runInContext(m[0], travelCtx);
}
assert.equal(travelCtx.travelEndDate({ date: "2026-01-02" }), "2026-01-02");
assert.equal(travelCtx.travelEndDate({ date: "2026-01-02", endDate: "2026-01-05" }), "2026-01-05");
const spendList = [
  { i_cat: "旅游度假", amount: 100, date: "2026-01-01" },
  { i_cat: "旅游度假", amount: 50.5, date: "2026-01-03" },
  { i_cat: "旅游度假", amount: 999, date: "2026-01-06" },
  { i_cat: "日常生活", amount: 300, date: "2026-01-02" },
  { i_cat: "旅游度假", amount: 20, date: "2025-12-31" },
];
assert.equal(travelCtx.travelTripSpend(spendList, "2026-01-01", "2026-01-05"), 150.5);
assert.equal(travelCtx.travelTripSpend(spendList, "2026-01-04", "2026-01-06"), 999);
assert.equal(travelCtx.travelTripSpend([], "2026-01-01", "2026-01-02"), 0);
const picked = travelCtx.travelTripSpendRecords(spendList, "2026-01-01", "2026-01-05");
assert.equal(picked.length, 2);
assert.deepEqual(picked.map((r) => r.date), ["2026-01-01", "2026-01-03"]);

console.log("travel wishlist tests passed");
