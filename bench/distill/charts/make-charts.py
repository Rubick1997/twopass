# /// script
# requires-python = ">=3.10"
# dependencies = ["matplotlib>=3.8"]
# ///
"""Charts for the distilled-tier write-up. No API calls.

    uv run bench/distill/charts/make-charts.py        (from the repo root, after `twopass distill bench`)

Every number is computed from committed outputs:
  - bench/distill/results.csv            accuracy, cost and cascade routing (one row per tier and test row)
  - bench/distill/inheritance.json       per-intent teacher vs student accuracy
  - bench/distill/sonnet-test.summary.json   Sonnet's own accuracy on the test split
The asserts below pin those numbers to the ones published in bench/distill/README.md; if a re-run changes them,
the script stops instead of drawing charts that disagree with the text.
Writes bench/distill/charts/out/*.png at 1600x900 px.
"""

from __future__ import annotations

import csv
import json
import math
from collections import defaultdict
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.colors import to_rgb  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
DISTILL = ROOT / "bench" / "distill"
OUT = DISTILL / "charts" / "out"

HAIKU = "#E07A3F"
SONNET = "#7A5CC0"
TRUTH = "#2A9D8F"  # gold labels and Clef
INK = "#222222"
MUTED = "#666666"


def tint(color: str, amount: float = 0.55) -> tuple[float, float, float]:
    """Mix a colour with white: the lighter shade is ModernBERT, the solid one logistic regression."""
    r, g, b = to_rgb(color)
    return (r + (1 - r) * amount, g + (1 - g) * amount, b + (1 - b) * amount)


# ---------------------------------------------------------------- data

tiers: dict[str, list[dict]] = defaultdict(list)
with open(DISTILL / "results.csv", newline="") as f:
    for row in csv.DictReader(f):
        tiers[row["tier"]].append(row)


def accuracy(tier: str) -> float:
    rows = tiers[tier]
    return 100 * sum(r["correct"] == "1" for r in rows) / len(rows)


def cost_per_1k(tier: str) -> float:
    rows = tiers[tier]
    return 1000 * sum(float(r["cost_usd"] or 0) for r in rows) / len(rows)


def routing(tier: str) -> dict[str, tuple[float, float]]:
    """Cascade stage -> (share of rows %, accuracy on those rows %). Stage D is the student (MiniLM or ModernBERT)."""
    by = defaultdict(list)
    for r in tiers[tier]:
        by[r["stage"]].append(r["correct"] == "1")
    n = len(tiers[tier])
    return {s: (100 * len(v) / n, 100 * sum(v) / len(v)) for s, v in by.items()}


inherit = json.loads((DISTILL / "inheritance.json").read_text())
sonnet_test = json.loads((DISTILL / "sonnet-test.summary.json").read_text())

DATA = {
    "acc": {t: accuracy(t) for t in tiers},
    "cost": {t: cost_per_1k(t) for t in tiers},
    "haiku_itself": accuracy("A"),
    "sonnet_itself": 100 * sonnet_test["accuracy"],
    "route": {"E": routing("E"), "E-C": routing("E-C")},
}

# The numbers published in bench/distill/README.md and the article handoff.
EXPECTED_ACC = {"A": 77.9, "B": 94.5, "C": 77.7, "D": 74.2, "E": 93.6, "E-C": 93.6,
                "C-sonnet": 82.0, "D-sonnet": 80.2, "C-gold": 89.5, "D-gold": 88.2}
EXPECTED_COST = {"A": 0.030, "B": 0.408, "C": 0.0, "D": 0.0, "E": 0.372, "E-C": 0.355}
EXPECTED_ROUTE = {
    "E": {"D": (9.2, 95.0), "B": (87.2, 96.2), "A": (3.6, 28.6)},
    "E-C": {"D": (13.3, 94.1), "B": (82.9, 96.3), "A": (3.8, 33.1)},
}
EXPECTED_PEARSON = {"C": 0.92, "D": 0.92, "C-sonnet": 0.94, "D-sonnet": 0.92}

for t, v in EXPECTED_ACC.items():
    assert round(DATA["acc"][t], 1) == v, f"accuracy {t}: {DATA['acc'][t]:.2f} in results.csv, {v} published"
for t, v in EXPECTED_COST.items():
    assert round(DATA["cost"][t], 3) == v, f"cost {t}: {DATA['cost'][t]:.4f} in results.csv, {v} published"
assert round(DATA["haiku_itself"], 1) == 77.9
assert round(DATA["sonnet_itself"], 1) == 84.3, DATA["sonnet_itself"]
for t, stages in EXPECTED_ROUTE.items():
    for s, (share, acc) in stages.items():
        got = DATA["route"][t][s]
        assert (round(got[0], 1), round(got[1], 1)) == (share, acc), f"{t} stage {s}: {got}, published {share, acc}"


def pearson(xs: list[float], ys: list[float]) -> float:
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    return sxy / math.sqrt(sxx * syy)


for t, v in EXPECTED_PEARSON.items():
    pts = inherit[t]["intents"]
    r = pearson([p["teacherTrainAccuracy"] for p in pts], [p["studentTestAccuracy"] for p in pts])
    assert len(pts) == 77, (t, len(pts))
    assert round(r, 2) == v == round(inherit[t]["pearson"], 2), f"pearson {t}: {r:.3f}, published {v}"

# ---------------------------------------------------------------- style

plt.rcParams.update({
    "font.family": "DejaVu Sans",
    "font.size": 17,
    "axes.titlesize": 24,
    "axes.titleweight": "bold",
    "axes.titlelocation": "left",
    "axes.titlepad": 18,
    "axes.labelsize": 17,
    "axes.labelcolor": INK,
    "axes.edgecolor": "#999999",
    "axes.spines.top": False,
    "axes.spines.right": False,
    "xtick.color": MUTED,
    "ytick.color": MUTED,
    "axes.grid": True,
    "axes.grid.axis": "y",
    "grid.color": "#E5E5E5",
    "grid.linewidth": 1,
    "figure.facecolor": "white",
    "axes.facecolor": "white",
    "savefig.facecolor": "white",
})
SIZE = (8, 4.5)  # inches; at 200 dpi this is 1600x900 px
DPI = 200


def save(fig, name: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    fig.savefig(OUT / name, dpi=DPI)  # fixed size, no bbox_inches: every PNG is exactly 1600x900
    plt.close(fig)
    print(f"wrote {OUT.relative_to(ROOT) / name}")


pct = lambda v: f"{v:.1f}%"  # noqa: E731


def title(fig, text: str, size: float = 21) -> None:
    """The takeaway, left-aligned at the figure edge, shrunk until it fits the width."""
    t = fig.text(0.02, 0.965, text, ha="left", va="top", fontsize=size, fontweight="bold", color=INK)
    renderer = fig.canvas.get_renderer()
    while t.get_window_extent(renderer).width > 0.96 * fig.bbox.width and size > 12:
        size -= 0.5
        t.set_fontsize(size)

# ---------------------------------------------------------------- chart 1: accuracy vs cost

fig, ax = plt.subplots(figsize=SIZE)
fig.subplots_adjust(left=0.12, right=0.97, top=0.84, bottom=0.15)
title(fig, "No free lunch in the corner")
ax.add_patch(plt.Rectangle((0, 90), 0.1, 10, color=TRUTH, alpha=0.08, lw=0))
ax.text(0.005, 98.6, "where we wanted to be", fontsize=13, color=TRUTH, va="top")
points = [
    # tier, label, colour, label offset (points), alignment
    ("A", "Haiku on every row", HAIKU, (8, 16), "left"),
    ("B", "Clef on every row", TRUTH, (6, 18), "right"),
    ("C", "Log. regression, Haiku labels", HAIKU, (12, -12), "left"),
    ("D", "ModernBERT, Haiku labels", tint(HAIKU), (12, -12), "left"),
    ("E", "ModernBERT → Clef → Haiku", tint(TRUTH, 0.35), (4, -20), "right"),
    ("E-C", "Log. regression → Clef → Haiku", tint(TRUTH, 0.35), (-14, 0), "right"),
]
for t, label, color, off, ha in points:
    x, y = DATA["cost"][t], DATA["acc"][t]
    ax.scatter([x], [y], s=150, color=color, edgecolor="white", linewidth=1.5, zorder=3)
    ax.annotate(f"{label}  {pct(y)}", (x, y), xytext=off, textcoords="offset points", ha=ha, va="center",
                fontsize=13, color=INK)
ax.set_xlim(-0.01, 0.45)
ax.set_ylim(70, 100)
ax.set_xlabel("Cost per 1,000 rows (USD)")
ax.set_ylabel("Test accuracy (%)")
ax.xaxis.set_major_formatter(lambda v, _: f"${v:.2f}")
save(fig, "1-accuracy-vs-cost.png")

# ---------------------------------------------------------------- chart 2: accuracy by label source

fig, ax = plt.subplots(figsize=SIZE)
fig.subplots_adjust(left=0.1, right=0.97, top=0.84, bottom=0.12)
title(fig, "The labels mattered. The model barely did.")
groups = [("Haiku labels", "", HAIKU), ("Sonnet labels", "-sonnet", SONNET), ("Gold labels", "-gold", TRUTH)]
width = 0.36
for i, (name, suffix, color) in enumerate(groups):
    for j, (student, shade) in enumerate([("C", color), ("D", tint(color))]):
        v = DATA["acc"][student + suffix]
        x = i + (j - 0.5) * width
        ax.bar(x, v - 60, width * 0.92, bottom=60, color=shade, zorder=2)
        ax.text(x, v - 0.6, pct(v), ha="center", va="top", fontsize=13.5, color="white" if j == 0 else INK, zorder=4)
        if i == 0:
            ax.text(x, 61, "Log. reg." if j == 0 else "ModernBERT", ha="center", va="bottom", fontsize=11.5,
                    color="white" if j == 0 else INK, rotation=90)
    teacher = {0: ("Haiku itself", DATA["haiku_itself"]), 1: ("Sonnet itself", DATA["sonnet_itself"])}.get(i)
    if teacher:
        ax.hlines(teacher[1], i - 0.45, i + 0.45, colors=color, linestyles="--", linewidth=2, zorder=3)
        ax.text(i, teacher[1] + 1.2, f"{teacher[0]}: {pct(teacher[1])}", ha="center", fontsize=13, color=color)
ax.set_xticks(range(3), [g[0] for g in groups])
ax.tick_params(axis="x", length=0, labelsize=16, labelcolor=INK)
ax.set_ylim(60, 95)
ax.set_ylabel("Test accuracy (%, axis from 60)")
save(fig, "2-accuracy-by-label-source.png")

# ---------------------------------------------------------------- chart 3: per-intent inheritance


def inheritance_panel(ax, tier: str, color, panel_title: str | None, label_size: float, name_outlier: bool = True) -> None:
    pts = inherit[tier]["intents"]
    xs = [100 * p["teacherTrainAccuracy"] for p in pts]
    ys = [100 * p["studentTestAccuracy"] for p in pts]
    ax.plot([0, 100], [0, 100], ls="--", color="#BBBBBB", lw=1.2, zorder=1)
    ax.scatter(xs, ys, s=40, color=color, alpha=0.75, edgecolor="white", linewidth=0.6, zorder=2)
    ax.set_xlim(-3, 103)
    ax.set_ylim(-3, 103)
    ax.grid(axis="both")
    ax.text(4, 96, f"Pearson r = {inherit[tier]['pearson']:.2f}", fontsize=label_size, color=INK, va="top")
    gp = next(p for p in pts if p["intent"] == "get_physical_card")
    if name_outlier:
        ax.annotate("get_physical_card", (100 * gp["teacherTrainAccuracy"], 100 * gp["studentTestAccuracy"]),
                    xytext=(14, 10), textcoords="offset points", fontsize=label_size * 0.85, color=MUTED,
                    arrowprops={"arrowstyle": "-", "color": MUTED, "lw": 0.8})
    if panel_title:
        ax.set_title(panel_title, fontsize=label_size, fontweight="normal", pad=6)


fig, ax = plt.subplots(figsize=SIZE)
fig.subplots_adjust(left=0.12, right=0.97, top=0.84, bottom=0.15)
inheritance_panel(ax, "C", HAIKU, None, 15)
title(fig, "Where the teacher is wrong, the student is wrong")
ax.set_xlabel("Haiku's label accuracy on the training rows (%)")
ax.set_ylabel("Student's test accuracy (%)")
ax.text(102, 4, "77 intents · logistic regression on Haiku labels", ha="right", fontsize=12, color=MUTED)
save(fig, "3-per-intent-inheritance.png")

fig, axes = plt.subplots(2, 2, figsize=SIZE, sharex=True, sharey=True)
fig.subplots_adjust(left=0.09, right=0.98, top=0.82, bottom=0.12, hspace=0.38, wspace=0.08)
title(fig, "Where the teacher is wrong, the student is wrong")
panels = [("C", HAIKU, "Log. regression, Haiku labels"), ("D", tint(HAIKU, 0.3), "ModernBERT, Haiku labels"),
          ("C-sonnet", SONNET, "Log. regression, Sonnet labels"), ("D-sonnet", tint(SONNET, 0.3), "ModernBERT, Sonnet labels")]
for a, (tier, color, panel) in zip(axes.flat, panels):
    inheritance_panel(a, tier, color, panel, 11, name_outlier=False)
    a.tick_params(labelsize=10)
fig.supxlabel("Teacher's label accuracy on the training rows (%)", fontsize=12, y=0.02)
fig.supylabel("Student's test accuracy (%)", fontsize=12, x=0.01)
save(fig, "3b-per-intent-all-pairs.png")

# ---------------------------------------------------------------- chart 4: who answers in the cascade

fig, ax = plt.subplots(figsize=SIZE)
fig.subplots_adjust(left=0.2, right=0.95, top=0.82, bottom=0.12)
title(fig, "The student only gets the easy 9–13%")
ax.grid(False)
ax.spines[["left", "bottom"]].set_visible(False)
bars = [("E", "ModernBERT\nfirst", tint(HAIKU, 0.3)), ("E-C", "Log. regression\nfirst", HAIKU)]
for yi, (tier, name, student_color) in enumerate(bars):
    y = 1 - yi
    left = 0.0
    for stage, label, color in [("D", "Student", student_color), ("B", "Clef", TRUTH), ("A", "Haiku", "#B5532A")]:
        share, acc = DATA["route"][tier][stage]
        ax.barh(y, share, left=left, height=0.55, color=color, edgecolor="white", linewidth=1.5)
        text = f"{label}\n{pct(share)} · {pct(acc)} right"
        if stage == "B":
            ax.text(left + share / 2, y, text, ha="center", va="center", fontsize=13, color="white")
        elif stage == "D":
            ax.annotate(text, (left + share / 2, y + 0.28), xytext=(0, 14), textcoords="offset points", ha="left",
                        va="bottom", fontsize=12, color=INK, arrowprops={"arrowstyle": "-", "color": MUTED, "lw": 0.8})
        else:
            ax.annotate(text, (left + share / 2, y + 0.28), xytext=(-4, 14), textcoords="offset points", ha="right",
                        va="bottom", fontsize=12, color=INK, arrowprops={"arrowstyle": "-", "color": MUTED, "lw": 0.8})
        left += share
ax.set_yticks([1, 0], [b[1] for b in bars])
ax.tick_params(axis="y", length=0, labelsize=14, labelcolor=INK)
ax.set_xlim(0, 100)
ax.set_ylim(-0.45, 1.75)
ax.set_xticks([0, 25, 50, 75, 100], ["0%", "25%", "50%", "75%", "100%"])
ax.tick_params(axis="x", labelsize=12)
ax.set_xlabel("Share of test messages, held to the 95% promise", fontsize=13)
save(fig, "4-cascade-who-answers.png")
