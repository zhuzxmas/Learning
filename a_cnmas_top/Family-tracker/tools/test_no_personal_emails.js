const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SELF = path.basename(__filename);
const EXTENSIONS = new Set([
  ".js", ".html", ".css", ".py", ".md", ".yml", ".yaml",
  ".json", ".ps1", ".txt", ".toml", ".example",
]);
const SKIP_DIRS = new Set(["node_modules", ".git", "static"]);
const FORBIDDEN = [
  /zhuzx2006/i,
  /sandycrystal/i,
  /ihavedreams/i,
  /celinemas/i,
  /celine_mas/i,
  /@outlook\.com/i,
  /@msn\.com/i,
  // @cnmas.top is a shared domain (the app explicitly treats the whole domain
  // as the user's own); only concrete local parts above are treated as leaks.
];

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (entry.name !== SELF && EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
}

const files = [];
walk(ROOT, files);

const offenders = [];
for (const file of files) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    if (FORBIDDEN.some((pattern) => pattern.test(line))) {
      offenders.push(`${path.relative(ROOT, file)}:${index + 1}: ${line.trim()}`);
    }
  });
}

assert.deepEqual(offenders, [], "personal email addresses must not be committed:\n" + offenders.join("\n"));
console.log(`no-personal-email test passed (${files.length} files scanned)`);
