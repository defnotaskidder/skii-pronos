// Skii prono engine — quantitative core.
//
// 1. Market: bookmaker odds → fair probabilities (power de-vig removes the margin and the
//    favourite/long-shot bias better than plain normalisation).
// 2. Goals: fit a Dixon-Coles Poisson model (home & away expected goals) to those fair
//    probabilities, so every other market (double chance, BTTS, team totals, handicaps,
//    exact scores…) is priced consistently from one score matrix.
// 3. Stats: an independent expected-goals estimate from the league table (attack/defence
//    rates vs league average) and recent form, blended in at a small weight. Where it
//    disagrees with the market, that disagreement is the "edge".
// 4. Selection: score every market by probability and value, pick the best, grade the
//    confidence honestly. Live: re-price from the current score, minute and red cards.

import { hockeyAnalyse, hockeyLive } from "./hockey";
import { isNfl, nflAnalyse, nflLive, nflSettle } from "./nfl";
import { blendGoals, modelGoals } from "./soccer";

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const round = (x, n = 3) => Math.round(x * 10 ** n) / 10 ** n;

// ---------- market maths ----------
export function devig(odds) {
  const inv = odds.map((o) => (o && o > 1 ? 1 / o : 0));
  if (inv.some((x) => x === 0)) return null;
  const book = inv.reduce((a, b) => a + b, 0);
  if (book <= 1) return inv.map((x) => x / book);
  // power method: find k with sum(p_i^k) = 1
  let lo = 1, hi = 3;
  for (let i = 0; i < 50; i++) {
    const k = (lo + hi) / 2;
    const s = inv.reduce((a, p) => a + p ** k, 0);
    if (s > 1) lo = k; else hi = k;
  }
  const k = (lo + hi) / 2;
  return inv.map((p) => p ** k);
}
export const margin = (odds) => odds.reduce((a, o) => a + 1 / o, 0) - 1;

// ---------- Poisson / Dixon-Coles ----------
const MAXG = 10;

// Poisson probabilities 0..MAXG by recurrence (no pow/factorial per cell).
function pmf(l) {
  const p = new Array(MAXG + 1);
  p[0] = Math.exp(-l);
  for (let k = 1; k <= MAXG; k++) p[k] = p[k - 1] * l / k;
  return p;
}

export function matrix(lh, la, rho = -0.07) {
  const ph = pmf(lh), pa = pmf(la);
  const m = [];
  let sum = 0;
  for (let i = 0; i <= MAXG; i++) {
    const row = new Array(MAXG + 1);
    for (let j = 0; j <= MAXG; j++) {
      let p = ph[i] * pa[j];
      if (i < 2 && j < 2) {
        if (i === 0 && j === 0) p *= 1 - lh * la * rho;
        else if (i === 0) p *= 1 + lh * rho;
        else if (j === 0) p *= 1 + la * rho;
        else p *= 1 - rho;
      }
      row[j] = p > 0 ? p : 0;
      sum += row[j];
    }
    m[i] = row;
  }
  for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) m[i][j] /= sum;
  return m;
}

function sumWhere(m, f) {
  let s = 0;
  for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) if (f(i, j)) s += m[i][j];
  return s;
}
const outcome = (m) => ({ h: sumWhere(m, (i, j) => i > j), d: sumWhere(m, (i, j) => i === j), a: sumWhere(m, (i, j) => i < j) });

// Find expected goals that reproduce the market's 1X2 (and total, when known).
export function fitGoals(p1x2, over) {
  const err = (lh, la) => {
    const m = matrix(lh, la);
    let h = 0, d = 0, a = 0, o = 0;
    for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) {
      const p = m[i][j];
      if (i > j) h += p; else if (i === j) d += p; else a += p;
      if (over && i + j > over.line) o += p;
    }
    let e = 0;
    if (p1x2) e += (h - p1x2.h) ** 2 + (d - p1x2.d) ** 2 + (a - p1x2.a) ** 2;
    if (over) e += 1.5 * (o - over.p) ** 2;
    return e;
  };
  // coarse-to-fine grid: 0.2 → 0.05 → 0.01 (≈640 evaluations instead of ≈1800)
  let best = [1.4, 1.1], be = Infinity;
  const scan = (h0, h1, a0, a1, step) => {
    for (let lh = h0; lh <= h1 + 1e-9; lh += step) for (let la = a0; la <= a1 + 1e-9; la += step) {
      if (lh <= 0.05 || la <= 0.05) continue;
      const e = err(lh, la); if (e < be) { be = e; best = [lh, la]; }
    }
  };
  scan(0.2, 4.2, 0.2, 4.2, 0.2);
  scan(best[0] - 0.2, best[0] + 0.2, best[1] - 0.2, best[1] + 0.2, 0.05);
  scan(best[0] - 0.05, best[0] + 0.05, best[1] - 0.05, best[1] + 0.05, 0.01);
  return { lh: best[0], la: best[1], fitError: be };
}

// Expected goals from a rating gap (Elo from lib/ratings.js): 400 points ≈ 85% win chance.
export function ratingGoals(home, away) {
  if (!home || !away) return null;
  const conf = Math.min(home.games, away.games) / 15; // 0..1, trust grows with games played
  if (conf < 0.2) return null;
  const diff = (home.rating + 60 - away.rating) / 400; // ±1 = big gap
  const base = 1.3;
  return { lh: base * Math.exp(0.55 * diff), la: base * Math.exp(-0.55 * diff), weight: Math.min(1, conf) * 0.35 };
}

// ---------- stats model (league table + form) ----------
const formPoints = (form) => {
  if (!form) return null;
  const f = form.slice(-5).toUpperCase().split("").filter((c) => "WDL".includes(c));
  if (!f.length) return null;
  return f.reduce((a, c) => a + (c === "W" ? 3 : c === "D" ? 1 : 0), 0) / f.length; // 0..3
};

export function statsGoals(ev, table, ratings = null) {
  const H = table?.[ev.home?.id], A = table?.[ev.away?.id];
  const rows = Object.values(table || {}).filter((r) => r.gp > 0);
  let lh = 1.45, la = 1.15, basis = "league average";
  if (H?.gp >= 3 && A?.gp >= 3 && rows.length >= 6) {
    const gp = rows.reduce((a, r) => a + r.gp, 0);
    const avg = rows.reduce((a, r) => a + r.gf, 0) / gp; // goals per team per game
    const att = (r) => (r.gf / r.gp) / avg, def = (r) => (r.ga / r.gp) / avg;
    // shrink small samples toward average
    const w = (r) => clamp(r.gp / 12, 0.25, 0.85);
    const shrink = (x, r) => 1 + (x - 1) * w(r);
    lh = avg * 1.12 * shrink(att(H), H) * shrink(def(A), A);
    la = avg * 0.89 * shrink(att(A), A) * shrink(def(H), H);
    basis = "league table";
  }
  const fh = formPoints(ev.home?.form), fa = formPoints(ev.away?.form);
  if (fh !== null && fa !== null) {
    const swing = clamp((fh - fa) * 0.06, -0.18, 0.18);
    lh *= 1 + swing; la *= 1 - swing;
    basis += " + form";
  }
  // learned team ratings (Elo from every finished game): blended in as they gain history
  const rg = ratingGoals(ratings?.home, ratings?.away);
  if (rg) {
    lh = lh * (1 - rg.weight) + rg.lh * rg.weight;
    la = la * (1 - rg.weight) + rg.la * rg.weight;
    basis += " + ratings";
  }
  return { lh: clamp(lh, 0.2, 4), la: clamp(la, 0.2, 4), basis, table: basis.startsWith("league table") };
}

// ---------- market table ----------
function ahProb(m, line, side) {
  // Asian handicap on `side` with handicap `line` (e.g. home -0.5). Quarter lines split.
  const frac = Math.abs(line * 4) % 2 === 1;
  if (frac) {
    const a = ahProb(m, line - 0.25, side), b = ahProb(m, line + 0.25, side);
    return { p: (a.p + b.p) / 2, v: (a.v + b.v) / 2 };
  }
  const diff = (i, j) => (side === "home" ? i - j : j - i) + line;
  return { p: sumWhere(m, (i, j) => diff(i, j) > 0), v: sumWhere(m, (i, j) => diff(i, j) === 0) };
}

export function soccerMarkets(m, names, rates = null) {
  const { h, d, a } = outcome(m);
  const H = names.home, A = names.away;
  const mk = (key, group, label, p, v = 0) => ({ key, group, label, p: round(p, 4), v: round(v, 4) });
  const list = [
    mk("1", "1X2", `${H} win`, h), mk("X", "1X2", "Draw", d), mk("2", "1X2", `${A} win`, a),
    mk("1X", "Double chance", `${H} or draw`, h + d), mk("X2", "Double chance", `${A} or draw`, a + d), mk("12", "Double chance", "No draw", h + a),
    mk("DNB1", "Draw no bet", `${H} (DNB)`, h, d), mk("DNB2", "Draw no bet", `${A} (DNB)`, a, d),
  ];
  for (const L of [0.5, 1.5, 2.5, 3.5, 4.5]) {
    const o = sumWhere(m, (i, j) => i + j > L);
    list.push(mk(`O${L}`, "Goals", `Over ${L}`, o), mk(`U${L}`, "Goals", `Under ${L}`, 1 - o));
  }
  const btts = sumWhere(m, (i, j) => i > 0 && j > 0);
  list.push(mk("BTTS_Y", "Both teams score", "BTTS — Yes", btts), mk("BTTS_N", "Both teams score", "BTTS — No", 1 - btts));
  for (const L of [0.5, 1.5]) {
    const ho = sumWhere(m, (i) => i > L), ao = sumWhere(m, (_, j) => j > L);
    list.push(mk(`HO${L}`, "Team goals", `${H} over ${L}`, ho), mk(`AO${L}`, "Team goals", `${A} over ${L}`, ao));
  }
  list.push(
    mk("H_CS", "Clean sheet", `${H} clean sheet`, sumWhere(m, (_, j) => j === 0)),
    mk("A_CS", "Clean sheet", `${A} clean sheet`, sumWhere(m, (i) => i === 0)),
    mk("1_O1.5", "Combo", `${H} win & over 1.5`, sumWhere(m, (i, j) => i > j && i + j > 1)),
    mk("2_O1.5", "Combo", `${A} win & over 1.5`, sumWhere(m, (i, j) => j > i && i + j > 1)),
    mk("1X_U3.5", "Combo", `${H} or draw & under 3.5`, sumWhere(m, (i, j) => i >= j && i + j < 4)),
    mk("X2_U3.5", "Combo", `${A} or draw & under 3.5`, sumWhere(m, (i, j) => j >= i && i + j < 4)),
  );
  // result × goals and result × both-teams-score combinations (1xBet lists them all); keys read
  // "<result>_<O|U><line>" and "<result>_BTTS<Y|N>", settled from the final score (lib/settle.js)
  const RES = [["1", `${H} win`, (i, j) => i > j], ["2", `${A} win`, (i, j) => j > i], ["1X", `${H} or draw`, (i, j) => i >= j], ["X2", `${A} or draw`, (i, j) => j >= i], ["12", "No draw", (i, j) => i !== j]];
  const have = new Set(list.map((x) => x.key));
  for (const [rk, rl, rf] of RES) {
    for (const [gk, gl, gf] of [["O1.5", "over 1.5", (t) => t > 1.5], ["O2.5", "over 2.5", (t) => t > 2.5], ["U3.5", "under 3.5", (t) => t < 3.5], ["U4.5", "under 4.5", (t) => t < 4.5]]) {
      const key = `${rk}_${gk}`;
      if (!have.has(key)) list.push(mk(key, "Combo", `${rl} & ${gl}`, sumWhere(m, (i, j) => rf(i, j) && gf(i + j))));
    }
    list.push(mk(`${rk}_BTTSY`, "Combo", `${rl} & both teams score`, sumWhere(m, (i, j) => rf(i, j) && i > 0 && j > 0)));
    if (rk !== "12") list.push(mk(`${rk}_BTTSN`, "Combo", `${rl} & not both score`, sumWhere(m, (i, j) => rf(i, j) && !(i > 0 && j > 0))));
  }
  list.push(mk("BTTSY_O2.5", "Combo", "Both teams score & over 2.5", sumWhere(m, (i, j) => i > 0 && j > 0 && i + j > 2.5)),
    mk("BTTSN_U2.5", "Combo", "Not both score & under 2.5", sumWhere(m, (i, j) => !(i > 0 && j > 0) && i + j < 2.5)));
  for (const line of [-1.5, -1, -0.5, 0.5, 1, 1.5]) {
    const hp = ahProb(m, line, "home"), ap = ahProb(m, -line, "away");
    const s = (x) => (x > 0 ? `+${x}` : `${x}`);
    list.push(mk(`AH1${s(line)}`, "Handicap", `${H} ${s(line)}`, hp.p, hp.v), mk(`AH2${s(-line)}`, "Handicap", `${A} ${s(-line)}`, ap.p, ap.v));
  }
  // team totals: unders and a third line
  for (const L of [0.5, 1.5]) list.push(mk(`HU${L}`, "Team goals", `${H} under ${L}`, sumWhere(m, (i) => i < L)), mk(`AU${L}`, "Team goals", `${A} under ${L}`, sumWhere(m, (_, j) => j < L)));
  list.push(mk("HO2.5", "Team goals", `${H} over 2.5`, sumWhere(m, (i) => i > 2.5)), mk("AO2.5", "Team goals", `${A} over 2.5`, sumWhere(m, (_, j) => j > 2.5)));
  // exact number of goals, odd/even total
  for (let n = 0; n <= 4; n++) list.push(mk(`TG${n}`, "Exact goals", `Exactly ${n} goals`, sumWhere(m, (i, j) => i + j === n)));
  list.push(mk("TG5+", "Exact goals", "5+ goals", sumWhere(m, (i, j) => i + j >= 5)));
  const odd = sumWhere(m, (i, j) => (i + j) % 2 === 1);
  list.push(mk("ODD", "Odd/Even", "Odd goals", odd), mk("EVEN", "Odd/Even", "Even goals", 1 - odd));
  // winning margin
  for (const [side, nm] of [["1", H], ["2", A]]) {
    const mg = (f) => sumWhere(m, (i, j) => f(side === "1" ? i - j : j - i));
    list.push(mk(`WM${side}-1`, "Winning margin", `${nm} by 1`, mg((x) => x === 1)), mk(`WM${side}-2`, "Winning margin", `${nm} by 2`, mg((x) => x === 2)), mk(`WM${side}-3`, "Winning margin", `${nm} by 3+`, mg((x) => x >= 3)));
  }
  // correct score: the 12 likeliest
  const cs = [];
  for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) cs.push([i, j, m[i][j]]);
  cs.sort((x, y) => y[2] - x[2]);
  for (const [i, j, p] of cs.slice(0, 12)) list.push(mk(`CS${i}-${j}`, "Correct score", `Correct score ${i}-${j}`, p));
  // goal order, half-time and HT/FT. Shown for analysis only (info): grading them needs the
  // half-time score or the order of goals, which the results feed doesn't keep.
  if (rates?.lh > 0 && rates?.la > 0) {
    const { lh, la } = rates, none = m[0][0], share = (x) => (1 - none) * x / (lh + la);
    const info = (o) => ({ ...o, info: true });
    list.push(info(mk("FG1", "First goal", `${H} scores first`, share(lh))), info(mk("FG2", "First goal", `${A} scores first`, share(la))), info(mk("FGN", "First goal", "No goal", none)));
    list.push(info(mk("LG1", "Last goal", `${H} scores last`, share(lh))), info(mk("LG2", "Last goal", `${A} scores last`, share(la))));
    // about 45% of goals come before the break; the halves are treated as independent
    const K = 7, h1 = pmf(lh * 0.45), a1 = pmf(la * 0.45), h2 = pmf(lh * 0.55), a2 = pmf(la * 0.55);
    const res = (x) => (x > 0 ? 0 : x === 0 ? 1 : 2);
    const ht = [0, 0, 0], hf = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < K; i++) for (let j = 0; j < K; j++) {
      const p1 = h1[i] * a1[j];
      ht[res(i - j)] += p1;
      for (let k = 0; k < K; k++) for (let l = 0; l < K; l++) hf[res(i - j)][res(i + k - j - l)] += p1 * h2[k] * a2[l];
    }
    list.push(info(mk("HT1", "Half-time", `${H} win (HT)`, ht[0])), info(mk("HTX", "Half-time", "Draw (HT)", ht[1])), info(mk("HT2", "Half-time", `${A} win (HT)`, ht[2])));
    const who = [H, "X", A];
    for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) list.push(info(mk(`HF${"1X2"[x]}${"1X2"[y]}`, "Half-time/Full-time", `${who[x]} / ${who[y]} (HT/FT)`, hf[x][y])));
  }
  const scores = [];
  for (let i = 0; i <= 5; i++) for (let j = 0; j <= 5; j++) scores.push({ score: `${i}-${j}`, p: round(m[i][j], 4) });
  scores.sort((x, y) => y.p - x.p);
  return { list, scores: scores.slice(0, 6) };
}

// The Poisson score matrix, fitted to a bookmaker's 1X2 and total, predicts too many blanks: on
// 36,370 games with a closing line a side scored at least once 1.3 points more often than the
// matrix said, both sides scored 1.7 points more often, and 0-0 came 1 point less often. The gap
// has the same sign in the training seasons and in the hold-out one (2025-26), and correcting it
// there lowered the log loss of every one of these markets. Shifts on the logit scale, fitted on
// all of those games (standard errors 0.011–0.020); each "no" side moves the opposite way, so a
// pair still adds up to 1. Applied to games a bookmaker prices only — a game read by the strength
// model alone has its own learned corrections (lib/calibration.js).
const TEAM_H = 0.074, TEAM_A = 0.069, ANY_GOAL = 0.137, BOTH = 0.071;
const SCORING_SHIFT = {
  "O0.5": ANY_GOAL, "U0.5": -ANY_GOAL, TG0: -ANY_GOAL,
  "HO0.5": TEAM_H, "HU0.5": -TEAM_H, A_CS: -TEAM_H, "X2_BTTSN": -TEAM_H, // home side scores / is kept out ("away or draw & not both score" is the same event)
  "AO0.5": TEAM_A, "AU0.5": -TEAM_A, H_CS: -TEAM_A, "1X_BTTSN": -TEAM_A,
  BTTS_Y: BOTH, BTTS_N: -BOTH, "BTTSY_O2.5": 0.078,
  "1_BTTSY": 0.052, "2_BTTSY": 0.033, "1X_BTTSY": 0.059, "X2_BTTSY": 0.044, "12_BTTSY": 0.054,
};
function applyScoringShift(list) {
  for (const m of list) {
    const d = SCORING_SHIFT[m.key];
    if (!d || !(m.p > 0.003 && m.p < 0.997)) continue;
    m.p = round(1 / (1 + Math.exp(-(Math.log(m.p / (1 - m.p)) + d))), 4);
  }
}

// Attach real bookmaker prices to model markets.
function attachBook(list, odds) {
  if (!odds) return;
  const set = (key, price, src = odds.provider) => {
    const m = list.find((x) => x.key === key);
    if (m && price > 1) { m.odds = price; m.book = src; }
  };
  set("1", odds.home); set("X", odds.draw); set("2", odds.away);
  if (odds.total?.line !== undefined) { set(`O${odds.total.line}`, odds.total.over); set(`U${odds.total.line}`, odds.total.under); }
  if (odds.spread?.line !== undefined) {
    const s = (x) => (x > 0 ? `+${x}` : `${x}`);
    set(`AH1${s(odds.spread.line)}`, odds.spread.home); set(`AH2${s(-odds.spread.line)}`, odds.spread.away);
    // DraftKings soccer "spread +0.5" is the same bet as double chance
    if (odds.spread.line === 0.5) set("1X", odds.spread.home);
    if (odds.spread.line === -0.5) set("X2", odds.spread.away);
  }
  for (const [k, v] of Object.entries(odds.extra || {})) set(k, v.price, v.book);
}

// ---------- evaluation ----------
const ASSUMED_MARGIN = 0.06; // when no book price is known, assume a typical 6% book margin
export function enrich(mkt) {
  // fair price: p·odds + void = 1  →  odds = (1 − void) / p
  const fair = mkt.p > 0 ? (1 - (mkt.v || 0)) / Math.max(mkt.p, 1e-6) : null;
  const est = !mkt.odds;
  const odds = mkt.odds || (fair ? Math.max(1.01, round(fair / (1 + ASSUMED_MARGIN), 2)) : null);
  // expected value per unit: win pays odds, void returns stake
  const ev = odds ? mkt.p * odds + mkt.v - 1 : null;
  // probability of not losing the stake (void counts as safe)
  const safe = mkt.p + mkt.v;
  return { ...mkt, fair: fair ? round(fair, 2) : null, odds: odds ? round(odds, 2) : null, estimated: est, ev: ev !== null ? round(ev, 4) : null, safe: round(safe, 4) };
}

export function tierFor(p, ev, quality) {
  let t = p >= 0.82 && ev >= -0.03 ? "High" : p >= 0.72 ? "Med-High" : p >= 0.6 ? "Medium" : p >= 0.45 ? "Low" : "Skip";
  if (quality === "model") t = { High: "Med-High", "Med-High": "Med-High", Medium: "Medium", Low: "Low", Skip: "Skip" }[t]; // trained model, no price to check it against
  if (quality === "stats") t = { High: "Medium", "Med-High": "Medium", Medium: "Low", Low: "Low", Skip: "Skip" }[t];
  if (quality === "blind" && t !== "Skip") t = "Low"; // league averages only: nothing team-specific behind the number
  if (quality === "partial" && t === "High") t = "Med-High";
  return t;
}
export const TIER_RANK = { High: 4, "Med-High": 3, Medium: 2, Low: 1, Skip: 0 };

// Markets a pick or a coupon leg may use when no bookmaker prices that market (≈ estimated price):
// the standard ones every book lists at a price close to the model's fair one. Exotic lines
// ("team over 0.5", "under 4.5", exact goals…) are shown for analysis but never picked unpriced.
export const STANDARD = new Set(["1", "2", "1X", "X2", "12", "DNB1", "DNB2", "O1.5", "U1.5", "O2.5", "U2.5", "O3.5", "U3.5", "BTTS_Y", "BTTS_N",
  "HO1.5", "AO1.5", "HU1.5", "AU1.5", "1_O1.5", "2_O1.5", "1X_U3.5", "X2_U3.5"]);
// Big-odds builds may also take these unpriced (1xBet lists every one of them): the result × goals
// and result × BTTS combinations, team totals, clean sheets and the outer goal lines.
const WIDE_RE = /^(1|2|1X|X2|12)_(O1\.5|O2\.5|U3\.5|U4\.5|BTTSY|BTTSN)$|^BTTSY_O2\.5$|^BTTSN_U2\.5$|^(H|A)(O|U)(0\.5|1\.5|2\.5)$|^(H|A)_CS$|^(O|U)(0\.5|4\.5)$|^(CR|YC|SO)/;
export const pickableWide = (m) => !m.info && !!m.odds && (!m.estimated || STANDARD.has(m.key) && !m.key.startsWith("AH") || WIDE_RE.test(m.key));
// The family a market belongs to, so a slip isn't twelve times the same bet.
export const marketFamily = (key) => (/^CR/.test(key) ? "corners" : /^YC/.test(key) ? "cards" : /^SO/.test(key) ? "shots" : /_(O|U|BTTS)|^BTTS[YN]_/.test(key) ? "combo" : /^(O|U)\d/.test(key) ? "goals" : /^(H|A)(O|U)|_CS$/.test(key) ? "team" : /^BTTS/.test(key) ? "btts" : /^AH/.test(key) ? "handicap" : /^(1X|X2|12|DNB)/.test(key) ? "double" : "result");
export const pickable = (m) => !m.info && !!m.odds && (!m.estimated || (STANDARD.has(m.key) && !m.key.startsWith("AH")));

// Choose the best market for a profile. `safe` = highest chance at a playable price,
// `value` = biggest edge with a fair chance, `balanced` = blend, `banker` = a heavy favourite's
// real price below the usual 1.20 floor (Man City at 1.11): the honest pick when nothing playable
// is safe, instead of a coin-flip "Over 3.5". A market with a real price comes first: an
// estimated one only wins when it is clearly safer (and never below 1.30).
export function choose(markets, mode = "safe", { onlyPriced = false } = {}) {
  const pool = markets.filter((m) => {
    if (!pickable(m) || (onlyPriced && m.estimated)) return false;
    if (m.key === "X") return mode === "value"; // a draw is never a "safe" pick
    return true;
  });
  const hasPriced = pool.some((m) => !m.estimated);
  const score = (m) => {
    const ev = m.ev ?? 0;
    const pricePenalty = m.estimated ? (hasPriced ? 0.06 : 0.015) : 0;
    const minOdds = m.estimated ? 1.3 : 1.2;
    // a refund (draw no bet, whole-number lines) is worth half a win here, so "not losing" doesn't dress a 50 % win up as 77 %
    const chance = m.p + 0.5 * (m.v || 0);
    if (mode === "safe") {
      if (m.odds < minOdds || chance < 0.66) return -Infinity;
      return chance + 0.9 * ev + 0.05 * Math.log(m.odds) - pricePenalty;
    }
    if (mode === "banker") {
      if (m.estimated || m.v > 0.001 || m.odds < 1.05 || chance < 0.8) return -Infinity;
      return chance + 0.05 * Math.log(m.odds);
    }
    if (mode === "value") {
      if (m.p < 0.4 || m.odds < 1.5 || m.odds > 4.5 || m.estimated) return -Infinity;
      return ev * Math.sqrt(m.p);
    }
    if (m.odds < Math.max(1.35, minOdds) || m.p < 0.55) return -Infinity;
    return m.p * 0.6 + ev + 0.08 * Math.log(m.odds) - pricePenalty;
  };
  const ranked = pool.map((m) => ({ m, s: score(m) })).filter((x) => x.s > -Infinity).sort((a, b) => b.s - a.s);
  return ranked.map((x) => x.m);
}

// ---------- 2-way sports (NBA, NFL, NHL, MLB) ----------
function twoWayMarkets(ev, names) {
  const o = ev.odds;
  const list = [];
  // labels say what the price covers: these moneylines include overtime (and the NHL shootout),
  // unlike the default regulation-time 1X2 on 1xBet
  const win = { hockey: " win (incl. OT & SO)", basketball: " win (incl. OT)", football: " win (incl. OT)" }[ev.sport] || " win";
  const unit = ev.sport === "basketball" ? " pts" : "";
  if (o?.home && o?.away) {
    const f = devig([o.home, o.away]);
    if (f) list.push({ key: "1", group: "Winner", label: `${names.home}${win}`, p: round(f[0], 4), v: 0, odds: o.home, book: o.provider },
      { key: "2", group: "Winner", label: `${names.away}${win}`, p: round(f[1], 4), v: 0, odds: o.away, book: o.provider });
  }
  if (o?.total?.over && o?.total?.under) {
    const f = devig([o.total.over, o.total.under]);
    if (f) list.push({ key: `O${o.total.line}`, group: "Total", label: `Over ${o.total.line}${unit}`, p: round(f[0], 4), v: 0, odds: o.total.over, book: o.provider },
      { key: `U${o.total.line}`, group: "Total", label: `Under ${o.total.line}${unit}`, p: round(f[1], 4), v: 0, odds: o.total.under, book: o.provider });
  }
  if (o?.spread?.home && o?.spread?.away) {
    const f = devig([o.spread.home, o.spread.away]);
    const s = (x) => (x > 0 ? `+${x}` : `${x}`);
    if (f) list.push({ key: `AH1${s(o.spread.line)}`, group: "Spread", label: `${names.home} ${s(o.spread.line)}`, p: round(f[0], 4), v: 0, odds: o.spread.home, book: o.provider },
      { key: `AH2${s(-o.spread.line)}`, group: "Spread", label: `${names.away} ${s(-o.spread.line)}`, p: round(f[1], 4), v: 0, odds: o.spread.away, book: o.provider });
  }
  return list;
}

// ---------- full analysis of one event ----------
// `ctx` (hockey): season team statistics and rest days from lib/board.js.
export function analyse(ev, table = {}, ratings = null, ctx = null) {
  const names = { home: ev.home?.short || ev.home?.name || "Home", away: ev.away?.short || ev.away?.name || "Away" };
  if (!ev.home || !ev.away) return null;

  if (ev.sport === "hockey") return hockeyAnalyse(ev, table, ratings, ctx);
  if (isNfl(ev)) return nflAnalyse(ev, table, ratings, ctx);

  if (ev.sport !== "soccer") {
    const list = twoWayMarkets(ev, names).map(enrich);
    if (!list.length) return { quality: "none", markets: [], pick: null, value: null };
    const pick = choose(list, "safe")[0] || choose(list, "balanced")[0] || null;
    const fav = list.filter((m) => m.group === "Winner").sort((a, b) => b.p - a.p)[0];
    return {
      quality: "market", probs: fav ? { h: list.find((m) => m.key === "1")?.p, a: list.find((m) => m.key === "2")?.p } : null,
      markets: list, pick: pick ? { ...pick, tier: tierFor(pick.p, pick.ev ?? 0, "market") } : null,
      value: null, notes: [],
    };
  }

  const o = ev.odds;
  let mkt = null, over = null, quality = "stats";
  if (o?.home && o?.draw && o?.away) {
    const f = devig([o.home, o.draw, o.away]);
    if (f) { mkt = { h: f[0], d: f[1], a: f[2] }; quality = "partial"; }
  }
  if (o?.total?.over && o?.total?.under) {
    const f = devig([o.total.over, o.total.under]);
    if (f) { over = { line: o.total.line, p: f[0] }; if (mkt) quality = "market"; }
  }

  const stats = statsGoals(ev, table, ratings);
  // the trained strength model (lib/soccer.js): both clubs' learnt attack / defence, the
  // competition's rate and home edge; null for a club it has never seen
  const dc = modelGoals(ev, ratings, ctx?.leagues || null);
  const trained = !!dc && dc.nMin >= 3;
  let lh, la, fitError = null, basis, weight = null;
  if (mkt) {
    const fit = fitGoals(mkt, over);
    fitError = fit.fitError;
    if (trained) {
      // the market's implied expected goals, pulled toward the model's by the weight the trainer fitted for this league tier
      const b = blendGoals(fit, dc, ev.league);
      lh = b.lh; la = b.la; weight = round(b.w, 3);
      basis = `${o.provider} odds (de-vigged) + trained model`;
    } else {
      // markets are sharp; the table model nudges, it does not override
      const w = stats.table ? 0.18 : 0.08;
      lh = fit.lh * (1 - w) + stats.lh * w;
      la = fit.la * (1 - w) + stats.la * w;
      basis = `${o.provider} odds (de-vigged) + ${stats.basis}`;
    }
  } else if (trained && dc.nMin >= 10) {
    lh = dc.lh; la = dc.la; basis = "trained model"; quality = "model";
  } else if (trained) {
    // a club with a handful of games: the model's figure, graded like a table read
    lh = dc.lh; la = dc.la; basis = "trained model (few games)"; quality = "stats";
  } else {
    lh = stats.lh; la = stats.la; basis = stats.basis;
    quality = stats.table ? "stats" : "blind";
  }
  const m = matrix(lh, la);
  const { list, scores } = soccerMarkets(m, names, { lh, la });
  if (mkt) applyScoringShift(list);
  attachBook(list, o);
  const markets = list.map(enrich);
  const probs = outcome(m);

  const pickSafe = choose(markets, "safe")[0] || choose(markets, "banker")[0] || choose(markets, "balanced")[0] || null;
  const pickValue = choose(markets, "value")[0] || null;
  const notes = [];
  // line movement on 1X2 (opening → current): money following a side is real information
  if (o?.homeOpen && o?.home && o?.awayOpen && o?.away) {
    const dh = o.homeOpen - o.home, da = o.awayOpen - o.away;
    if (Math.abs(dh) >= 0.08 || Math.abs(da) >= 0.08) {
      const side = dh > da ? names.home : names.away;
      notes.push({ k: "Market moved toward {side} ({from} → {to}).", v: { side, from: (dh > da ? o.homeOpen : o.awayOpen).toFixed(2), to: (dh > da ? o.home : o.away).toFixed(2) } });
    }
  }
  if (quality === "stats" || quality === "blind") notes.push({ k: "No bookmaker prices yet — probabilities come from the league table and form only." });
  if (quality === "model") notes.push({ k: "No bookmaker prices yet — probabilities come from the trained strength model (both clubs' learnt attack and defence)." });
  if (ev.reds?.home || ev.reds?.away) notes.push({ k: "Red card in this match." });

  // the grade of a market that can be refunded counts the refund as half a win (its shown chance stays "not losing")
  const grade = (p) => (p ? { ...p, tier: tierFor(p.v > 0.01 ? p.p + 0.5 * p.v : p.safe ?? p.p, p.ev ?? 0, quality) } : null);
  // a value pick has a real edge by definition, so it is at least "Low" (a long shot), never "Skip"
  const gradeValue = (p) => { const g = grade(p); if (g && g.tier === "Skip") g.tier = "Low"; return g; };
  return {
    quality, xg: { home: round(lh, 2), away: round(la, 2) }, probs: { h: round(probs.h, 4), d: round(probs.d, 4), a: round(probs.a, 4) },
    basis,
    model: dc ? { home: round(dc.lh, 2), away: round(dc.la, 2), games: dc.n, weight, att: { home: round(dc.home.att, 2), away: round(dc.away.att, 2) }, def: { home: round(dc.home.def, 2), away: round(dc.away.def, 2) } } : null,
    fitError: fitError !== null ? round(fitError, 5) : null,
    markets, scores, pick: grade(pickSafe), value: gradeValue(pickValue && (pickValue.ev ?? 0) > 0.01 ? pickValue : null), notes,
  };
}

// ---------- live re-pricing ----------
// Share of a match's goals already scored by a given clock reading. Goals are not spread evenly:
// each quarter of an hour brings more than the one before and the last one (with its stoppage
// time) the most, so a straight "minutes left / 90" under-counts what is still to come — by a
// tenth at half-time and by a fifth at 85'. Knots: 1,290 goals of 397 finished games (November 2026):
// 13% by 15', 27% by 30', 42% by 45', 44.5% by half-time, 61% by 60', 76.5% by 75', 93% by 90' — one goal in
// fifteen comes in second-half stoppage time.
const GOAL_CLOCK = { first: [[0, 0], [15, 0.13], [30, 0.27], [45, 0.42], [50, 0.445]], second: [[45, 0.445], [60, 0.61], [75, 0.765], [90, 0.93], [98, 1]] };
export function goalShare(minute, period) {
  const half = period === 1 || (period !== 2 && minute <= 45) ? GOAL_CLOCK.first : GOAL_CLOCK.second;
  const m = clamp(minute, half[0][0], half[half.length - 1][0]);
  for (let i = 1; i < half.length; i++) if (m <= half[i][0]) { const [x0, y0] = half[i - 1], [x1, y1] = half[i]; return y0 + (y1 - y0) * (m - x0) / (x1 - x0); }
  return 1;
}

// How the score changes each side's scoring from here on (multipliers of its pre-match rate):
// goals scored after each check point against what the pre-match rate and the clock expected, on
// finished games replayed minute by minute. Two sets of games:
//   (a) 1,837 games a bookmaker priced, 15 October – 21 November 2026 (scripts/backtest/liverate.mjs,
//       livefit.mjs): a side one goal up scored 1.00 ±0.03 of its pre-match rate, two up 1.10 ±0.05,
//       one down 1.09, two down 1.15. The engine ran on these until December 2026.
//   (b) 6,361 games of 18 competitions with closing prices, August 2025 – December 2026
//       (statpull.mjs, livestats.mjs): one up 0.94, two up 0.90, one down 1.14, two down 1.14 on the
//       half used to fit, the same on the other half (0.94, 0.93, 1.11, 1.16). With the numbers of
//       (a), a leading side's win read 79.6% and happened 77.3% of the time: in the five big leagues
//       and in the others, in 2025-26 and in 2026-27 alike. On the 573 games in both sets the two
//       pre-match reads say the same thing (80.1 and 80.3; it happened 82.1% ±1.4): set (a) is five
//       weeks in which leaders held on more often, not another kind of price.
// In use: the two fits weighted by their games. Level 1, one up 0.96, two up 0.95, one down 1.13,
// two down 1.14. On the halves kept aside, log loss over every live market: −0.00034 ±0.00015 on (b),
// +0.00013 ±0.00032 on (a). `tempo` (the goals seen so far moving the rate) did not help: 0.
//
// `shots`: what the match statistics add, on set (b) replayed with its real play-by-play. A side
// that has taken more shots than its pre-match rate expected by that minute scores more from there
// on, and less when it has taken fewer: 5 or more shots short, it scored 0.84 ±0.04 of what the
// model expected; 3 to 5 over, 1.10 ±0.02; 5 to 8 over, 1.13 ±0.03. Its rate is multiplied by
// ((k + its shots that did not score) / (k + the number expected by then)) ^ pow, the number
// expected by full time being exp[0] + exp[1] × its own pre-match rate + exp[2] × the opponent's.
// Fitted on half of the games (pow 0.34 ±0.08), the other half gives 0.40, and the likelihood of
// the goals that followed improves there by 3 standard errors, in each part of the game. Through
// the engine's own code on that half: log loss over every live market −0.00062 ±0.00025; where
// the shots raise a bet's chance by 2 points or more it read 49.4% before, reads 52.3% and won
// 52.9%; where they lower it, 50.9% before, 48.1% now, won 48.0%. It is a nudge: half of the
// readings move a rate by 4% or less, one in ten by 9% or more. Shots on target, corners and the
// opponent's shots, added to the same regression, change nothing (each within its noise): they
// are not used. The share of shots on target that the match page tilted the rates with made the
// forecast worse (−1.2 ±0.5 on the scale where the shots gain 1.2 ±0.4) and is gone. Goals are
// left out of the count: the score already speaks for them.
//
// `chain`: the rates above are one number for the rest of the game; goals are not scored that
// way. Measured minute by minute on the same games (livestats.mjs rates; both halves of the games
// agree): in the two minutes after any goal almost nothing is scored (×0.11 of the usual rate:
// celebration and restart); before the game's first goal a side scores at its pre-match rate;
// once there has been a goal the game is more open (level again: ×1.0 to ×1.15); a side behind
// scores ×1.14 before the 60th minute and ×1.23 to ×1.29 after it, a side ahead ×1.0 then ×0.94 to
// ×0.99, so the trailing side's push grows as time runs out (relative to the leader: ×1.12 before
// the 60th minute, ×1.37 after the 75th); the stronger and the weaker of the two sides show the same.
// A plain count misses all of it: the goals still to come are less spread than Poisson (a side
// expected 0.730 more goals scored 0.735, spread 0.666), "this side does not score again" was
// said 2 points too often at every minute, and Under and "both teams score: no" were over-rated.
// So the rest of the game is priced as a chain of scores (chainMatrix): `early` until the clock
// reaches the share `cut` of the game's goals (the 60th minute), `late` after it; in each, `zero`
// is a side's rate before the first goal and, after it, `open` × (b2 | b1 | 1 | a1 | a2) by its
// lead; `dead` is the time lost after a goal, in share of the game. The numbers come from half of
// the games of both sets. On the other half of set (b), against a binomial count with the same
// mean (`trials`, which mends the spread without its cause): log loss over every live market
// −0.00041 ±0.00019; "no more goal" is said 27.6% and happens 27.6% (binomial 28.5%, Poisson
// 29.8%), a side scores again 53.1% / 53.0% at home and 45.6% / 45.7% away. A chain that only
// follows the lead (no stop after a goal, no open game, one part) was worse than the binomial
// count (+0.00045 ±0.00017): do not simplify it to that. Still off: a leading side's win is said
// 78.7% and happens 77.3%, about the same at home or away and at every minute (2.8 points when
// the outsider leads by one). Without `chain` the engine falls back on the rates above and
// `trials` (0 = Poisson).
export const LIVE_TUNE = { level: 1, ahead1: 0.96, ahead2: 0.95, behind1: 1.13, behind2: 1.14, tempo: 0, shots: { k: 12, pow: 0.34, exp: [8.25, 3.71, -1.32] }, trials: 12,
  chain: { dead: 0.018, cut: 0.61, early: { zero: 1, open: 1.05, b2: 1.04, b1: 1.08, a1: 0.98, a2: 0.92 }, late: { zero: 1.06, open: 1.19, b2: 1.03, b1: 1.03, a1: 0.81, a2: 0.87 } } };
const stateOf = (lead) => (lead === 0 ? "level" : lead === 1 ? "ahead1" : lead > 1 ? "ahead2" : lead === -1 ? "behind1" : "behind2");

// Score matrix of the goals still to come: each side's count is binomial (n trials, the same
// mean), which is a little less spread than a Poisson count; see LIVE_TUNE.trials.
function liveMatrix(lh, la, n) {
  if (!n) return matrix(lh, la, 0);
  const pm = (mu) => {
    const p = Math.min(0.98, mu / n), out = new Array(MAXG + 1);
    out[0] = (1 - p) ** n;
    for (let k = 1; k <= MAXG; k++) out[k] = k > n ? 0 : out[k - 1] * (n - k + 1) / k * p / (1 - p);
    return out;
  };
  const ph = pm(lh), pa = pm(la), m = [];
  let sum = 0;
  for (let i = 0; i <= MAXG; i++) { m[i] = new Array(MAXG + 1); for (let j = 0; j <= MAXG; j++) { m[i][j] = ph[i] * pa[j]; sum += m[i][j]; } }
  for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) m[i][j] /= sum;
  return m;
}

// Score matrix of the goals still to come when each side's rate follows the game from here to the
// end (LIVE_TUNE.chain): eh, ea are the goals each side would score at its plain rate over the
// time left, `lead` the home side's lead and `goals` the goals already scored, `left` the share of
// the game's goals still to come. In each part of the game (C.early until the clock reaches the
// share C.cut, C.late after it) a side's rate is `zero` before the game's first goal and, once
// there has been one, `open` × (b2 | b1 | 1 | a1 | a2) by its lead; after each goal nothing is
// scored for a while (C.dead, in share of the game: celebration and restart). The game is a chain
// of scores, in play or stopped; its state at the final whistle is computed exactly part by part
// (uniformisation: a Poisson number of steps of one jump chain), no simulation and no time grid.
const chainRate = (P, T, l) => (T === 0 ? P.zero : P.open * (l <= -2 ? P.b2 : l === -1 ? P.b1 : l === 0 ? 1 : l === 1 ? P.a1 : P.a2));
function chainMatrix(eh, ea, lead, goals, left, C) {
  const G = Math.min(MAXG, 8), W = G + 1, N = W * W; // nine more goals by one side: never worth a row
  let v = new Float64Array(2 * N), nv = new Float64Array(2 * N), sum = new Float64Array(2 * N); // [0, N): in play; [N, 2N): stopped after a goal
  v[0] = 1;
  // the parts of the game still to play: [share of the time left, its numbers]
  const now = 1 - left, parts = now < C.cut ? [[(C.cut - now) / left, C.early], [(1 - C.cut) / left, C.late]] : [[1, C.late]];
  for (const [frac, P] of parts) {
    if (!(frac > 1e-9)) continue;
    const fh = eh * frac, fa = ea * frac, back = C.dead > 0 ? left * frac / C.dead : 0; // goals at the plain rate and restarts in this part
    const top = Math.max((fh + fa) * Math.max(P.zero, P.open * Math.max(P.b2, P.b1, 1, P.a1, P.a2)), back, 1e-9); // nothing happens faster than this
    sum.fill(0);
    let w = Math.exp(-top), acc = 0;
    for (let k = 0; k < 3000; k++) {
      for (let s = 0; s < 2 * N; s++) if (v[s]) sum[s] += w * v[s];
      acc += w;
      if (1 - acc < 1e-10 && k > top) break;
      nv.fill(0);
      for (let i = 0; i <= G; i++) for (let j = 0; j <= G; j++) {
        const s = i * W + j, p = v[s], q = v[N + s];
        if (q) { const r = back / top; nv[s] += q * r; nv[N + s] += q * (1 - r); }
        if (!p) continue;
        const l = lead + i - j, T = goals + i + j, ph = fh * chainRate(P, T, l) / top, pa = fa * chainRate(P, T, -l) / top;
        const after = back ? N : 0; // a goal stops play
        nv[after + (i < G ? i + 1 : i) * W + j] += p * ph; // a goal beyond the grid changes nothing that is priced
        nv[after + i * W + (j < G ? j + 1 : j)] += p * pa;
        nv[s] += p * (1 - ph - pa);
      }
      [v, nv] = [nv, v];
      w *= top / (k + 1);
    }
    for (let s = 0; s < 2 * N; s++) v[s] = sum[s] / acc; // where the game stands at the end of this part
  }
  const mm = [];
  for (let i = 0; i <= MAXG; i++) { mm[i] = new Array(MAXG + 1).fill(0); if (i <= G) for (let j = 0; j <= G; j++) mm[i][j] = v[i * W + j] + v[N + i * W + j]; }
  return mm;
}

// Each side's shots so far for a football game in play: from the match page's own statistics when
// they are given, else from the board event (lib/espn.js normalizeEvent). null when the feed does
// not follow the game in detail: it then shows zeros all game long, which must not be read as a
// game without a shot. No shot at all counts as real only while possession is being recorded and
// the game is young.
export function liveShots(ev, stats) {
  for (const s of [stats, ev?.stats]) {
    const t = s?.totalShots, p = s?.possessionPct;
    if (!Number.isFinite(t?.home) || !Number.isFinite(t?.away)) continue;
    if (t.home + t.away > 0) return { home: t.home, away: t.away };
    if (Number.isFinite(p?.home) && Number.isFinite(p?.away) && p.home + p.away > 50 && (ev?.minute ?? 99) < 25) return { home: 0, away: 0 };
  }
  return null;
}

// A football game in play: each side's pre-match rate × the share of the game's goals still to come
// × red cards × its shots so far, then the rest of the game as a chain of scores (LIVE_TUNE).
export function liveAnalyse(ev, pre, stats = {}, tune = LIVE_TUNE) {
  if (ev.sport === "hockey") return hockeyLive(ev, pre);
  if (isNfl(ev)) return nflLive(ev, pre);
  if (ev.sport !== "soccer" || ev.state !== "in" || !pre?.xg) return null;
  const minute = clamp(ev.minute ?? (ev.period >= 2 ? 60 : 25), 0, 98);
  const atBreak = /^HT$|half.?time/i.test(String(ev.detail || ""));
  const left = clamp(1 - (atBreak ? GOAL_CLOCK.second[0][1] : goalShare(minute, ev.period)), 0.004, 1);
  let rh = pre.xg.home * left, ra = pre.xg.away * left;
  const hs = ev.home.score ?? 0, as = ev.away.score ?? 0;
  const C = tune.chain;
  // game state: one multiplier for the rest of the game, unless the rates follow the score (chain)
  if (!C) { rh *= tune[stateOf(hs - as)]; ra *= tune[stateOf(as - hs)]; }
  if (tune.scale) { rh *= tune.scale; ra *= tune.scale; }
  // tempo: a game that has had more goals than expected so far keeps a little of that pace
  if (tune.tempo > 0) { const f = (tune.tempo + hs + as) / (tune.tempo + (pre.xg.home + pre.xg.away) * (1 - left)); rh *= f; ra *= f; }
  // red cards
  const rH = ev.reds?.home || stats.redCards?.home || 0, rA = ev.reds?.away || stats.redCards?.away || 0;
  rh *= 0.72 ** rH * 1.22 ** rA; ra *= 0.72 ** rA * 1.22 ** rH;
  // match statistics: each side's shots that did not score, against the number its pre-match rate
  // expected by this minute (LIVE_TUNE.shots)
  const S = tune.shots, shots = S ? liveShots(ev, stats) : null;
  let used = null;
  if (shots) {
    const el = 1 - left;
    const f = (n, goals, xg, xgo) => ((S.k + Math.max(0, n - goals)) / (S.k + Math.max(0.05, S.exp[0] + S.exp[1] * xg + S.exp[2] * xgo) * el)) ** S.pow;
    const fh = f(shots.home, hs, pre.xg.home, pre.xg.away), fa = f(shots.away, as, pre.xg.away, pre.xg.home);
    rh *= fh; ra *= fa;
    used = { home: shots.home, away: shots.away, factor: { home: round(fh, 3), away: round(fa, 3) } };
  }
  rh = Math.max(rh, 0.01); ra = Math.max(ra, 0.01);
  const m = C ? chainMatrix(rh, ra, hs - as, hs + as, left, C) : liveMatrix(rh, ra, tune.trials);
  const fin = (f) => sumWhere(m, (i, j) => f(hs + i, as + j));
  const total = hs + as;
  const lines = [0.5, 1.5, 2.5, 3.5, 4.5].filter((L) => L > total).slice(0, 3);
  const pNoGoal = m[0][0];
  // the next goal comes at the rates of the score as it stands
  const P = C ? (1 - left < C.cut ? C.early : C.late) : null;
  const nh = rh * (P ? chainRate(P, hs + as, hs - as) : 1), na = ra * (P ? chainRate(P, hs + as, as - hs) : 1), nextHome = (1 - pNoGoal) * nh / (nh + na);
  if (C) { rh = 0; ra = 0; for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) { rh += i * m[i][j]; ra += j * m[i][j]; } } // the goals still expected
  return {
    minute, remainingXg: { home: round(rh, 2), away: round(ra, 2) },
    ...(used ? { shots: used } : {}), // the shots counted and what they did to each side's rate
    probs: { h: round(fin((i, j) => i > j), 4), d: round(fin((i, j) => i === j), 4), a: round(fin((i, j) => i < j), 4) },
    overs: lines.map((L) => ({ line: L, p: round(fin((i, j) => i + j > L), 4) })),
    nextGoal: { home: round(nextHome, 4), away: round(1 - pNoGoal - nextHome, 4), none: round(pNoGoal, 4) },
    btts: round(fin((i, j) => i > 0 && j > 0), 4),
    // each side's next goal line from the current score ("home over 1.5" at 1-0)
    teamOver: { home: { line: hs + 0.5, p: round(sumWhere(m, (i) => i > 0), 4) }, away: { line: as + 0.5, p: round(sumWhere(m, (_, j) => j > 0), 4) } },
  };
}


export { settle } from "./settle";
