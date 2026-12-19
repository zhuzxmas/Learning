/* ============================================================================
 * Reminder date engine
 * Pure date helpers shared by the SPA and Node tests:
 *   - solar recurrence: once / yearly / monthly / weekly / every N days/months
 *   - lunar recurrence: once / yearly (birthdays, anniversaries)
 *   - countdown formatting
 * Lunar conversion is backed by the vendored solarlunar.min.js (ISC).
 * ==========================================================================*/
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./solarlunar.min.js"));
  } else {
    root.ReminderDates = factory(root.solarLunar);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (slModule) {
  const SL = slModule && (slModule.default || slModule);
  const DAY_MS = 86400000;
  const MONTH_NAMES = ["正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊"];
  const DAY_NAMES = [
    "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
    "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
    "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
  ];

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function ymd(y, m, d) {
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }

  function parseYmd(value) {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return null;
      return { y: value.getUTCFullYear(), m: value.getUTCMonth() + 1, d: value.getUTCDate() };
    }
    const match = String(value || "").trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (!match) return null;
    const y = Number(match[1]);
    const m = Number(match[2]);
    const d = Number(match[3]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    if (d > daysInMonth(y, m)) return null;
    return { y, m, d };
  }

  function utcMs(y, m, d) {
    return Date.UTC(y, m - 1, d);
  }

  function fromUtcMs(ms) {
    const dt = new Date(ms);
    return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
  }

  function addDays(date, n) {
    const p = typeof date === "string" ? parseYmd(date) : date;
    if (!p) return null;
    const dt = fromUtcMs(utcMs(p.y, p.m, p.d) + Math.round(Number(n) || 0) * DAY_MS);
    return ymd(dt.y, dt.m, dt.d);
  }

  function daysBetween(a, b) {
    const pa = typeof a === "string" ? parseYmd(a) : a;
    const pb = typeof b === "string" ? parseYmd(b) : b;
    if (!pa || !pb) return NaN;
    return Math.round((utcMs(pb.y, pb.m, pb.d) - utcMs(pa.y, pa.m, pa.d)) / DAY_MS);
  }

  function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }

  function todayYmd(now) {
    const dt = now ? new Date(now) : new Date();
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(dt);
    } catch {
      return ymd(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
    }
  }

  function normalizeRepeat(value) {
    const v = String(value || "").trim();
    if (["once", "yearly", "monthly", "weekly", "everyNDays", "everyNMonths"].includes(v)) {
      return v;
    }
    return "once";
  }

  function normalizeInt(value, fallback) {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? n : fallback;
  }

  function clampMonthDay(y, m, d) {
    const month = Math.min(12, Math.max(1, m));
    const day = Math.min(daysInMonth(y, month), Math.max(1, d));
    return ymd(y, month, day);
  }

  function nextYearlyOccurrence(anchor, today) {
    const anchorYmd = ymd(anchor.y, anchor.m, anchor.d);
    const todayYmdStr = ymd(today.y, today.m, today.d);
    if (anchorYmd > todayYmdStr) return anchorYmd;
    for (let y = today.y; y <= today.y + 8; y++) {
      const cand = clampMonthDay(y, anchor.m, anchor.d);
      if (cand >= todayYmdStr) return cand;
    }
    return clampMonthDay(today.y + 8, anchor.m, anchor.d);
  }

  function nextMonthlyOccurrence(anchor, today) {
    const anchorYmd = ymd(anchor.y, anchor.m, anchor.d);
    const todayYmdStr = ymd(today.y, today.m, today.d);
    if (anchorYmd > todayYmdStr) return anchorYmd;
    let y = today.y;
    let m = today.m;
    for (let i = 0; i < 600; i++) {
      const cand = clampMonthDay(y, m, anchor.d);
      if (cand >= todayYmdStr) return cand;
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }
    return clampMonthDay(y, m, anchor.d);
  }

  function nextWeeklyOccurrence(anchor, today) {
    const anchorYmd = ymd(anchor.y, anchor.m, anchor.d);
    const todayYmdStr = ymd(today.y, today.m, today.d);
    if (anchorYmd > todayYmdStr) return anchorYmd;
    const anchorDow = new Date(utcMs(anchor.y, anchor.m, anchor.d)).getUTCDay();
    const todayDow = new Date(utcMs(today.y, today.m, today.d)).getUTCDay();
    const diff = (anchorDow - todayDow + 7) % 7;
    return addDays(todayYmdStr, diff);
  }

  function nextEveryNDaysOccurrence(anchor, today, n) {
    const step = Math.max(1, normalizeInt(n, 1));
    const anchorYmd = ymd(anchor.y, anchor.m, anchor.d);
    const todayYmdStr = ymd(today.y, today.m, today.d);
    const diff = daysBetween(anchorYmd, todayYmdStr);
    if (!Number.isFinite(diff) || diff <= 0) return anchorYmd;
    const k = Math.ceil(diff / step);
    return addDays(anchorYmd, k * step);
  }

  function addMonthsClamped(date, n) {
    const p = typeof date === "string" ? parseYmd(date) : date;
    if (!p) return null;
    const total = p.y * 12 + (p.m - 1) + n;
    const y = Math.floor(total / 12);
    const m = (total % 12) + 1;
    return clampMonthDay(y, m, p.d);
  }

  function nextEveryNMonthsOccurrence(anchor, today, n) {
    const step = Math.max(1, normalizeInt(n, 1));
    const anchorYmd = ymd(anchor.y, anchor.m, anchor.d);
    const todayYmdStr = ymd(today.y, today.m, today.d);
    if (anchorYmd > todayYmdStr) return anchorYmd;
    const diffMonths = (today.y - anchor.y) * 12 + (today.m - anchor.m);
    let k = Math.max(0, Math.floor(diffMonths / step));
    for (let i = 0; i < 1200; i++) {
      const cand = addMonthsClamped(anchorYmd, k * step);
      if (cand >= todayYmdStr) return cand;
      k += 1;
    }
    return addMonthsClamped(anchorYmd, k * step);
  }

  function nextSolarOccurrence(record, today) {
    const anchor = parseYmd(record.date);
    if (!anchor) return null;
    const repeat = normalizeRepeat(record.repeat);
    const anchorYmd = ymd(anchor.y, anchor.m, anchor.d);
    if (anchorYmd > ymd(today.y, today.m, today.d)) {
      return anchorYmd;
    }
    if (repeat === "yearly") return nextYearlyOccurrence(anchor, today);
    if (repeat === "monthly") return nextMonthlyOccurrence(anchor, today);
    if (repeat === "weekly") return nextWeeklyOccurrence(anchor, today);
    if (repeat === "everyNDays") return nextEveryNDaysOccurrence(anchor, today, record.repeatN);
    if (repeat === "everyNMonths") return nextEveryNMonthsOccurrence(anchor, today, record.repeatN);
    return anchorYmd;
  }

  function solarToLunar(y, m, d) {
    if (!SL || typeof SL.solar2lunar !== "function") return null;
    const r = SL.solar2lunar(y, m, d);
    if (!r || typeof r === "number" || !r.lYear) return null;
    return {
      year: r.lYear,
      month: Math.abs(r.lMonth),
      day: r.lDay,
      isLeap: !!r.isLeap || r.lMonth < 0,
      monthCn: r.monthCn,
      dayCn: r.dayCn,
    };
  }

  function lunarToSolar(year, month, day, isLeap) {
    if (!SL || typeof SL.lunar2solar !== "function") return null;
    let y = normalizeInt(year, NaN);
    let m = normalizeInt(month, NaN);
    let d = normalizeInt(day, NaN);
    if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
    if (m < 1 || m > 12 || d < 1 || d > 30) return null;
    let leap = !!isLeap;
    if (leap && SL.leapMonth(y) !== m) leap = false; // fall back to the regular month
    const monthDays = leap ? SL.leapDays(y) : SL.monthDays(y, m);
    if (!monthDays || monthDays <= 0) return null;
    d = Math.min(d, monthDays);
    const r = SL.lunar2solar(y, m, d, leap);
    if (!r || typeof r === "number" || !r.cYear) return null;
    return { y: r.cYear, m: r.cMonth, d: r.cDay };
  }

  function lunarLabel(record) {
    const m = Math.min(12, Math.max(1, normalizeInt(record.lunarMonth, 1)));
    const d = Math.min(30, Math.max(1, normalizeInt(record.lunarDay, 1)));
    const leap = record.lunarLeap ? "闰" : "";
    return `农历${leap}${MONTH_NAMES[m - 1]}月${DAY_NAMES[d - 1]}`;
  }

  function nextLunarOccurrence(record, today) {
    const month = normalizeInt(record.lunarMonth, NaN);
    const day = normalizeInt(record.lunarDay, NaN);
    if (!Number.isFinite(month) || !Number.isFinite(day)) return null;
    if (month < 1 || month > 12 || day < 1 || day > 30) return null;
    const todayLunar = solarToLunar(today.y, today.m, today.d);
    const startYear = todayLunar ? todayLunar.year : today.y;
    const repeat = normalizeRepeat(record.repeat);

    function make(year) {
      const solar = lunarToSolar(year, month, day, record.lunarLeap);
      if (!solar) return null;
      return { year, ymd: ymd(solar.y, solar.m, solar.d) };
    }

    if (repeat === "once") {
      const year = normalizeInt(record.lunarYear, startYear);
      const cand = make(year);
      if (!cand) return null;
      return { date: cand.ymd, occurrence: cand.ymd, lunarYear: cand.year };
    }

    for (let year = startYear; year <= startYear + 3; year++) {
      const cand = make(year);
      if (!cand) continue;
      if (cand.ymd >= ymd(today.y, today.m, today.d)) {
        return { date: cand.ymd, occurrence: cand.ymd, lunarYear: cand.year };
      }
    }
    return null;
  }

  function nextOccurrence(record, todayInput) {
    if (!record) return null;
    const today = typeof todayInput === "string" ? parseYmd(todayInput) : (todayInput || parseYmd(todayYmd()));
    if (!today) return null;
    const calendar = record.calendar === "lunar" ? "lunar" : "solar";
    let result = null;
    if (calendar === "lunar") {
      result = nextLunarOccurrence(record, today);
    } else {
      const date = nextSolarOccurrence(record, today);
      if (date) result = { date, occurrence: date };
    }
    if (!result) return null;
    const daysUntil = daysBetween(ymd(today.y, today.m, today.d), result.date);
    const repeat = normalizeRepeat(record.repeat);
    const expire = parseYmd(record.expireDate);
    const expired = !!(expire && result.date > ymd(expire.y, expire.m, expire.d));
    const label = calendar === "lunar"
      ? lunarLabel(record)
      : (repeat === "once" ? `公历 ${result.date}` : `公历 ${result.date.slice(5)}`);
    return {
      date: result.date,
      occurrence: result.occurrence,
      daysUntil,
      calendar,
      repeat,
      label,
      lunarYear: result.lunarYear || null,
      overdue: daysUntil < 0,
      expired,
    };
  }

  function formatCountdown(days) {
    const n = Math.trunc(Number(days));
    if (!Number.isFinite(n)) return "";
    if (n === 0) return "今天";
    if (n === 1) return "明天";
    if (n > 1) return `还有 ${n} 天`;
    return `已过期 ${-n} 天`;
  }

  function formatWeeksDays(days) {
    const n = Math.trunc(Number(days));
    if (!Number.isFinite(n) || n < 0) return "";
    if (n === 0) return "今天";
    const weeks = Math.floor(n / 7);
    const rest = n % 7;
    const parts = [];
    if (weeks) parts.push(`${weeks} 周`);
    if (rest) parts.push(`${rest} 天`);
    return `还有 ${parts.join(" ")}`;
  }

  function qingmingDate(year) {
    if (!SL || typeof SL.getTerm !== "function") return null;
    const day = Number(SL.getTerm(year, 7));
    return Number.isFinite(day) && day > 0 ? ymd(year, 4, day) : null;
  }

  function lunarFestivalDate(year, month, day) {
    const solar = lunarToSolar(year, month, day, false);
    return solar ? ymd(solar.y, solar.m, solar.d) : null;
  }

  function chinaHolidayDates(year) {
    return [
      { name: "元旦", date: ymd(year, 1, 1) },
      { name: "春节（正月初一）", date: lunarFestivalDate(year, 1, 1) },
      { name: "清明节（清明节气日）", date: qingmingDate(year) },
      { name: "劳动节", date: ymd(year, 5, 1) },
      { name: "端午节（农历五月初五）", date: lunarFestivalDate(year, 5, 5) },
      { name: "中秋节（农历八月十五）", date: lunarFestivalDate(year, 8, 15) },
      { name: "国庆节", date: ymd(year, 10, 1) },
    ].filter((item) => item.date);
  }

  function importantDates(todayInput) {
    const today = todayYmd(todayInput);
    const parsed = parseYmd(today);
    if (!parsed) return [];

    const holidayByDate = new Map();
    for (let year = parsed.y; year <= parsed.y + 1; year++) {
      for (const holiday of chinaHolidayDates(year)) {
        if (holiday.date < today) continue;
        const names = holidayByDate.get(holiday.date) || [];
        names.push(holiday.name);
        holidayByDate.set(holiday.date, names);
      }
    }
    const nextHolidayDate = Array.from(holidayByDate.keys()).sort()[0];
    const nextHoliday = nextHolidayDate ? [{
      date: nextHolidayDate,
      names: holidayByDate.get(nextHolidayDate),
      kind: "holiday",
    }] : [];

    // Only the first fixed date still in effect is shown.
    const nextFixed = ["2027-04-30", "2028-04-30", "2029-04-30"].find((date) => date >= today);
    const fixed = nextFixed ? [{ date: nextFixed, names: [`固定日期 ${nextFixed}`], kind: "fixed" }] : [];

    return nextHoliday.concat(fixed).map((item) => ({
      ...item,
      name: item.names.join("、"),
      daysUntil: daysBetween(today, item.date),
    })).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, "zh"));
  }

  function parseAdvanceDays(value) {
    const fallback = [7, 1, 0];
    let list = [];
    if (Array.isArray(value)) list = value;
    else if (typeof value === "string") list = value.split(/[\s,，、;；]+/).filter(Boolean);
    else if (value != null) list = [value];
    const out = [];
    for (const raw of list) {
      const n = Math.floor(Number(raw));
      if (Number.isFinite(n) && n >= 0 && n <= 3650 && !out.includes(n)) out.push(n);
    }
    out.sort((a, b) => b - a);
    return out.length ? out : fallback.slice();
  }

  return {
    todayYmd,
    parseYmd,
    ymd,
    addDays,
    daysBetween,
    daysInMonth,
    normalizeRepeat,
    solarToLunar,
    lunarToSolar,
    lunarLabel,
    nextOccurrence,
    formatCountdown,
    formatWeeksDays,
    qingmingDate,
    chinaHolidayDates,
    importantDates,
    parseAdvanceDays,
  };
});
