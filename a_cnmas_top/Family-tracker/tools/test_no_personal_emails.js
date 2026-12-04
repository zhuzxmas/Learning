const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const EXTENSIONS = new Set([
  ".js", ".html", ".css", ".py", ".md", ".yml", ".yaml",
  ".json", ".ps1", ".txt", ".toml", ".example",
]);
const SKIP_DIRS = new Set(["node_modules", ".git", "static"]);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// Documentation/test placeholders and public service senders. Anything else
// (including the owner's personal mail providers) fails the guard.
const ALLOWED_DOMAINS = new Set([
  "example.com", "example.org", "example.net", "example.test",
  "cnmas.test",
  "b.com", "d.com",
  "microsoft.com", "rails.com.cn",
  "cmbchina.com", "message.cmbchina.com",
]);

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (EXTENSIONS.has(path.extname(entry.name).toLowerCase())
               && !entry.name.endsWith(".min.js")) {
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
    const matches = line.match(EMAIL_RE);
    if (!matches) return;
    for (const address of matches) {
      const domain = address.split("@").pop().toLowerCase();
      if (!ALLOWED_DOMAINS.has(domain)) {
        offenders.push(`${path.relative(ROOT, file)}:${index + 1}: ${address}`);
      }
    }
  });
}

assert.deepEqual(offenders, [], "personal email addresses must not be committed:\n" + offenders.join("\n"));
console.log(`no-personal-email test passed (${files.length} files scanned)`);
