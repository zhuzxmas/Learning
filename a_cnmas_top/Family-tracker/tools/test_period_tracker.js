const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const PeriodTracker = require(path.join(__dirname, "..", "public", "period-tracker.js"));
const html = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");
const app = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "..", "public", "style.css"), "utf8");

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
const ranged = PeriodTracker.rowsInRange(parsed.records, "2025-01-01", "2025-02-28");
assert.equal(ranged.length, 2);
assert.equal(ranged[0].record.date, "2025-01-05");
assert.equal(ranged[0].days, null, "excluded interval remains excluded in range");
assert.equal(ranged[1].days, 30);
const rangedStats = PeriodTracker.statisticsFromRows(ranged);
assert.equal(rangedStats.count, 1);
assert.equal(rangedStats.median, 30);
assert.deepEqual(PeriodTracker.representativeIndexes(20, 6), [0, 4, 8, 11, 15, 19]);
assert.deepEqual(PeriodTracker.representativeIndexes(3, 6), [0, 1, 2]);
assert.deepEqual(PeriodTracker.representativeIndexes(20, 1), [19]);

assert.ok(html.includes('id="heaSubPeriodBtn"'));
assert.ok(html.includes('id="hpImportText"'));
assert.ok(html.includes('id="hpExcludePrevious"'));
assert.ok(html.includes('class="record-form period-form"'));
assert.ok(html.includes("不计算周期（如产后恢复）"));
assert.ok(html.includes('id="hpRange"'));
assert.ok(html.includes('class="period-range-top"'));
assert.ok(html.includes('<option value="3y" selected>近 3 年</option>'));
assert.ok(html.includes('id="hpChartTooltip"'));
assert.ok(html.includes('id="hpYAxis"'));
assert.ok(html.includes('id="hpFullscreenBtn"'));
assert.ok(html.includes("← 左右滑动查看完整图表 →"));
assert.ok(!html.includes('id="hpRangeLabel"'));
assert.ok(html.includes('src="period-tracker.js?v=1"'));
assert.ok(app.includes('const HEALTH_PERIOD_FILE = "health-period.json"'));
assert.ok(app.includes('PeriodTracker.parseImport'));
assert.ok(app.includes('PeriodTracker.statistics'));
assert.ok(app.includes('PeriodTracker.rowsInRange'));
assert.ok(app.includes('function hpRenderScatter('));
assert.ok(app.includes('PeriodTracker.representativeIndexes'));
assert.ok(app.includes('class="period-point-date"'));
assert.ok(app.includes('function hpToggleFullscreen()'));
assert.ok(app.includes('document.webkitFullscreenElement'));
assert.ok(app.includes('period-chart-fullscreen-open'));
assert.ok(app.includes('const W = fullscreen ? Math.max(1200, scrollWrap.clientWidth || 0) : 760'));
assert.ok(app.includes('const H = fullscreen ? Math.max(180, scrollWrap.clientHeight || 0) : 400'));
assert.ok(app.includes('class="period-median-key"'));
assert.ok(!app.includes('class="period-median-label"'));
assert.ok(app.includes('svg.setAttribute("preserveAspectRatio", "none")'));
assert.ok(app.includes('const padL = 0'));
assert.ok(app.includes('wrap.scrollLeft = 0'));
assert.ok(app.includes('class="period-month-line"'));
assert.ok(app.includes('class="period-month-shade"'));
assert.ok(app.includes('const gridStep = months.length <= 60 ? 1 : months.length <= 120 ? 3 : 12'));
assert.ok(app.includes('const yGridStep = yMax - yMin > 60 ? 5 : 2'));
assert.ok(app.includes(' : 760;'));
assert.ok(app.includes(' : 400;'));
assert.ok(app.includes('const HP_RANGE_STORAGE_KEY = "health-period-chart-range"'));
assert.ok(css.includes(".period-form { grid-template-columns: minmax(0, 1fr); }"));
assert.ok(css.includes('.period-checkbox-field input[type="checkbox"]'));
assert.ok(css.includes(".period-range-top { display: flex; align-items: center;"));
assert.ok(css.includes(".period-scatter { width: 100%; max-width: 100%; min-width: 0;"));
assert.ok(css.includes("position: sticky;"));
assert.ok(css.includes("var(--hp-tabs-height, 44px)"));
assert.ok(css.includes("#hpSub > .tabs"));
assert.ok(css.includes("@media (max-width: 600px) and (orientation: portrait)"));
assert.ok(css.includes("min-width: 720px"));
assert.ok(css.includes(".line-chart-wrap.period-scatter-wrap"));
assert.ok(css.includes("-webkit-overflow-scrolling: touch"));
assert.ok(css.includes(".line-chart.period-scatter"));
assert.ok(css.includes(".period-chart-shell"));
assert.ok(css.includes(".period-y-axis"));
assert.ok(css.includes("flex: 0 0 48px"));
assert.ok(css.includes(".period-point-date"));
assert.ok(css.includes(".period-chart-shell { display: flex; align-items: stretch; gap: 0;"));
assert.ok(css.includes("#hpTabChart.period-chart-fullscreen"));
assert.ok(css.includes("height: 100dvh"));
assert.ok(css.includes("body.period-chart-fullscreen-open"));
assert.ok(css.includes("#hpTabChart.period-chart-fullscreen .period-range-card { display: none; }"));
assert.ok(css.includes("width: max(100%, 1200px)"));
assert.ok(css.includes("min-width: 1200px"));
assert.ok(css.includes("#hpTabChart.period-chart-fullscreen .period-scroll-hint { display: none; }"));
assert.ok(css.includes("#hpTabChart.period-chart-fullscreen .chart-cell"));
assert.ok(css.includes("display: flex; flex: 1 1 auto; flex-direction: column"));
assert.ok(css.includes("env(safe-area-inset-bottom)"));
assert.ok(css.includes("background: rgba(255, 255, 255, .68)"));
assert.ok(css.includes(".period-median-key"));
assert.ok(css.includes("@media (orientation: landscape)"));
assert.ok(css.includes(".period-chart-header .chart-title { display: none; }"));
assert.ok(css.includes("#hpTabChart.period-chart-fullscreen .line-legend"));
assert.ok(css.includes("position: absolute; top: 8px; left: 56px"));
assert.match(css, /period-chart-header \{\s*position: absolute; top: 8px;/);
assert.doesNotMatch(css, /period-chart-fullscreen \.chart-cell \{ position: relative; \}/);
assert.ok(css.includes("height: 400px"));
assert.ok(css.includes("height: 360px"));

console.log("period tracker tests passed");
