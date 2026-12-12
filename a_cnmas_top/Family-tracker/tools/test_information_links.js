const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

const blogPos = html.indexOf('id="modeBlogBtn"');
const infoPos = html.indexOf('id="modeInfoBtn"');
assert.ok(blogPos >= 0 && infoPos > blogPos, "信息 appears after 博客");
assert.doesNotMatch(html, /id="modePodcastBtn"/);
assert.match(html, /id="infoApp"/);
assert.match(html, /id="infoAddBtn">添加<\/button>/);
assert.match(html, /id="infoManageBtn">管理<\/button>/);
assert.match(html, /id="infoManageHint"[^>]*>管理模式：点击一条信息进行编辑。/);
assert.match(html, /id="infoFormTitle">添加<\/h2>/);
assert.match(html, /id="infoName"/);
assert.match(html, /id="infoUrl"/);
assert.match(html, /id="infoFolderPath" readonly/);
assert.match(html, /<select id="infoOrder"><\/select>/);
assert.match(html, /<th>名称<\/th>[\s\S]*?<th>文件夹地址<\/th>/);
const infoBlock = html.match(/id="infoApp"[\s\S]*?<!-- \/#infoApp -->/)?.[0] || "";
assert.doesNotMatch(infoBlock, /<th[^>]*>操作<\/th>/);
assert.match(html, /id="infoEditModal" role="dialog" aria-modal="true"/);
assert.match(html, /id="infoDeleteBtn">删除<\/button>/);
assert.match(html, /id="podcastApp"/);

assert.match(app, /const INFORMATION_LINKS_FILE = "information-links\.json"/);
assert.match(app, /els\.modeInfoBtn\.onclick = \(\) => setMode\("info"\)/);
assert.match(app, /els\.infoApp\.classList\.toggle\("hidden", next !== "info"\)/);
assert.match(app, /case "info": infoWireEvents\(\); break;/);
assert.match(app, /next === "info"[\s\S]*?await infoLoad\(\)/);
assert.match(app, /function infoCanEdit\(\) \{\s*return userRole === "owner";/);
assert.match(app, /target = "_blank"/);
assert.match(app, /rel = "noopener noreferrer"/);
assert.match(app, /xtWriteJson\([\s\S]*?INFORMATION_LINKS_FILE/);
assert.match(app, /redeemSharingLinkIfNecessary/);
assert.match(app, /driveItem\?\$select=id,name,parentReference,folder,remoteItem/);
assert.match(app, /folderPath: els\.infoFolderPath\.value\.trim\(\)/);
assert.match(app, /item\.folderPath \|\| item\.displayText/);
assert.match(app, /els\.infoManageBtn\.onclick = \(\) => \{ infoManaging = !infoManaging; infoRender\(\); \}/);
assert.match(app, /row\.onclick = \(\) => infoOpenForm\(item\)/);
assert.match(app, /els\.infoDeleteBtn\.onclick/);
assert.doesNotMatch(app, /infoActionsHeader/);
assert.match(app, /get\("view"\) === "podcasts"/);
assert.match(css, /\.info-table/);
assert.match(css, /\.info-table \{ width: 100%; min-width: 0; table-layout: fixed; \}/);
assert.match(css, /\.info-table th, \.info-table td \{ min-width: 0; max-width: 0; white-space: normal; overflow: hidden; \}/);
assert.match(css, /\.info-table th:first-child, \.info-table td:first-child \{ width: 32%; \}/);
assert.match(css, /\.info-table th:nth-child\(2\), \.info-table td:nth-child\(2\) \{ width: 68%; \}/);
assert.doesNotMatch(css, /\.info-table \{ min-width: 520px; \}/);
assert.match(css, /\.info-item-name \{ font-weight: 700; overflow-wrap: anywhere; word-break: break-word; \}/);
assert.match(css, /\.info-item-link \{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;[^}]*word-break: break-all;/);
assert.match(css, /\.info-table-wrap \{[^}]*max-width: 100%;[^}]*overflow-x: hidden;/);
assert.match(html, /style\.css\?v=107/);
assert.match(css, /\.info-modal/);
assert.match(css, /#modeInfoBtn:not\(\.active\) \{ background: #eaf4ff; color: #0b63b6; \}/);

function extract(name) {
  const found = app.match(new RegExp(`^function ${name}\\([^]*?^}`, "m"));
  assert.ok(found, `${name} should exist`);
  return found[0];
}
const context = vm.createContext({ URL });
vm.runInContext(extract("infoNormalizeUrl"), context);
vm.runInContext(extract("infoFolderPathFromItem"), context);
vm.runInContext(extract("infoNormalizeOrder"), context);
vm.runInContext(extract("infoApplyOp"), context);

assert.equal(context.infoNormalizeUrl(" https://1drv.ms/f/example "), "https://1drv.ms/f/example");
assert.throws(() => context.infoNormalizeUrl("http://1drv.ms/f/example"), /HTTPS/);
assert.throws(() => context.infoNormalizeUrl("javascript:alert(1)"), /HTTPS/);
assert.throws(() => context.infoNormalizeUrl("not a url"), /有效/);

assert.equal(context.infoFolderPathFromItem({
  name: "Life.Lives",
  folder: {},
  parentReference: { path: "/drive/root:/Pictures/Zhuself" },
}), "Pictures/Zhuself/Life.Lives/");
assert.equal(context.infoFolderPathFromItem({
  remoteItem: { name: "Documents", folder: {}, parentReference: { path: "/drive/root:" } },
}), "Documents/");
assert.throws(() => context.infoFolderPathFromItem({ name: "photo.jpg", file: {} }), /不是.*文件夹/);

const plain = (value) => JSON.parse(JSON.stringify(value));
const original = [
  { id: "1", name: "身份证", order: 1 },
  { id: "2", name: "房产资料", order: 2 },
  { id: "3", name: "保险资料", order: 3 },
];
assert.deepEqual(plain(context.infoApplyOp(original, {
  type: "put", rec: { id: "3", name: "保险资料", order: 1 },
})), [
  { id: "3", name: "保险资料", order: 1 },
  { id: "1", name: "身份证", order: 2 },
  { id: "2", name: "房产资料", order: 3 },
]);
assert.deepEqual(plain(context.infoApplyOp(original, {
  type: "put", rec: { id: "4", name: "家庭资料", order: 2 },
})), [
  { id: "1", name: "身份证", order: 1 },
  { id: "4", name: "家庭资料", order: 2 },
  { id: "2", name: "房产资料", order: 3 },
  { id: "3", name: "保险资料", order: 4 },
]);
assert.deepEqual(plain(context.infoApplyOp(original, { type: "delete", id: "2" })), [
  { id: "1", name: "身份证", order: 1 },
  { id: "3", name: "保险资料", order: 2 },
]);

console.log("information links tests passed");
