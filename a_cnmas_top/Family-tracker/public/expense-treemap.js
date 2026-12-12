(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ExpenseTreemap = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const NS = "http://www.w3.org/2000/svg";
  const COLORS = ["#2f6f4e", "#2563eb", "#d97706", "#7c3aed", "#0891b2", "#be123c", "#4d7c0f", "#9333ea"];

  function money(cents) {
    const value = Number(cents) / 100;
    const exact = Math.abs(value).toLocaleString("zh-CN", {
      minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
      maximumFractionDigits: 2,
    });
    const sign = value < 0 ? "-" : "";
    if (Math.abs(value) >= 10000) return `${sign}${(Math.abs(value) / 10000).toFixed(1)}万（${sign}${exact}元）`;
    return `${sign}${exact}元`;
  }

  function validate(payload) {
    if (!payload || payload.schema !== "family-tracker/expense-treemap" || payload.version !== 1 ||
        payload.currency !== "CNY" || payload.unit !== "cent") throw new Error("不支持的支出图数据格式");
    let count = 0;
    const ids = new Set();
    function node(value, depth) {
      if (!value || depth > 3 || typeof value.id !== "string" || ids.has(value.id) ||
          typeof value.label !== "string" || value.label.length > 100) throw new Error("支出图节点无效");
      ids.add(value.id); count++;
      if (count > 500) throw new Error("支出图分类过多");
      for (const key of ["positiveCents", "adjustmentCents", "netCents", "areaCents"]) {
        if (!Number.isSafeInteger(value[key])) throw new Error("支出图金额无效");
      }
      const children = value.children || [];
      if (!Array.isArray(children) || children.length > 100) throw new Error("支出图子分类无效");
      children.forEach((child) => node(child, depth + 1));
      const expectedArea = children.length
        ? children.reduce((sum, child) => sum + child.areaCents, 0)
        : Math.max(value.netCents, 0);
      if (value.areaCents !== expectedArea ||
          value.netCents !== value.positiveCents + value.adjustmentCents) throw new Error("支出图金额不一致");
    }
    node(payload.root, 0);
    return payload;
  }

  function layout(nodes, x, y, width, height, vertical) {
    const visible = (nodes || []).filter((node) => node.areaCents > 0);
    const total = visible.reduce((sum, node) => sum + node.areaCents, 0);
    let cursor = vertical ? x : y;
    return visible.map((node, index) => {
      const ratio = node.areaCents / total;
      let rect;
      if (vertical) {
        const size = index === visible.length - 1 ? x + width - cursor : width * ratio;
        rect = { x: cursor, y, width: size, height }; cursor += size;
      } else {
        const size = index === visible.length - 1 ? y + height - cursor : height * ratio;
        rect = { x, y: cursor, width, height: size }; cursor += size;
      }
      return { node, rect };
    });
  }

  function render(host, raw) {
    const payload = validate(raw);
    if (!payload.root.children || !payload.root.children.some((node) => node.areaCents > 0)) throw new Error("暂无正净支出数据");
    const doc = host.ownerDocument;
    const chart = doc.createElement("div"); chart.className = "expense-treemap-chart";
    const svg = doc.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "0 0 1000 560");
    svg.setAttribute("role", "group");
    svg.setAttribute("aria-label", `${payload.year} 年三级支出构成`);
    chart.appendChild(svg);
    const detail = doc.createElement("section"); detail.className = "expense-treemap-detail"; detail.setAttribute("aria-live", "polite");
    chart.appendChild(detail);
    let selected = null;
    const rootTotal = payload.root.areaCents || 1;

    function show(node, path, parent) {
      if (selected) { selected.classList.remove("selected"); selected.setAttribute("aria-pressed", "false"); }
      selected = node._element || null;
      if (selected) { selected.classList.add("selected"); selected.setAttribute("aria-pressed", "true"); }
      detail.replaceChildren();
      const heading = doc.createElement("strong"); heading.textContent = path.join(" › ") || "全部支出";
      const rows = [
        ["净支出", money(node.netCents)], ["正向支出", money(node.positiveCents)],
        ["负值调整", money(node.adjustmentCents)],
        ["占全年可视支出", `${(node.areaCents / rootTotal * 100).toFixed(1)}%`],
      ];
      if (parent && parent.areaCents > 0) rows.push([`占上级“${parent.label}”`, `${(node.areaCents / parent.areaCents * 100).toFixed(1)}%`]);
      const dl = doc.createElement("dl");
      rows.forEach(([term, value]) => { const dt = doc.createElement("dt"); dt.textContent = term; const dd = doc.createElement("dd"); dd.textContent = value; dl.append(dt, dd); });
      detail.append(heading, dl);
    }

    function draw(nodes, bounds, level, path, parent, colorIndex) {
      layout(nodes, bounds.x, bounds.y, bounds.width, bounds.height, level % 2 === 1).forEach((entry, index) => {
        const node = entry.node, rect = entry.rect;
        const group = doc.createElementNS(NS, "g"); group.classList.add("expense-treemap-region", `level-${level}`);
        group.setAttribute("role", "button"); group.setAttribute("tabindex", "0"); group.setAttribute("aria-pressed", "false");
        group.setAttribute("aria-label", `${[...path, node.label].join("，")}，${money(node.netCents)}`);
        node._element = group;
        const box = doc.createElementNS(NS, "rect");
        for (const [key, value] of Object.entries(rect)) box.setAttribute(key, value);
        const base = COLORS[level === 1 ? index % COLORS.length : colorIndex % COLORS.length];
        box.setAttribute("fill", base); box.setAttribute("fill-opacity", String(Math.min(0.94, 0.62 + level * 0.1)));
        group.appendChild(box);
        if (rect.width * rect.height > 9000 && rect.width > 70 && rect.height > 34) {
          const text = doc.createElementNS(NS, "text"); text.setAttribute("x", rect.x + 8); text.setAttribute("y", rect.y + 18);
          const name = doc.createElementNS(NS, "tspan"); name.textContent = node.label; name.setAttribute("x", rect.x + 8);
          text.appendChild(name);
          if (rect.width * rect.height > 18000) { const amount = doc.createElementNS(NS, "tspan"); amount.textContent = money(node.netCents).split("（")[0]; amount.setAttribute("x", rect.x + 8); amount.setAttribute("dy", "17"); text.appendChild(amount); }
          group.appendChild(text);
        }
        const select = (event) => { if (event) event.preventDefault(); show(node, [...path, node.label], parent); };
        group.addEventListener("click", select);
        group.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") select(event); });
        svg.appendChild(group);
        if (node.children && rect.width > 8 && rect.height > 8) draw(node.children, {
          x: rect.x + 3, y: rect.y + 3, width: Math.max(0, rect.width - 6), height: Math.max(0, rect.height - 6),
        }, level + 1, [...path, node.label], node, level === 1 ? index : colorIndex);
      });
    }
    draw(payload.root.children, { x: 0, y: 0, width: 1000, height: 560 }, 1, [], payload.root, 0);
    host.prepend(chart);
    show(payload.root, ["全部支出"], null);
    return chart;
  }

  return { money, validate, layout, render };
});
