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
assert.match(html, /id="infoName"/);
assert.match(html, /id="infoDisplayText"/);
assert.match(html, /id="infoUrl"/);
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
assert.match(app, /get\("view"\) === "podcasts"/);
assert.match(css, /\.info-item/);

function extract(name) {
  const found = app.match(new RegExp(`^function ${name}\\([^]*?^}`, "m"));
  assert.ok(found, `${name} should exist`);
  return found[0];
}
const context = vm.createContext({ URL });
vm.runInContext(extract("infoNormalizeUrl"), context);
vm.runInContext(extract("infoApplyOp"), context);

assert.equal(context.infoNormalizeUrl(" https://1drv.ms/f/example "), "https://1drv.ms/f/example");
assert.throws(() => context.infoNormalizeUrl("http://1drv.ms/f/example"), /HTTPS/);
assert.throws(() => context.infoNormalizeUrl("javascript:alert(1)"), /HTTPS/);
assert.throws(() => context.infoNormalizeUrl("not a url"), /有效/);

const first = { id: "1", name: "身份证" };
const second = { id: "2", name: "家庭资料" };
assert.deepEqual(Array.from(context.infoApplyOp([first], { type: "put", rec: second })), [first, second]);
assert.deepEqual(Array.from(context.infoApplyOp([first, second], { type: "delete", id: "1" })), [second]);

console.log("information links tests passed");
