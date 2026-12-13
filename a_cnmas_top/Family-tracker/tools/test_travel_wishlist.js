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
assert.match(css, /#travelTable td:nth-child\(6\)\s*\{[^}]*white-space:\s*nowrap/s);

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

console.log("travel wishlist tests passed");
