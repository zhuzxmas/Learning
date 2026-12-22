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
  "travelSpendDetail", "travelRemarkInput", "travelPrepInput",
]) {
  assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
}
assert.match(html, /<th>日期<\/th><th>地点<\/th><th>人员<\/th><th>备注<\/th><th>博客文章<\/th><th>操作<\/th>/);
// Remark moved after 人员, has a Markdown toolbar, and 旅行前准备 follows it.
const travelEditHtml = html.slice(html.indexOf('id="travelTabEdit"'));
assert.ok(travelEditHtml.indexOf('id="travelRemarkInput"') > travelEditHtml.indexOf('id="travelPeopleBox"'));
assert.ok(travelEditHtml.indexOf('id="travelPrepInput"') > travelEditHtml.indexOf('id="travelRemarkInput"'));
assert.ok(travelEditHtml.indexOf('id="travelPrepInput"') < travelEditHtml.indexOf('id="travelSpendField"'));
assert.match(travelEditHtml, /class="blog-md-toolbar travel-md-toolbar" data-target="travelRemarkInput"/);
assert.match(travelEditHtml, /class="blog-md-toolbar travel-md-toolbar" data-target="travelPrepInput"/);
assert.match(app, /document\.querySelectorAll\("#travelTabEdit \.travel-md-toolbar"\)/);
assert.match(app, /prep: els\.travelPrepInput \? els\.travelPrepInput\.value\.trim\(\) : ""/);
assert.match(app, /els\.travelPrepInput\.value = r\.prep \|\| ""/);
// Save/cancel in a sticky header row; detail modal renders Markdown.
for (const id of [
  "travelDetailModal", "travelDetailBackdrop", "travelDetailTitle", "travelDetailMeta",
  "travelDetailInfo", "travelDetailRemark", "travelDetailPrep",
  "travelDetailCloseBtn",
]) {
  assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
}
const editPart = html.slice(html.indexOf('id="travelTabEdit"'), html.indexOf('id="travelDetailModal"'));
assert.equal((editPart.match(/class="form-actions"/g) || []).length, 1);
assert.ok(editPart.indexOf('class="travel-edit-head"') < editPart.indexOf('id="travelTitleInput"'));
assert.ok(editPart.indexOf('id="travelSaveBtn"') < editPart.indexOf('id="travelTitleInput"'));
assert.match(css, /\.travel-edit-head\s*\{[^}]*position:\s*sticky/s);
assert.match(css, /\.travel-edit-head\s*\{[^}]*--travel-tabs-height/s,
  "travel edit header sits below the pinned travel tabs");
assert.match(css, /#travelApp > \.tabs\s*\{[^}]*top:\s*calc\(var\(--topbar-height/s,
  "travel tab bar is pinned below top bar + mode bar");
assert.match(css, /#travelApp > \.tabs\s*\{[^}]*z-index:\s*1000/s);
assert.ok(app.includes('setProperty("--travel-tabs-height"'), "travel tab height is synced");
{
  const placeSearch = css.match(/\.travel-place-search\s*\{[^}]*z-index:\s*(\d+)/);
  const placeResults = css.match(/\.travel-place-results\s*\{[^}]*z-index:\s*(\d+)/);
  assert.ok(placeSearch && placeResults, "travel place search layers exist");
  assert.ok(Number(placeSearch[1]) < 1000, "place search box sits below the pinned travel tabs");
  assert.ok(Number(placeResults[1]) > Number(placeSearch[1]), "place results layer above the search box");
}
assert.match(app, /tr\.onclick = \(\) => travelOpenDetail\(r\.id\)/);
assert.match(app, /e\.stopPropagation\(\); travelEdit\(r\.id\)/);
assert.match(app, /function travelDetailMdHtml\(text\)/);
assert.match(app, /blogRenderMarkdown\(raw\)/);
assert.match(app, /function travelCloseDetail\(\)/);
assert.match(css, /\.travel-detail-md\s*\{/);
assert.ok(html.includes('id="travelDetailSpend"'));
assert.match(css, /\.travel-detail-modal\s*\{[^}]*align-items:\s*center/s);
assert.match(app, /function travelBuildSpendDetail\(box, st\)/);
assert.match(app, /async function travelLoadSpendRange\(start, end\)/);
assert.match(app, /travelBuildSpendDetail\(els\.travelDetailSpendDetail, travelDetailSpendState\)/);
assert.match(app, /function travelDetailSetSpendExpanded\(open\)/);
assert.match(css, /\.travel-detail-card\s*\{[^}]*max-height:\s*calc\(100dvh - 36px\)/s);
assert.match(css, /\.travel-detail-card\s*\{[^}]*overflow:\s*hidden/s);
assert.match(html, /<button type="button" class="btn btn-primary" id="travelDetailEditBtn">编辑<\/button>/);
assert.match(app, /els\.travelDetailEditBtn\.onclick = \(\) => \{ travelCloseDetail\(\); travelEdit\(r\.id\); \}/);
assert.match(css, /\.travel-detail-card\s*\{[^}]*overflow:\s*hidden/s);
assert.match(css, /\.travel-detail-body\s*\{[^}]*overflow-y:\s*auto/s);
assert.match(css, /\.travel-detail-head\s*\{[^}]*position:\s*sticky/s);
assert.match(css, /\.travel-detail-head\s*\{[^}]*top:\s*0/s);
assert.match(css, /#travelTabEdit \.travel-edit-head \.form-actions \{ margin-top: 0; \}/);
for (const id of ["travelDetailSpendToggle", "travelDetailSpendTotal", "travelDetailSpendArrow", "travelDetailSpendDetail"]) {
  assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
}
support: {
  const detailStart = html.indexOf('id="travelDetailModal"');
  const detailEnd = html.indexOf('</div><!-- /#travelApp -->');
  const detailHtml = html.slice(detailStart, detailEnd);
  assert.ok(detailHtml.indexOf('id="travelDetailEditBtn"') < detailHtml.indexOf('id="travelDetailInfo"'));
  assert.ok(detailHtml.indexOf('id="travelDetailCloseBtn"') < detailHtml.indexOf('id="travelDetailInfo"'));
}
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

assert.match(app, /function travelSpendSlices\(records, field\)/);
assert.match(app, /\[\["ii_cat", "按二级分类"\], \["iii_cat", "按三级分类"\]\]/);
assert.match(css, /\.travel-spend-pies\s*\{[^}]*grid-template-columns:\s*repeat\(2/s);
assert.match(css, /\.travel-spend-pie-card\s*\{/);
assert.match(css, /@media \(max-width: 640px\) and \(orientation: portrait\) \{\s*\/\* Phone portrait: stack the two travel spend pies vertically\. \*\/\s*\.travel-spend-pies \{ grid-template-columns: 1fr; \}/);

const travelCtx = vm.createContext({});
for (const name of ["travelEndDate", "travelTripSpendRecords", "travelTripSpend", "travelSpendSlices"]) {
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
const slices2 = travelCtx.travelSpendSlices([
  { ii_cat: "餐饮", iii_cat: "餐饮", amount: 10 },
  { ii_cat: "酒店住宿", iii_cat: "酒店住宿", amount: 50 },
  { ii_cat: "餐饮", iii_cat: "水果零食", amount: 20 },
  { ii_cat: "", iii_cat: "", amount: 5 },
], "ii_cat");
assert.equal(JSON.stringify(slices2), JSON.stringify([
  { name: "酒店住宿", val: 50 },
  { name: "餐饮", val: 30 },
  { name: "(未分类)", val: 5 },
]));
assert.equal(JSON.stringify(travelCtx.travelSpendSlices([
  { ii_cat: "餐饮", iii_cat: "餐饮", amount: 10 },
  { ii_cat: "餐饮", iii_cat: "水果零食", amount: 20 },
  { ii_cat: "", iii_cat: "", amount: 5 },
], "iii_cat")), JSON.stringify([
  { name: "水果零食", val: 20 },
  { name: "餐饮", val: 10 },
  { name: "(未分类)", val: 5 },
]));
assert.equal(travelCtx.travelSpendSlices([], "ii_cat").length, 0);

console.log("travel wishlist tests passed");
