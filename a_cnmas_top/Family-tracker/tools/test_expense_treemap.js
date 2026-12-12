const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Treemap = require("../public/expense-treemap.js");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

const leaf = (id, label, net) => ({
  id, label, level: 1, positiveCents: Math.max(net, 0),
  adjustmentCents: Math.min(net, 0), netCents: net, areaCents: Math.max(net, 0),
});
const payload = {
  schema: "family-tracker/expense-treemap", version: 1, year: 2024,
  currency: "CNY", unit: "cent",
  root: {
    id: "root", label: "家庭支出", level: 0,
    positiveCents: 15000, adjustmentCents: -1000, netCents: 14000, areaCents: 14000,
    children: [leaf("a", "生活", 10000), leaf("b", "旅行", 4000), leaf("c", "退款", -1000)],
  }, negativeOnly: [{ path: ["退款"], netCents: -1000 }],
};

assert.equal(Treemap.validate(payload), payload);
assert.equal(Treemap.money(48620000), "48.6万（486,200元）");
assert.equal(Treemap.money(-1234567), "-1.2万（-12,345.67元）");
const rects = Treemap.layout(payload.root.children, 0, 0, 100, 50, true);
assert.equal(rects.length, 2);
assert.equal(Math.round(rects.reduce((sum, item) => sum + item.rect.width, 0)), 100);
assert.ok(rects.every((item) => item.rect.x >= 0 && item.rect.x + item.rect.width <= 100));
assert.throws(() => Treemap.validate({ ...payload, version: 2 }), /不支持/);
assert.throws(() => Treemap.validate({ ...payload, root: { ...payload.root, areaCents: 1 } }), /金额不一致/);

assert.match(html, /expense-treemap\.js\?v=1/);
assert.match(app, /:::expense-treemap/);
assert.match(app, /\^posts\\\/\\d\{4\}-\\d\{2\}-\\d\{2\}-\\d\+\\\.expense-treemap/);
assert.match(app, /blogResolveExpenseTreemaps\(token, els\.blogViewBody\)/);
assert.match(app, /let nestedDirectives = 0;/);
assert.match(css, /\.expense-treemap-region\.selected rect/);
assert.match(css, /@media print[\s\S]*?expense-treemap-fallback\.hidden/);

console.log("expense treemap tests passed");
