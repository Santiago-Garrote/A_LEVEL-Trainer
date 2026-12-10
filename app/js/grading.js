// Grades and cohort position from Cambridge's grade thresholds and results statistics (pack.grading,
// written by `papers.py grading`). Packs built before that have no grading and every function returns null.
//
// A mark is placed on a continuous grade scale: 0 = no marks, 1 = E, 2 = D, 3 = C, 4 = B, 5 = A, 6 = full marks.
// Thresholds are [max, A, B, C, D, E]; statistics are cumulative % of candidates: AS [a..e], A Level [A*, A..E].

const LETTERS = ["U", "E", "D", "C", "B", "A"];
export const GRADES = ["A*", "A", "B", "C", "D", "E"];
const RECENT = 2023; // the awarding standard returned to pre-Covid in June 2023

/** Interpolate y at x along points [[x, y], ...] sorted by x. */
function along(points, x) {
  if (x <= points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1], [x1, y1] = points[i];
    if (x <= x1) return x1 === x0 ? y1 : y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
  }
  return points.at(-1)[1];
}

/** [[mark, grade-scale position], ...] for a threshold row; grades with no threshold are left out. */
function markPoints([max, ...bounds]) {
  const pts = [[0, 0]];
  bounds.toReversed().forEach((b, i) => {
    if (b == null) return;
    if (b > pts.at(-1)[0]) pts.push([b, i + 1]);
    else if (b === pts.at(-1)[0] && pts.length > 1) pts.at(-1)[1] = i + 1; // two grades share a threshold: the higher one
  });
  if (max > pts.at(-1)[0]) pts.push([max, 6]);
  return pts;
}

export const scale = (mark, row) => along(markPoints(row), mark);
/** The mark (same units as row) needed to reach grade-scale position g. */
export const markFor = (g, row) => along(markPoints(row).map(([m, s]) => [s, m]), g);

/** Letter for a grade-scale position; A* only where the qualification has it (astar = its position). */
export function letter(g, astar = null) {
  if (astar != null && g >= astar) return "A*";
  return LETTERS[Math.max(0, Math.min(5, Math.floor(g + 1e-9)))];
}

/** Grade-scale position of a target grade letter. */
export const targetPosition = (grade, astar) => (grade === "A*" ? astar ?? 6 : 5 - GRADES.indexOf(grade) + 1);

/** Share of candidates (%) at or above grade-scale position g, from cumulative statistics. */
function topPercent(g, cum, astar) {
  const level = cum.length === 6 ? "al" : "as";
  const grades = level === "al" ? cum.slice(1) : cum; // A..E
  const pts = [[0, 100], ...grades.toReversed().map((p, i) => [i + 1, p])];
  if (level === "al" && astar != null && cum[0] != null) pts.push([astar, cum[0]]);
  pts.push([6, 0]);
  const clean = pts.filter(([, p]) => p != null).sort((a, b) => a[0] - b[0]);
  return Math.max(1, Math.round(along(clean, g)));
}

const sessionKey = (q) => `${q.session}${String(q.year % 100).padStart(2, "0")}`;
const SERIES = { m: "March", s: "June", w: "November" };
const sessionName = (key) => `${SERIES[key[0]]} 20${key.slice(1)}`;
const levelOf = (grading, component) => (grading.asComponents.includes(String(component)) ? "as" : "al");

/** Statistics for a session and level, else the latest of the same series, else the latest at all. */
function statsFor(grading, key, level) {
  if (grading.stats[key]?.[level]) return { key, cum: grading.stats[key][level] };
  const have = Object.keys(grading.stats).filter((k) => grading.stats[k][level])
    .sort((a, b) => a.slice(1).localeCompare(b.slice(1)) || a.localeCompare(b));
  const pick = have.filter((k) => k[0] === key[0]).at(-1) ?? have.at(-1);
  return pick ? { key: pick, cum: grading.stats[pick][level] } : null;
}

/**
 * A full paper's result: {grade, max, top, cohort} or null without thresholds for that paper.
 * top is the approximate % of candidates at or above this mark; cohort names the series it comes from.
 */
export function paperResult(pack, q, mark) {
  const g = pack.grading;
  const key = sessionKey(q);
  const row = g?.thresholds[key]?.[q.variant];
  if (!row) return null;
  const pos = scale(mark, row);
  const level = levelOf(g, q.component);
  const stats = statsFor(g, key, level);
  const astar = level === "al" ? g.astar[key] ?? null : null;
  return {
    grade: letter(pos), // there is no A* for a single paper
    max: row[0],
    thresholds: row,
    top: stats ? topPercent(pos, stats.cum, astar) : null,
    cohort: stats ? `${level === "as" ? "AS" : "A Level"} candidates, ${sessionName(stats.key)}` : null,
  };
}

/** Average threshold row for a component, as fractions of the maximum, over recent sessions (all if none recent). */
function typicalRow(grading, component) {
  const rows = (recent) => Object.entries(grading.thresholds)
    .filter(([key]) => !recent || 2000 + +key.slice(1) >= RECENT)
    .flatMap(([, comps]) => Object.entries(comps).filter(([v]) => v.replace(/^0/, "")[0] === String(component)).map(([, r]) => r))
    .filter((r) => r.slice(1).every((b) => b != null));
  const list = rows(true).length ? rows(true) : rows(false);
  if (!list.length) return null;
  const avg = (i) => list.reduce((a, r) => a + r[i] / r[0], 0) / list.length;
  return { row: [1, avg(1), avg(2), avg(3), avg(4), avg(5)], max: list.reduce((a, r) => a + r[0], 0) / list.length };
}

const MIN_MARKS = 15; // marks attempted on a paper before it counts towards a prediction

/**
 * Predicted grade from practice: each paper's score so far (latest attempt per question, weighted by marks)
 * placed against that paper's typical thresholds, then averaged weighted by paper size.
 * Returns null without grading data; papers lists every component with thresholds.
 */
export function predict(pack, questions, states, target = null) {
  const g = pack.grading;
  if (!g) return null;
  const papers = [];
  for (const c of Object.keys(pack.components)) {
    const typical = typicalRow(g, c);
    if (!typical) continue;
    let got = 0, out = 0, n = 0;
    for (const q of questions) {
      const st = states.get(q.id);
      if (String(q.component) !== c || !st) continue;
      const m = q.marks || 1;
      got += st.last * m;
      out += m;
      n++;
    }
    const enough = out >= MIN_MARKS;
    const ratio = out ? got / out : null;
    papers.push({ component: c, ratio, questions: n, enough, weight: typical.max, typical: typical.row,
      grade: enough ? letter(scale(ratio, typical.row)) : null, pos: enough ? scale(ratio, typical.row) : null });
  }
  const counted = papers.filter((p) => p.enough);
  const recentAstar = Object.entries(g.astar).filter(([k]) => 2000 + +k.slice(1) >= RECENT).map(([, v]) => v);
  const astarList = recentAstar.length ? recentAstar : Object.values(g.astar);
  const astar = astarList.length ? astarList.reduce((a, b) => a + b, 0) / astarList.length : null;
  // studying any A Level-only paper means the overall grade is an A Level one
  const level = counted.some((p) => levelOf(g, p.component) === "al") || (!counted.length && Object.keys(g.astar).length) ? "al" : "as";
  const useAstar = level === "al" ? astar : null;
  const targetPos = target ? targetPosition(target, useAstar) : null;
  for (const p of papers) p.needed = targetPos != null ? markFor(Math.min(targetPos, 6), p.typical) : null;
  if (!counted.length) return { papers, level, grade: null };
  const w = counted.reduce((a, p) => a + p.weight, 0);
  const pos = counted.reduce((a, p) => a + p.pos * p.weight, 0) / w;
  const stats = statsFor(g, "s99", level);
  return {
    papers, level, pos,
    grade: letter(pos, useAstar),
    top: stats ? topPercent(pos, stats.cum, useAstar) : null,
    cohort: stats ? `${level === "as" ? "AS" : "A Level"} candidates, ${sessionName(stats.key)}` : null,
    onTrack: targetPos != null ? pos >= targetPos : null,
  };
}
