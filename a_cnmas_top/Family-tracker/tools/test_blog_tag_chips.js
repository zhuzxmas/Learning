// Verifies the blog tag editor chips: plain text chips with an × delete,
// click text toggles selection for the current post, × removes the tag from
// the shared candidate list (and deselects it), plus the add input remains.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const app = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../public/index.html"), "utf8");
const css = fs.readFileSync(path.join(__dirname, "../public/style.css"), "utf8");

function sourceOf(name) {
  const match = app.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?^\\}`, "m"));
  assert.ok(match, "missing function " + name);
  return match[0];
}

function fakeEl(tag) {
  const el = {
    tagName: tag, children: [], className: "", textContent: "", title: "", type: "",
    attrs: {}, onclick: null,
    appendChild(c) { this.children.push(c); return c; },
    setAttribute(k, v) { this.attrs[k] = v; },
    get innerHTML() { return ""; },
    set innerHTML(v) { if (v === "") this.children = []; },
  };
  return el;
}

const options = fakeEl("div");
const newInput = { value: "" };
let remoteTags = ["旅行", "家庭"];
const deleted = [];
const saved = [];
const statuses = [];
const sandbox = {
  console: { warn() {}, log() {} },
  els: { blogTagOptions: options, blogTagNewInput: newInput },
  document: { createElement: (tag) => fakeEl(tag) },
  blogTagCandidates: ["旅行", "家庭"],
  blogTagsEtag: "etag",
  blogSelectedTags: new Set(["旅行"]),
  blogNormalizeTags: (v) => (Array.isArray(v) ? v : String(v || "").split(/[,;，；]/)).map((t) => String(t).trim()).filter(Boolean),
  blogDeleteTagCandidate: async (tag) => {
    deleted.push(tag);
    remoteTags = remoteTags.filter((x) => x !== tag);
    sandbox.blogTagCandidates = sandbox.blogTagCandidates.filter((x) => x !== tag);
    sandbox.blogRenderTagOptions();
  },
  blogSaveTagCandidates: async () => { saved.push([...sandbox.blogTagCandidates]); },
  setStatus: (msg, kind) => statuses.push({ msg, kind }),
};
vm.createContext(sandbox);
vm.runInContext(
  sourceOf("blogRenderTagOptions") + "\n" + sourceOf("blogAddTagCandidate") +
  "\nthis.api = { blogRenderTagOptions, blogAddTagCandidate };", sandbox);

(async () => {
  sandbox.blogSelectedTags = new Set(["旅行"]);
  sandbox.api.blogRenderTagOptions();
  // One chip per tag, selected chip styled, both have an × delete button.
  assert.equal(options.children.length, 2);
  const byText = (t) => options.children.find((c) => c.children[0].textContent === t);
  assert.equal(byText("家庭").className, "blog-tag-chip");
  const chip = byText("旅行");
  assert.ok(chip, "selected tag chip exists");
  assert.equal(chip.className, "blog-tag-chip selected");
  assert.equal(chip.children.length, 2, "chip has label + delete");
  assert.equal(chip.children[0].attrs["aria-pressed"], "true");
  assert.equal(chip.children[1].textContent, "×");

  // Clicking the text toggles selection without touching the candidate list.
  chip.children[0].onclick();
  assert.equal(sandbox.blogSelectedTags.has("旅行"), false, "click text deselects");
  const chip2 = options.children.find((c) => c.children[0].textContent === "旅行");
  assert.equal(chip2.className, "blog-tag-chip", "deselected style");
  assert.equal(chip2.children[0].attrs["aria-pressed"], "false");
  chip2.children[0].onclick();
  assert.equal(sandbox.blogSelectedTags.has("旅行"), true, "click text selects again");
  assert.deepEqual(deleted, [], "toggle never deletes the candidate");

  // Clicking × deletes the candidate tag and deselects it in this post.
  const chip3 = options.children.find((c) => c.children[0].textContent === "旅行");
  await chip3.children[1].onclick.call({}, { stopPropagation() {} });
  assert.deepEqual(deleted, ["旅行"]);
  assert.equal(sandbox.blogSelectedTags.has("旅行"), false, "deleted tag is removed from this post");
  assert.deepEqual(remoteTags, ["家庭"]);
  assert.equal(options.children.length, 1, "deleted tag disappears from the chips");
  assert.equal(options.children[0].children[0].textContent, "家庭");

  // Add input still adds a tag, selects it, and saves candidates.
  newInput.value = "新标签";
  await sandbox.api.blogAddTagCandidate();
  assert.equal(newInput.value, "");
  assert.equal(sandbox.blogSelectedTags.has("新标签"), true);
  assert.deepEqual(saved.at(-1), ["家庭", "新标签"]);
  const added = options.children.find((c) => c.children[0].textContent === "新标签");
  assert.equal(added.className, "blog-tag-chip selected");

  // Markup and CSS: no dropdown toggle/panel anymore; chips + add input remain.
  assert.ok(html.includes('class="blog-tag-editor" id="blogTagSelect"'));
  assert.ok(html.includes('class="blog-tag-chips" id="blogTagOptions"'));
  assert.ok(html.includes('id="blogTagNewInput"'));
  assert.ok(html.includes('id="blogTagAddBtn"'));
  assert.ok(!html.includes("blogTagToggle"));
  assert.ok(!html.includes("blogTagPanel"));
  assert.match(css, /\.blog-tag-chips \{[^}]*flex-wrap: wrap;/);
  assert.match(css, /\.blog-tag-chip\.selected \{[^}]*background: #eff6ff;/);
  assert.match(css, /\.blog-tag-chip-delete \{[^}]*color: #b42318;/);
  assert.ok(!css.includes(".blog-tag-panel"));
  assert.ok(!css.includes(".blog-tag-option"));
  // Wiring: no panel click-outside handler, toggle uses stopPropagation on ×.
  assert.ok(!app.includes("blogTagToggle"));
  assert.ok(!app.includes("blogTagPanel"));
  assert.match(sourceOf("blogDeleteTagCandidate"), /blogRenderTagOptions\(\)/);
  console.log("blog tag chips tests passed");
})();
