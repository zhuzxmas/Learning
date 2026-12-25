(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PeriodTracker = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DAY_MS = 86400000;

  function ymd(y, m, d) {
    return String(y).padStart(4, "0") + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
  }

  function normalizeDate(y, m, d) {
    y = Number(y); m = Number(m); d = Number(d);
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) ||
        y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return "";
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return "";
    return ymd(y, m, d);
  }

  function parseDatePrefix(line) {
    const text = String(line || "").trim();
    let match = text.match(/^(\d{4})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})(.*)$/);
    if (!match) match = text.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?(.*)$/);
    if (!match) return null;
    const date = normalizeDate(match[1], match[2], match[3]);
    return date ? { date, rest: match[4] || "" } : null;
  }

  function cleanNote(value) {
    let note = String(value || "").trim().replace(/^[:：\-–—]+\s*/, "");
    note = note.replace(/^period\s*record\b\s*/i, "").trim();
    const wrapped = note.match(/^\((.*)\)$/s) || note.match(/^（(.*)）$/s);
    if (wrapped) note = wrapped[1].trim();
    return note;
  }

  function isBreakMarker(line) {
    return /pregnan|怀孕|孕期/i.test(String(line || ""));
  }

  function parseImport(text) {
    const records = [];
    const invalid = [];
    const duplicates = [];
    const seen = new Set();
    let excludeNext = false;
    String(text || "").split(/\r?\n/).forEach((raw, index) => {
      const line = raw.trim();
      if (!line) return;
      if (isBreakMarker(line)) { excludeNext = true; return; }
      const parsed = parseDatePrefix(line);
      if (!parsed) { invalid.push({ line: index + 1, text: raw }); return; }
      if (seen.has(parsed.date)) {
        duplicates.push({ line: index + 1, date: parsed.date, text: raw });
        return;
      }
      seen.add(parsed.date);
      records.push({
        date: parsed.date,
        note: cleanNote(parsed.rest),
        excludePreviousInterval: excludeNext,
        line: index + 1,
      });
      excludeNext = false;
    });
    return { records, invalid, duplicates };
  }

  function daysBetween(a, b) {
    const pa = String(a || "").split("-").map(Number);
    const pb = String(b || "").split("-").map(Number);
    if (pa.length !== 3 || pb.length !== 3) return NaN;
    return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / DAY_MS);
  }

  function intervalRows(records) {
    const sorted = (Array.isArray(records) ? records : []).slice()
      .filter((record) => parseDatePrefix(String(record.date || "") + " "))
      .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return sorted.map((record, index) => {
      const previous = index ? sorted[index - 1] : null;
      const days = previous && !record.excludePreviousInterval
        ? daysBetween(previous.date, record.date) : null;
      return { record, previous, days: Number.isFinite(days) && days > 0 ? days : null };
    });
  }

  function statistics(records) {
    return statisticsFromRows(intervalRows(records));
  }

  function statisticsFromRows(rows) {
    const values = (Array.isArray(rows) ? rows : []).map((row) => row.days).filter((value) => value != null);
    if (!values.length) return { count: 0, average: null, median: null, min: null, max: null };
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return {
      count: values.length,
      average: values.reduce((sum, value) => sum + value, 0) / values.length,
      median,
      min: sorted[0],
      max: sorted[sorted.length - 1],
    };
  }

  function rowsInRange(records, start, end) {
    const lo = String(start || "");
    const hi = String(end || "");
    return intervalRows(records).filter((row) =>
      (!lo || row.record.date >= lo) && (!hi || row.record.date <= hi));
  }

  function representativeIndexes(length, maximum) {
    const count = Math.max(0, Math.floor(Number(length) || 0));
    const limit = Math.max(0, Math.floor(Number(maximum) || 0));
    if (!count || !limit) return [];
    if (count <= limit) return Array.from({ length: count }, (_, index) => index);
    if (limit === 1) return [count - 1];
    const picked = new Set();
    for (let i = 0; i < limit; i++) {
      picked.add(Math.round(i * (count - 1) / (limit - 1)));
    }
    return [...picked].sort((a, b) => a - b);
  }

  return {
    normalizeDate, parseDatePrefix, cleanNote, parseImport, daysBetween,
    intervalRows, statistics, statisticsFromRows, rowsInRange, representativeIndexes,
  };
});
