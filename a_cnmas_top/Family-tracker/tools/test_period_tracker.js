const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const PeriodTracker = require(path.join(__dirname, "..", "public", "period-tracker.js"));
const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

const parsed = PeriodTracker.parseImport([
  "2024-01-10: Period record",
  "2024-02-09: period record (腹痛)",
  "…………Pregnant…………………",
  "2025-01-05: Period record (7天)",
  "2025/02/04: 自定义备注",
  "2025年3月6日：Period record （量少）",
  "2025-02-04: duplicate",
  "not a date",
].join("\n"));

assert.equal(parsed.records.length, 5);
assert.equal(parsed.invalid.length, 1);
assert.equal(parsed.duplicates.length, 1);
assert.deepEqual(parsed.records[0], {
  date: "2024-01-10", note: "", excludePreviousInterval: false, line: 1,
});
assert.equal(parsed.records[1].note, "腹痛");
assert.equal(parsed.records[2].date, "2025-01-05");
assert.equal(parsed.records[2].note, "7天");
assert.equal(parsed.records[2].excludePreviousInterval, true);
assert.equal(parsed.records[3].note, "自定义备注");
assert.equal(parsed.records[4].note, "量少");

assert.equal(PeriodTracker.normalizeDate(2024, 2, 29), "2024-02-29");
assert.equal(PeriodTracker.normalizeDate(2023, 2, 29), "");
assert.equal(PeriodTracker.cleanNote(": Period record (量大)"), "量大");

const rows = PeriodTracker.intervalRows(parsed.records);
assert.equal(rows[1].days, 30);
assert.equal(rows[2].days, null, "pregnancy break excludes cross-gap interval");
assert.equal(rows[3].days, 30);
assert.equal(rows[4].days, 30);
const stats = PeriodTracker.statistics(parsed.records);
assert.equal(stats.count, 3);
assert.equal(stats.average, 30);
assert.equal(stats.median, 30);
assert.equal(stats.min, 30);
assert.equal(stats.max, 30);

assert.ok(html.includes('id="heaSubPeriodBtn"'));
assert.ok(html.includes('id="hpImportText"'));
assert.ok(html.includes('id="hpExcludePrevious"'));
assert.ok(html.includes('src="period-tracker.js?v=1"'));
assert.ok(app.includes('const HEALTH_PERIOD_FILE = "health-period.json"'));
assert.ok(app.includes('PeriodTracker.parseImport'));
assert.ok(app.includes('PeriodTracker.statistics'));

console.log("period tracker tests passed");
