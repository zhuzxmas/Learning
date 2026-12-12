const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

assert.match(html, /id="modeMoreBtn">更多<\/button>/);
assert.match(html, /id="moreApp"/);
assert.match(html, /id="moreGroups"/);
assert.doesNotMatch(html, /id="modeMoreMenu"/);

const groupBlock = app.match(/const MORE_GROUPS = \[([\s\S]*?)\n\];/);
assert.ok(groupBlock, "MORE_GROUPS config");
const modes = [...groupBlock[0].matchAll(/mode: "([^"]+)"/g)].map((match) => match[1]);
assert.deepEqual(new Set(modes).size, modes.length, "More hub modes are unique");
assert.deepEqual(modes.sort(), [
  "borrow", "cards", "celine", "deepseek", "health", "invest",
  "medical", "podcast", "reminders", "stock", "travel", "vehicle",
].sort());
assert.match(groupBlock[0], /mode: "travel"[\s\S]*?mode: "podcast"/);
for (const group of ["财务", "生活", "工具"]) {
  assert.match(groupBlock[0], new RegExp(`title: "${group}"`));
}

assert.match(app, /function renderMoreHub\(\)/);
assert.match(app, /els\.modeMoreBtn\.onclick = \(\) => \{/);
assert.match(app, /setMode\("more"\)/);
assert.match(app, /els\.moreApp\.classList\.toggle\("hidden", !isMore\)/);
assert.doesNotMatch(app, /modeMoreMenu/);
assert.match(css, /\.more-card-grid/);
assert.match(css, /repeat\(auto-fill, minmax\(180px, 1fr\)\)/);
assert.match(css, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);

console.log("grouped More hub tests passed");
