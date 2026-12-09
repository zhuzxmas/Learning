const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const R = require("../public/reminder-dates.js");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");
const remIds = [...app.matchAll(/\$\("(rem[A-Za-z0-9]+)"\)/g)].map((m) => m[1]);
assert.ok(remIds.length > 10, "reminder element ids found");
for (const id of remIds) assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
assert.match(app, /mode: "reminders", label: "生活提醒"/);
assert.match(html, /class="field rem-calendar-field"/);
assert.match(html, /class="field rem-category-field"/);
assert.match(app, /isNewReminder && els\.remCategory\.value === REM_PROTECTED_CATEGORY/);
assert.match(app, /当前分类为「其他」，是否要修改分类/);
assert.match(html, /id="remTabSettingsBtn"/);
assert.match(html, /id="remTabSettings"/);
assert.match(html, /id="remCategoryHiddenList"/);
assert.match(html, /class="btn-add-cat" id="remAddCategoryBtn" title="新增分类"/);
assert.match(html, /class="btn-hide-cat" id="remHideCategoryBtn" title="隐藏该分类"/);
assert.match(app, /const REMINDER_CATEGORIES_FILE = "reminder-categories.json"/);
assert.match(app, /function remFillCategorySelect/);
assert.match(app, /function remAddCategory/);
assert.match(app, /function remHideCategory/);
assert.match(app, /function remRestoreCategory/);
assert.match(app, /function remRenderHiddenCategories/);
assert.match(html, /class="field rem-wecom-field"/);
assert.match(html, /id="remExpireDate"/);
assert.match(html, /id="remExpireEnable"/);
assert.match(html, /id="remEmail" list="remEmailOptions"/);
assert.match(html, /id="remEmailOptions"/);
assert.match(html, /id="remEmailSuggest"/);
assert.doesNotMatch(html, /id="remEmail"[^>]*\bvalue=/);
assert.match(app, /remPreferredEmails\[remUserKey\(\)\]/);
assert.match(app, /function remAddEmailChip/);
assert.match(app, /accountEmailsLoaded = true/);
assert.match(css, /\.rem-email-chip/);
assert.match(html, /id="remDone" \/> 不再提醒/);
assert.match(html, /id="remShowDone" \/> 显示不再提醒/);
assert.match(html, /class="btn btn-danger hidden" id="remDeleteBtn"/);
assert.match(app, /remDeleteBtn: \$\("remDeleteBtn"\)/);
assert.match(app, /hide\(els\.remDeleteBtn\)/);
assert.match(app, /show\(els\.remDeleteBtn\)/);
assert.match(app, /els\.remDeleteBtn\.onclick/);
assert.match(app, /type: "delete"/);
assert.doesNotMatch(html, /id="remAdvanceCustom"/);
assert.doesNotMatch(app, /data-rem-action="done"/);
assert.doesNotMatch(app, /data-rem-action="delete"/);
assert.match(css, /grid-template-columns: 72px 160px/);
assert.match(css, /record-form\.rem-lunar-active/);
assert.match(css, /::-webkit-date-and-time-value/);
assert.match(css, /text-align-last: center/);
assert.ok(html.indexOf("solarlunar.min.js") < html.indexOf("reminder-dates.js"));
assert.ok(html.indexOf("reminder-dates.js") < html.lastIndexOf("app.js?v="));

function occ(record, today) {
  const n = R.nextOccurrence(record, today);
  return n && n.date;
}

// --- basic date helpers ---
assert.equal(R.todayYmd("2026-12-03T12:00:00+08:00"), "2026-12-03");
assert.equal(R.addDays("2026-12-03", 1), "2026-12-04");
assert.equal(R.daysBetween("2026-12-03", "2026-12-04"), 1);
assert.equal(R.daysInMonth(2024, 2), 29);

// --- solar recurrence ---
assert.equal(occ({ date: "1990-12-04", repeat: "yearly" }, "2026-12-03"), "2026-12-04");
assert.equal(occ({ date: "1990-12-04", repeat: "yearly" }, "2026-12-05"), "2027-12-04");
assert.equal(occ({ date: "2024-02-29", repeat: "yearly" }, "2026-02-01"), "2026-02-28");
assert.equal(occ({ date: "2026-01-31", repeat: "monthly" }, "2026-02-01"), "2026-02-28");
assert.equal(occ({ date: "2026-01-15", repeat: "monthly" }, "2026-12-20"), "2027-01-15");
assert.equal(occ({ date: "2026-01-05", repeat: "weekly" }, "2026-12-03"), "2026-12-07");
assert.equal(occ({ date: "2026-01-31", repeat: "everyNMonths", repeatN: 1 }, "2026-12-03"), "2026-12-31");
assert.equal(
  occ({ date: "2026-01-01", repeat: "everyNDays", repeatN: 10 }, "2026-12-03"),
  R.addDays("2026-01-01", 340)
);
assert.equal(occ({ date: "2027-05-01", repeat: "once" }, "2026-12-03"), "2027-05-01");
assert.equal(occ({ date: "2026-01-01", repeat: "once" }, "2026-12-03"), "2026-01-01");

const expiredNext = R.nextOccurrence(
  { date: "2026-12-04", repeat: "yearly", expireDate: "2026-12-03" },
  "2026-12-03"
);
assert.equal(expiredNext.expired, true);
const currentNext = R.nextOccurrence(
  { date: "2026-12-04", repeat: "yearly", expireDate: "2026-12-04" },
  "2026-12-03"
);
assert.equal(currentNext.expired, false);

// --- lunar conversion ---
assert.deepEqual(R.lunarToSolar(2024, 1, 1, false), { y: 2024, m: 2, d: 10 });
assert.deepEqual(R.lunarToSolar(2023, 2, 1, true), { y: 2023, m: 3, d: 22 });
assert.deepEqual(R.lunarToSolar(2024, 2, 1, true), { y: 2024, m: 3, d: 10 }); // leap month missing
assert.equal(R.solarToLunar(2024, 2, 10).month, 1);
assert.equal(R.solarToLunar(2023, 3, 22).isLeap, true);

const lunarRec = { calendar: "lunar", lunarMonth: 1, lunarDay: 1, repeat: "yearly" };
const lunarNext = R.nextOccurrence(lunarRec, "2026-12-03");
assert.ok(lunarNext, "lunar next occurrence");
const expected = R.lunarToSolar(2027, 1, 1, false);
assert.equal(lunarNext.date, R.ymd(expected.y, expected.m, expected.d));
assert.equal(lunarNext.label, "农历正月初一");

// --- countdown + advance days ---
assert.equal(R.formatCountdown(0), "今天");
assert.equal(R.formatCountdown(1), "明天");
assert.equal(R.formatCountdown(7), "还有 7 天");
assert.equal(R.formatCountdown(-2), "已过期 2 天");
assert.deepEqual(R.parseAdvanceDays("7,1,0"), [7, 1, 0]);
assert.deepEqual(R.parseAdvanceDays(""), [7, 1, 0]);
assert.deepEqual(R.parseAdvanceDays("30 7 1 0"), [30, 7, 1, 0]);

console.log("reminder date tests passed");
