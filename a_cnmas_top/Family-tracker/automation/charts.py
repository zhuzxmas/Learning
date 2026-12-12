"""Chart rendering for the annual summary report.

Returns PNG bytes so the caller can upload them to the blog ``images/`` folder
and reference them with Markdown image syntax. Uses the Agg backend (no display)
and the Microsoft YaHei font committed at the repo root for Chinese labels.
"""

import io
import os
import datetime as dt
import textwrap

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib import font_manager  # noqa: E402
from matplotlib.patches import Rectangle  # noqa: E402

# Consistent palette (this year = green accent blue-ish; last year = gray).
THIS_COLOR = "#2f6f4e"
PREV_COLOR = "#b8c2cc"
ACCENT = "#1d4ed8"
GAIN = "#26890D"
LOSS = "#D64550"
GRID = "#e5e7eb"

_FONT_CACHE = {"path": None, "loaded": False}


def _find_font():
    """Locate the repo's msyh.ttc by walking up from this file."""
    if _FONT_CACHE["loaded"]:
        return _FONT_CACHE["path"]
    _FONT_CACHE["loaded"] = True
    here = os.path.dirname(os.path.abspath(__file__))
    cur = here
    for _ in range(8):
        for name in ("msyh.ttc", "msyh.ttf"):
            candidate = os.path.join(cur, name)
            if os.path.exists(candidate):
                _FONT_CACHE["path"] = candidate
                try:
                    font_manager.fontManager.addfont(candidate)
                except Exception:
                    pass
                return candidate
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return None


def _apply_font():
    path = _find_font()
    if not path:
        return
    try:
        prop = font_manager.FontProperties(fname=path)
        plt.rcParams["font.family"] = prop.get_name()
    except Exception:
        pass
    plt.rcParams["axes.unicode_minus"] = False


def _finish(fig):
    buf = io.BytesIO()
    fig.tight_layout()
    fig.savefig(buf, format="png", dpi=130, bbox_inches="tight")
    plt.close(fig)
    return buf.getvalue()


def _empty(message="暂无数据"):
    fig, ax = plt.subplots(figsize=(8, 3.2))
    ax.axis("off")
    ax.text(0.5, 0.5, message, ha="center", va="center", fontsize=14, color="#888")
    return _finish(fig)


def _style(ax):
    ax.grid(axis="y", color=GRID, linewidth=0.8)
    ax.set_axisbelow(True)
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)


def _two_series_bars(values_this, values_prev, labels, title, ylabel, rotation=0):
    _apply_font()
    if not labels:
        return _empty()
    fig, ax = plt.subplots(figsize=(10, 4.2))
    n = len(labels)
    x = range(n)
    width = 0.4
    ax.bar([i - width / 2 for i in x], values_this, width, label="本年", color=THIS_COLOR)
    ax.bar([i + width / 2 for i in x], values_prev, width, label="上年", color=PREV_COLOR)
    ax.set_xticks(list(x))
    ax.set_xticklabels(labels, rotation=rotation, ha="right" if rotation else "center")
    ax.set_title(title, fontsize=13, pad=10)
    ax.set_ylabel(ylabel)
    _style(ax)
    ax.legend(frameon=False)
    return _finish(fig)


def _horizontal_bars(labels_this, values_this, values_prev, title, xlabel, top=10):
    _apply_font()
    if not labels_this:
        return _empty()
    pairs = list(zip(labels_this, values_this, values_prev))[:top]
    # keep ascending so the largest ends up at the top of a horizontal chart
    pairs = list(reversed(pairs))
    labels = [p[0] for p in pairs]
    cur = [p[1] for p in pairs]
    prev = [p[2] for p in pairs]
    fig, ax = plt.subplots(figsize=(10, max(3.2, 0.42 * len(labels) + 1.6)))
    y = range(len(labels))
    h = 0.4
    ax.barh([i + h / 2 for i in y], cur, h, label="本年", color=THIS_COLOR)
    ax.barh([i - h / 2 for i in y], prev, h, label="上年", color=PREV_COLOR)
    ax.set_yticks(list(y))
    ax.set_yticklabels(labels)
    ax.set_title(title, fontsize=13, pad=10)
    ax.set_xlabel(xlabel)
    ax.grid(axis="x", color=GRID, linewidth=0.8)
    ax.set_axisbelow(True)
    for side in ("top", "right"):
        ax.spines[side].set_visible(False)
    ax.legend(frameon=False, loc="lower right")
    return _finish(fig)


def expense_monthly(months_this, months_prev, title="支出月度趋势（本年 vs 上年）"):
    labels = [str(m) + "月" for m in range(1, 13)]
    return _two_series_bars(list(months_this), list(months_prev), labels, title, "金额（元）")


def expense_category(labels, values_this, values_prev, title, xlabel="金额（元）", top=10):
    return _horizontal_bars(labels, values_this, values_prev, title, xlabel, top=top)


def _money(value):
    value = float(value or 0)
    exact = (format(int(round(abs(value))), ",") if abs(value - round(value)) < 0.00001
             else format(abs(value), ",.2f"))
    sign = "-" if value < 0 else ""
    if abs(value) >= 10000:
        return "%s%.1f万（%s%s元）" % (sign, abs(value) / 10000, sign, exact)
    return "%s%s元" % (sign, exact)


def category_pie(values_by_name, title):
    """Render positive category composition and annotate negative adjustments."""
    _apply_font()
    items = sorted((str(name), float(value or 0))
                   for name, value in (values_by_name or {}).items())
    positive = sorted((item for item in items if item[1] > 0),
                      key=lambda item: (-item[1], item[0]))
    negative = sorted((item for item in items if item[1] < 0),
                      key=lambda item: (item[1], item[0]))
    if not positive:
        return None
    total = sum(value for _name, value in positive)
    height = max(4.8, 2.4 + len(positive) * 0.48 + (0.6 if negative else 0))
    fig, ax = plt.subplots(figsize=(12, height))
    colors = plt.get_cmap("tab20c")([index / max(1, len(positive))
                                      for index in range(len(positive))])
    wedges, labels = ax.pie(
        [value for _name, value in positive],
        labels=[str(index) for index in range(1, len(positive) + 1)],
        labeldistance=0.58,
        colors=colors,
        startangle=90,
        counterclock=False,
        textprops={"fontsize": 10, "fontweight": "bold", "color": "#1f2937"},
        wedgeprops={"linewidth": 1, "edgecolor": "white"},
    )
    legend = []
    for index, (name, value) in enumerate(positive, 1):
        wrapped = "\n".join(textwrap.wrap(name, width=18))
        legend.append("%d  %s  %s  %.1f%%" %
                      (index, wrapped, _money(value), value / total * 100))
    ax.legend(wedges, legend, loc="center left", bbox_to_anchor=(1.02, 0.5),
              frameon=False, fontsize=9, labelspacing=1.0, handlelength=1.2)
    ax.set_title(title, fontsize=14, pad=12)
    ax.axis("equal")
    if negative:
        note = "负值调整（不计入饼图）：" + "；".join(
            "%s %s" % (name, _money(value)) for name, value in negative)
        fig.text(0.02, 0.02, "\n".join(textwrap.wrap(note, width=85)),
                 ha="left", va="bottom", fontsize=9, color=LOSS)
    fig.subplots_adjust(right=0.62, bottom=0.13 if negative else 0.06)
    return _finish(fig)


def _slice_layout(nodes, x, y, width, height, vertical=True):
    visible = [node for node in nodes if float(node.get("areaCents") or 0) > 0]
    total = sum(float(node.get("areaCents") or 0) for node in visible)
    output, cursor = [], (x if vertical else y)
    for index, node in enumerate(visible):
        ratio = float(node.get("areaCents") or 0) / total if total else 0
        if vertical:
            size = x + width - cursor if index == len(visible) - 1 else width * ratio
            rect = (cursor, y, size, height)
        else:
            size = y + height - cursor if index == len(visible) - 1 else height * ratio
            rect = (x, cursor, width, size)
        output.append((node, rect))
        cursor += size
    return output


def expense_treemap(payload, title="年度三级支出总览"):
    """Render a deterministic three-level rectangle treemap fallback PNG."""
    _apply_font()
    root = (payload or {}).get("root") or {}
    if not any(node.get("areaCents", 0) > 0 for node in root.get("children") or []):
        return None
    fig, ax = plt.subplots(figsize=(13, 7.4))
    ax.set_xlim(0, 100)
    ax.set_ylim(0, 60)
    ax.axis("off")
    palette = plt.get_cmap("tab20")

    def draw(nodes, bounds, level, base_index=0):
        x, y, width, height = bounds
        for index, (node, rect) in enumerate(_slice_layout(
                nodes, x, y, width, height, vertical=(level % 2 == 1))):
            rx, ry, rw, rh = rect
            color_index = base_index if level > 1 else index
            base = palette((color_index * 2) % 20)
            lighten = min(0.55, 0.16 * max(0, level - 1))
            color = tuple(channel + (1 - channel) * lighten for channel in base[:3])
            ax.add_patch(Rectangle((rx, ry), rw, rh, facecolor=color,
                                   edgecolor="white", linewidth=max(0.8, 3.2 - level)))
            area = rw * rh
            label = str(node.get("label") or "未分类")
            if area > 45 and rw > 5 and rh > 3:
                text = label
                if area > 120:
                    text += "\n" + _money(float(node.get("netCents") or 0) / 100)
                ax.text(rx + 0.7, ry + rh - 0.8, text, ha="left", va="top",
                        fontsize=max(7, 11 - level), fontweight="bold" if level == 1 else "normal",
                        color="#172033", clip_on=True)
            children = node.get("children") or []
            if children and rw > 3 and rh > 3:
                pad = 0.6
                header = min(4.5, max(1.0, rh * 0.13)) if level <= 2 else 0
                child_bounds = (rx + pad, ry + pad, max(0, rw - 2 * pad),
                                max(0, rh - 2 * pad - header))
                if child_bounds[2] > 0 and child_bounds[3] > 0:
                    draw(children, child_bounds, level + 1, color_index)

    draw(root.get("children") or [], (0, 0, 100, 60), 1)
    ax.set_title(title, fontsize=15, pad=12)
    negative = payload.get("negativeOnly") or []
    if negative:
        note = "负值调整（不占面积）：" + "；".join(
            "%s %s" % (" › ".join(item.get("path") or []),
                        _money(float(item.get("netCents") or 0) / 100))
            for item in negative[:8])
        fig.text(0.02, 0.015, "\n".join(textwrap.wrap(note, width=100)),
                 ha="left", va="bottom", fontsize=8.5, color=LOSS)
    fig.subplots_adjust(bottom=0.11 if negative else 0.04)
    return _finish(fig)


def income_expense_net(months, income, expense, net, title="收入 / 支出 / 结余（月度）"):
    _apply_font()
    if not any(income) and not any(expense):
        return _empty()
    fig, ax = plt.subplots(figsize=(10, 4.2))
    x = range(len(months))
    width = 0.38
    ax.bar([i - width / 2 for i in x], income, width, label="收入", color=THIS_COLOR)
    ax.bar([i + width / 2 for i in x], expense, width, label="支出", color="#d99a3e")
    ax.plot(list(x), net, color=ACCENT, marker="o", linewidth=2, label="结余")
    ax.axhline(0, color="#999", linewidth=0.8)
    ax.set_xticks(list(x))
    ax.set_xticklabels([str(m) + "月" for m in months])
    ax.set_title(title, fontsize=13, pad=10)
    ax.set_ylabel("金额（元）")
    _style(ax)
    ax.legend(frameon=False, ncol=3)
    return _finish(fig)


def stock_event_pnl(events, title="股票逐笔已实现盈亏"):
    _apply_font()
    if not events:
        return _empty()
    values = [float(event.get("pnl") or 0) for event in events]
    kind_names = {"sale": "卖出", "dividend": "股息", "legacy": "清仓"}
    labels = ["%s %s %s %s #%s" % (
                  str(event.get("date") or "")[5:],
                  event.get("code") or "—",
                  str(event.get("account") or "—")[:8],
                  kind_names.get(event.get("kind"), "事件"),
                  str(event.get("transactionId") or event.get("closingTransactionId") or "—")[-5:])
              for event in events]
    fig, ax = plt.subplots(figsize=(max(10, len(events) * 0.48), 4.5))
    x = list(range(len(events)))
    colors = [GAIN if value >= 0 else LOSS for value in values]
    ax.bar(x, values, color=colors)
    ax.axhline(0, color="#999", linewidth=0.8)
    ax.set_xticks(x)
    ax.set_xticklabels(labels, rotation=45, ha="right")
    ax.set_title(title, fontsize=13, pad=10)
    ax.set_ylabel("金额（元）")
    _style(ax)
    return _finish(fig)


def word_cloud(frequencies):
    """Return deterministic PNG bytes, or None when optional support is absent."""
    useful = {word: count for word, count in (frequencies or {}).items() if count > 0}
    if len(useful) < 2 or sum(useful.values()) < 3:
        return None
    try:
        from wordcloud import WordCloud
    except ImportError:
        return None
    font_path = _find_font()
    if not font_path:
        return None
    cloud = WordCloud(width=1200, height=600, background_color="white",
                      font_path=font_path, random_state=42,
                      colormap="viridis").generate_from_frequencies(useful)
    buf = io.BytesIO()
    cloud.to_image().save(buf, format="PNG")
    return buf.getvalue()


def balance_trend(dates, balances, title="Celine 存钱罐余额走势"):
    _apply_font()
    if not dates:
        return _empty()
    fig, ax = plt.subplots(figsize=(10, 3.8))
    ax.plot(range(len(balances)), balances, color=THIS_COLOR, marker="o", linewidth=2)
    step = max(1, len(dates) // 10)
    ticks = list(range(0, len(dates), step))
    ax.set_xticks(ticks)
    ax.set_xticklabels([dates[i] for i in ticks], rotation=30, ha="right")
    ax.set_title(title, fontsize=13, pad=10)
    ax.set_ylabel("余额（元）")
    _style(ax)
    return _finish(fig)


def growth_lines(series, value_label, title):
    """series: {person: [(YYYY-MM-DD, value), ...]}."""
    _apply_font()
    if not any(series.values()):
        return _empty()
    fig, ax = plt.subplots(figsize=(10, 4.0))
    for person, points in series.items():
        if not points:
            continue
        xs = [dt.datetime.strptime(p[0], "%Y-%m-%d") for p in points]
        ys = [p[1] for p in points]
        ax.plot(xs, ys, marker="o", linewidth=2, label=person)
    fig.autofmt_xdate(rotation=30, ha="right")
    ax.set_title(title, fontsize=13, pad=10)
    ax.set_ylabel(value_label)
    _style(ax)
    ax.legend(frameon=False)
    return _finish(fig)


def simple_monthly(months_this, months_prev, title, ylabel, unit=""):
    labels = [str(m) + "月" for m in range(1, 13)]
    return _two_series_bars(list(months_this), list(months_prev), labels, title, ylabel)


def single_monthly(values, title, ylabel, unit=""):
    _apply_font()
    if not any(values):
        return _empty()
    fig, ax = plt.subplots(figsize=(10, 3.8))
    ax.bar(range(1, 13), list(values), color=THIS_COLOR)
    ax.set_xticks(list(range(1, 13)))
    ax.set_xticklabels([str(m) + "月" for m in range(1, 13)])
    ax.set_title(title, fontsize=13, pad=10)
    ax.set_ylabel(ylabel)
    _style(ax)
    return _finish(fig)
