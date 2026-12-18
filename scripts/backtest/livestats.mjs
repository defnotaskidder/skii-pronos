// Do the match statistics seen so far (shots, shots on target, corners) say anything about the
// goals still to come that the pre-match price, the score, the clock and the red cards do not?
// Finished games replayed minute by minute with their real play-by-play (statpull.mjs → livestats.json).
//   node --import ./lib-register.mjs livestats.mjs [fit|check|op|shape|rates] [1x2] ['{"chain":null}']
// fit   (default): each side's goals after a check point against what the live model expected, by
//        what it had produced by then; every candidate is fitted on half of the games (even ids)
//        and scored on the other half (Poisson likelihood of the goals that followed).
// check: the settings the site runs (LIVE_TUNE in lib/model.js) through the site's own code:
//        every live market's log loss with and without the statistics, the readings they move,
//        and the OP pick chosen with and without them.
// op:    the OP live pick as a visitor would have seen it, every five minutes from the real
//        kick-off times, with the statistics (the numbers on the card, OP_RECORD in lib/livecoupon.js).
//        Add "test" for the half kept aside only, level names (ultimate safe mid bold) for those only.
// kinds: every bet the engine could offer, by kind and by what it needs: said against won on each
//        half of the games (the kinds weakPick leaves out).
// best:  every game's one best live bet (gameBests) and the live cote 2 and cote 3 (strict coupons).
// shape: is the number of goals still to come spread like a Poisson count? (LIVE_TUNE.trials)
// rates: each side's scoring rate minute by minute, by the time since the last goal, the goals
//        already scored, the lead and the part of the game (LIVE_TUNE.chain).
// check with other settings in JSON (LIVE_TUNE keys): those settings against the site's, both with
// the statistics, over every live market.
// "1x2" as a word: the pre-match read rebuilt from the three prices alone, without the goals
// line, as a restarted server does (lib/board.js restoreLive).
import fs from "node:fs";
import { liveAnalyse, fitGoals, LIVE_TUNE, goalShare } from "../../lib/model.js";
import { liveMarkets, bestLivePicks, gameBests, buildLiveCoupon } from "../../lib/livecoupon.js";
import { won, loadGames } from "./livelib.mjs";

const MODE = process.argv[2] || "fit";
const CHECKS = [15, 25, 35, "HT", 55, 65, 75, 80];
const minuteOf = (c) => { const m = String(c).match(/^(\d+)'?(?:\+(\d+))?/); return m ? { base: +m[1], add: +(m[2] || 0) } : null; };
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const sum = (l, f) => l.reduce((a, x) => a + f(x), 0);

// Games with closing prices and shots attributed to a side, whose goal list reproduces the final
// score (an own goal counts for the other side) and that ended in normal time.
function load() {
  const raw = JSON.parse(fs.readFileSync(new URL("./livestats.json", import.meta.url), "utf8"));
  const out = [], why = { noPrice: 0, noPlays: 0, extraTime: 0, score: 0, clock: 0 };
  for (const g of raw) {
    if (!g.o?.h || !g.o?.d || !g.o?.a) { why.noPrice++; continue; }
    if ((g.st || []).length < 6 || g.st.some((s) => !s[3])) { why.noPlays++; continue; }
    const evs = g.ev.map((e) => ({ ...e, m: minuteOf(e.c) }));
    if (evs.some((e) => !e.m || !e.p)) { why.clock++; continue; }
    if (evs.some((e) => e.p > 2) || g.st.some((s) => s[0] > 2)) { why.extraTime++; continue; }
    const build = (flip) => evs.map((e) => { const own = e.g && /own/i.test(e.t); let side = e.team === g.home ? "h" : e.team === g.away ? "a" : null; if (side && flip && own) side = side === "h" ? "a" : "h"; return { ...e, side, own }; });
    const fits = (l) => l.every((e) => e.side) && l.filter((e) => e.g && e.side === "h").length === g.hs && l.filter((e) => e.g && e.side === "a").length === g.as;
    const list = [build(false), build(true)].find(fits);
    if (!list) { why.score++; continue; }
    const st = g.st.map(([p, c, k, side]) => ({ p, m: minuteOf(c), k, side })).filter((s) => s.p && s.m);
    const inv = 1 / g.o.h + 1 / g.o.d + 1 / g.o.a, probs = { h: 1 / g.o.h / inv, d: 1 / g.o.d / inv, a: 1 / g.o.a / inv };
    const over = g.o.line && g.o.over && g.o.under && !Number.isInteger(g.o.line) ? { line: g.o.line, p: (1 / g.o.over) / (1 / g.o.over + 1 / g.o.under) } : null;
    const f = fitGoals(probs, process.argv.includes("1x2") ? null : over);
    out.push({ ...g, list, st, pre: { quality: "market", xg: { home: f.lh, away: f.la }, probs } });
  }
  return { games: out, why, raw: raw.length };
}

// The game as the live feed shows it at a check point: score, red cards and each side's statistics
// so far, counted the feed's way (a goal is a shot and a shot on target; an own goal is neither).
function stateAt(g, at) {
  const P = at === "HT" || at <= 45 ? 1 : 2, m = at === "HT" ? 999 : at;
  const before = (e) => e.p < P || (e.p === P && e.m.base < m);
  const ev = g.list.filter(before), st = g.st.filter(before);
  const n = (side, f) => ev.filter((e) => e.side === side && f(e)).length, k = (side, code) => st.filter((s) => s.side === side && s.k === code).length;
  const side = (s) => { const goals = n(s, (e) => e.g && !e.own), saved = k(s, "S"); return { sot: saved + goals, saved, shots: saved + goals + k(s, "s") + k(s, "b") + k(s, "w"), corners: k(s, "c") }; };
  const H = side("h"), A = side("a");
  return { id: g.id, sport: "soccer", state: "in", league: g.league, date: g.date, minute: at === "HT" ? 45 : Math.min(at, 98), period: at === "HT" ? 2 : P, detail: at === "HT" ? "HT" : `${at}'`,
    home: { short: "H", score: n("h", (e) => e.g) }, away: { short: "A", score: n("a", (e) => e.g) }, reds: { home: n("h", (e) => !e.g), away: n("a", (e) => !e.g) },
    stats: { shotsOnTarget: { home: H.sot, away: A.sot }, totalShots: { home: H.shots, away: A.shots }, wonCorners: { home: H.corners, away: A.corners }, possessionPct: { home: 50, away: 50 } }, saved: { home: H.saved, away: A.saved } };
}
const elapsedAt = (ev) => 1 - clamp(1 - (ev.detail === "HT" ? 0.445 : goalShare(ev.minute, ev.period)), 0.004, 1);

const { games, why, raw } = load();
const isTrain = (g) => Number(g.id) % 2 === 0;
const train = games.filter(isTrain), test = games.filter((g) => !isTrain(g));
console.log(`games read ${raw} | usable ${games.length} (left out: ${JSON.stringify(why)}) | train ${train.length} | test ${test.length}`);
{ // the play-by-play against the final statistics of the same games
  let n = 0, okS = 0, okT = 0, okC = 0;
  for (const g of games) { const f = stateAt(g, 999).stats; for (const [s, b] of [["home", g.box?.h], ["away", g.box?.a]]) { if (!Number.isFinite(b?.sot)) continue; n++; if (Math.abs(f.shotsOnTarget[s] - b.sot) <= 1) okS++; if (Math.abs(f.totalShots[s] - b.sh) <= 1) okT++; if (Math.abs(f.wonCorners[s] - b.co) <= 1) okC++; } }
  console.log(`statistics rebuilt from the play-by-play against the final ones of the feed: shots within one for ${(100 * okT / n).toFixed(0)}% of sides, shots on target ${(100 * okS / n).toFixed(0)}%, corners ${(100 * okC / n).toFixed(0)}%`);
}

const NOSTAT = { ...LIVE_TUNE, shots: null };
const STATIC = { ...LIVE_TUNE, chain: null }; // one multiplier for the rest of the game (what the fit of the shots is measured against)
const stOf = (l) => (l === 0 ? "level" : l === 1 ? "ahead1" : l > 1 ? "ahead2" : l === -1 ? "behind1" : "behind2");
// One row per game, check point and side: what the live model expects it to score from here with
// no statistics (`exp`; `base` is the same before the score multiplier), and what it scored.
function rowsOf(set) {
  const rows = [];
  for (const g of set) for (const at of CHECKS) {
    const ev = stateAt(g, at), el = elapsedAt(ev), left = 1 - el, hs = ev.home.score, as = ev.away.score, st = ev.stats;
    const red = (own, opp) => 0.72 ** own * 1.22 ** opp;
    for (const [me, op, score, scoreO, final] of [["home", "away", hs, as, g.hs], ["away", "home", as, hs, g.as]]) {
      const base = g.pre.xg[me] * left * red(ev.reds[me], ev.reds[op]), lead = score - scoreO;
      rows.push({ g, at, el, base, exp: base * LIVE_TUNE[stOf(lead)], act: final - score, xg: g.pre.xg[me], xgo: g.pre.xg[op], lead, tot: hs + as,
        ng: Math.max(0, st.totalShots[me] - score), ngO: Math.max(0, st.totalShots[op] - scoreO), // shots that did not score, as the site counts them live: shots − goals
        sot: st.shotsOnTarget[me], sotO: st.shotsOnTarget[op], sv: ev.saved[me], svO: ev.saved[op], cor: st.wonCorners[me], corO: st.wonCorners[op] });
    }
  }
  return rows;
}
const solve = (A, b) => { const n = b.length, M = A.map((r, i) => [...r, b[i]]); for (let i = 0; i < n; i++) { let p = i; for (let j = i + 1; j < n; j++) if (Math.abs(M[j][i]) > Math.abs(M[p][i])) p = j; [M[i], M[p]] = [M[p], M[i]]; for (let j = i + 1; j < n; j++) { const f = M[j][i] / M[i][i]; for (let c = i; c <= n; c++) M[j][c] -= f * M[i][c]; } } const x = Array(n).fill(0); for (let i = n - 1; i >= 0; i--) { let v = M[i][n]; for (let j = i + 1; j < n; j++) v -= M[i][j] * x[j]; x[i] = v / M[i][i]; } return x; };
// what a side is expected to have produced by full time, from the two pre-match rates (least squares)
function expected(set) {
  const fin = set.flatMap((g) => { const s = stateAt(g, 999); return [["home", "away", g.hs], ["away", "home", g.as]].map(([me, op, goals]) => ({ xg: g.pre.xg[me], xgo: g.pre.xg[op], ng: Math.max(0, s.stats.totalShots[me] - goals), sv: s.saved[me], cor: s.stats.wonCorners[me] })); });
  const ols = (key) => { const X = fin.map((f) => [1, f.xg, f.xgo]); return solve([0, 1, 2].map((i) => [0, 1, 2].map((j) => sum(X, (x) => x[i] * x[j]))), [0, 1, 2].map((i) => sum(fin.map((f, n) => X[n][i] * f[key]), (v) => v))).map((v) => Math.round(v * 100) / 100); };
  return { ng: ols("ng"), sv: ols("sv"), cor: ols("cor") };
}

if (MODE === "fit") {
  const R = rowsOf(games), Tr = R.filter((r) => isTrain(r.g)), Te = R.filter((r) => !isTrain(r.g));
  const EXP = expected(train), ALL = expected(games);
  console.log(`expected by full time [constant, × own pre-match rate, × opponent's], train half: shots that did not score ${JSON.stringify(EXP.ng)} | saved shots ${JSON.stringify(EXP.sv)} | corners ${JSON.stringify(EXP.cor)} (all games: ${JSON.stringify(ALL.ng)})`);
  const ex = (key, xg, xgo, el) => Math.max(0.05, EXP[key][0] + EXP[key][1] * xg + EXP[key][2] * xgo) * el;
  { // are shots spread over the game like goals?
    const tot = sum(train, (g) => { const s = stateAt(g, 999).stats.totalShots; return s.home + s.away; });
    console.log("share of the shots seen by each check point (the goal clock in brackets): " + CHECKS.map((at) => `${at}: ${(100 * sum(train, (g) => { const s = stateAt(g, at).stats.totalShots; return s.home + s.away; }) / tot).toFixed(0)}% (${(100 * elapsedAt(stateAt(train[0], at))).toFixed(0)}%)`).join("  "));
  }
  const ratio = (rows) => { if (!rows.length) return "no rows"; const E = sum(rows, (r) => r.exp), A = sum(rows, (r) => r.act); const by = new Map(); for (const r of rows) by.set(r.g.id, (by.get(r.g.id) || 0) + (r.act - r.exp)); return `scored ${(A / E).toFixed(2)} of expected ±${(Math.sqrt(sum([...by.values()], (x) => x * x)) / E).toFixed(2)} (${rows.length} readings, ${by.size} games)`; };
  const band = (lo, hi) => `${lo < -50 ? "    " : (lo >= 0 ? "+" : "") + lo} to ${hi > 50 ? "   " : (hi >= 0 ? "+" : "") + hi}`;
  console.log("\n-- goals a side scored after the check point against one rate for the rest of the game (LIVE_TUNE's level / ahead / behind numbers; the site itself prices the rest of the game as a chain, see rates) (all games)");
  console.log("  by the score: " + [["2+ behind", (r) => r.lead <= -2], ["1 behind", (r) => r.lead === -1], ["level", (r) => r.lead === 0], ["1 ahead", (r) => r.lead === 1], ["2+ ahead", (r) => r.lead >= 2]].map(([n2, f]) => `${n2}: ${ratio(R.filter(f))}`).join(" | "));
  console.log("  by the minute: " + CHECKS.map((at) => `${at}: ${ratio(R.filter((r) => r.at === at)).replace(/ \(.*/, "")}`).join(" | "));
  console.log("  by the minute, both sides together, by the goals already scored: " + [[0, 0], [1, 1], [2, 2], [3, 9]].map(([lo, hi]) => `${lo}${hi > lo ? "+" : ""} goals: ` + [15, 35, "HT", 65, 80].map((at) => `${at} ${ratio(R.filter((r) => r.at === at && r.tot >= lo && r.tot <= hi)).replace(/ of expected| \(.*/g, "")}`).join(", ")).join(" | "));
  const sur = (r) => r.ng - ex("ng", r.xg, r.xgo, r.el), surO = (r) => r.ngO - ex("ng", r.xgo, r.xg, r.el);
  console.log("  by its own shots that did not score, against the number expected by then:");
  for (const [lo, hi] of [[-99, -5], [-5, -3], [-3, -1], [-1, 1], [1, 3], [3, 5], [5, 8], [8, 99]]) console.log(`    ${band(lo, hi)}`.padEnd(18), ratio(R.filter((r) => sur(r) >= lo && sur(r) < hi)), "| score level:", ratio(R.filter((r) => r.lead === 0 && sur(r) >= lo && sur(r) < hi)));
  console.log("  by the opponent's:");
  for (const [lo, hi] of [[-99, -3], [-3, -1], [-1, 1], [1, 3], [3, 5], [5, 99]]) console.log(`    ${band(lo, hi)}`.padEnd(18), ratio(R.filter((r) => surO(r) >= lo && surO(r) < hi)));
  const svs = (r) => r.sv - ex("sv", r.xg, r.xgo, r.el), cos = (r) => r.cor - ex("cor", r.xg, r.xgo, r.el);
  console.log("  by its own saved shots (on target, no goal):");
  for (const [lo, hi] of [[-99, -1.5], [-1.5, -0.5], [-0.5, 0.5], [0.5, 1.5], [1.5, 2.5], [2.5, 99]]) console.log(`    ${band(lo, hi)}`.padEnd(18), ratio(R.filter((r) => svs(r) >= lo && svs(r) < hi)));
  console.log("  by its own corners:");
  for (const [lo, hi] of [[-99, -2], [-2, -1], [-1, 1], [1, 2], [2, 4], [4, 99]]) console.log(`    ${band(lo, hi)}`.padEnd(18), ratio(R.filter((r) => cos(r) >= lo && cos(r) < hi)));

  // One regression: goals after the check point ~ Poisson(offset × exp(Σ b·x)), x = how far each
  // number is from what was expected by then, log((K + seen) / (K + expected)).
  const feat = (r, K) => ({
    b2: r.lead <= -2 ? 1 : 0, b1: r.lead === -1 ? 1 : 0, a1: r.lead === 1 ? 1 : 0, a2: r.lead >= 2 ? 1 : 0, one: 1,
    ng: Math.log((K + r.ng) / (K + ex("ng", r.xg, r.xgo, r.el))), ngO: Math.log((K + r.ngO) / (K + ex("ng", r.xgo, r.xg, r.el))),
    sv: Math.log((K / 2 + r.sv) / (K / 2 + ex("sv", r.xg, r.xgo, r.el))), svO: Math.log((K / 2 + r.svO) / (K / 2 + ex("sv", r.xgo, r.xg, r.el))),
    cor: Math.log((K / 2 + r.cor) / (K / 2 + ex("cor", r.xg, r.xgo, r.el))), corO: Math.log((K / 2 + r.corO) / (K / 2 + ex("cor", r.xgo, r.xg, r.el))),
  });
  const fit = (rows, names, K, off) => {
    const X = rows.map((r) => { const f = feat(r, K); return names.map((n) => f[n]); }), p = names.length; let b = Array(p).fill(0);
    for (let it = 0; it < 30; it++) {
      const g = Array(p).fill(0), H = Array.from({ length: p }, () => Array(p).fill(0));
      rows.forEach((r, n) => { const x = X[n]; let eta = 0; for (let i = 0; i < p; i++) eta += b[i] * x[i]; const mu = r[off] * Math.exp(eta); for (let i = 0; i < p; i++) { g[i] += x[i] * (r.act - mu); for (let j = 0; j < p; j++) H[i][j] += mu * x[i] * x[j]; } });
      for (let i = 0; i < p; i++) H[i][i] += 1e-6;
      const d = solve(H, g); b = b.map((v, i) => v + d[i]); if (Math.max(...d.map(Math.abs)) < 1e-9) break;
    }
    return b;
  };
  const mu = (r, names, b, K, off) => { const f = feat(r, K); let eta = 0; names.forEach((n, i) => { eta += b[i] * f[n]; }); return Math.max(1e-6, r[off] * Math.exp(eta)); };
  const gain = (rows, fa, fb) => { const by = new Map(); for (const r of rows) { const a = fa(r), b0 = fb(r); by.set(r.g.id, (by.get(r.g.id) || 0) + (r.act * Math.log(a) - a) - (r.act * Math.log(b0) - b0)); } const v = [...by.values()], d = 1000 * sum(v, (x) => x) / rows.length; return `${d >= 0 ? "+" : ""}${d.toFixed(2)} ±${(1000 * Math.sqrt(sum(v, (x) => x * x)) / rows.length).toFixed(2)}`; };
  const site = (r) => Math.max(1e-6, r.exp);
  const STATE = ["one", "b2", "b1", "a1", "a2"], K0 = 12;
  const show = (names, b) => names.map((n, i) => (n === "one" ? `level ×${Math.exp(b[i]).toFixed(2)}` : STATE.includes(n) ? `${n} ×${Math.exp(b[i]).toFixed(2)}` : `${n} ${b[i].toFixed(2)}`)).join(", ");

  console.log(`\n-- A. the score multipliers fitted afresh, then the statistics added one family at a time (K = ${K0}); gain = likelihood of the goals that followed on the TEST half, per reading ×1000`);
  let prev = null;
  for (const [name, names] of [["the score only", STATE], ["+ own shots that did not score", [...STATE, "ng"]], ["+ the opponent's", [...STATE, "ng", "ngO"]], ["+ saved shots, both sides", [...STATE, "ng", "ngO", "sv", "svO"]], ["+ corners, both sides", [...STATE, "ng", "ngO", "sv", "svO", "cor", "corO"]]]) {
    const b = fit(Tr, names, K0, "base"), bt = fit(Te, names, K0, "base"), f = (r) => mu(r, names, b, K0, "base");
    console.log(`  ${name}\n    train half: ${show(names, b)}\n    test half:  ${show(names, bt)}\n    against the site's settings ${gain(Te, f, site)}${prev ? ` | against the line above ${gain(Te, f, prev)}` : ""}`);
    prev = f;
  }

  console.log("\n-- B. the site's score multipliers kept as they are, one number added: rate × ((K + own shots that did not score) / (K + expected by then)) ^ pow");
  let best = null;
  for (const K of [4, 8, 12, 18, 30]) {
    const [pw] = fit(Tr, ["ng"], K, "exp"), [pt] = fit(Te, ["ng"], K, "exp");
    const ll = sum(Tr, (r) => { const m = mu(r, ["ng"], [pw], K, "exp"); return r.act * Math.log(m) - m; });
    console.log(`  K ${String(K).padStart(2)}: pow ${pw.toFixed(2)} on the train half, ${pt.toFixed(2)} on the test half | TEST gain against the site's settings ${gain(Te, (r) => mu(r, ["ng"], [pw], K, "exp"), site)}`);
    if (!best || ll > best.ll) best = { K, pw, ll };
  }
  { // the chosen K: the train-half number with its own uncertainty (games as clusters), and where the gain sits
    const { K, pw } = best, names = ["ng"];
    const by = new Map(); let H = 0;
    for (const r of Tr) { const x = feat(r, K).ng, m = mu(r, names, [pw], K, "exp"); by.set(r.g.id, (by.get(r.g.id) || 0) + x * (r.act - m)); H += m * x * x; }
    const se = Math.sqrt(sum([...by.values()], (x) => x * x)) / H;
    console.log(`  chosen on the train half: K ${K}, pow ${pw.toFixed(2)} ±${se.toFixed(2)}`);
    const f = (r) => mu(r, names, [pw], K, "exp");
    console.log(`  TEST half, by part of the game: ${[["first half", (r) => r.at !== "HT" && r.at <= 45], ["half-time", (r) => r.at === "HT"], ["second half", (r) => r.at !== "HT" && r.at > 45]].map(([n2, q]) => `${n2} ${gain(Te.filter(q), f, site)}`).join(" | ")}`);
    console.log(`  TEST half, after the adjustment: own shots 3 or more over expected: ${ratio(Te.filter((r) => sur(r) >= 3).map((r) => ({ ...r, exp: f(r) })))} | 3 or more under: ${ratio(Te.filter((r) => sur(r) <= -3).map((r) => ({ ...r, exp: f(r) })))}`);
    const mult = Te.map((r) => f(r) / site(r)).sort((a, b) => a - b), q = (p) => mult[Math.floor(p * (mult.length - 1))];
    console.log(`  how far it moves a side's rate: 5% of readings below ×${q(0.05).toFixed(2)}, half between ×${q(0.25).toFixed(2)} and ×${q(0.75).toFixed(2)}, 5% above ×${q(0.95).toFixed(2)} (extremes ×${mult[0].toFixed(2)} and ×${mult[mult.length - 1].toFixed(2)})`);
    // what the match page did before this test: the share of shots on target tilting both rates, ±20% at most
    const tilt = (r) => site(r) * (r.sot + r.sotO >= 4 ? 1 + clamp((r.sot / (r.sot + r.sotO) - 0.5) * 0.5, -0.2, 0.2) : 1);
    console.log(`  the old shots-on-target tilt of the match page, TEST gain against the site's settings without statistics: ${gain(Te, tilt, site)} | all games ${gain(R, tilt, site)}`);
    console.log(`  for lib/model.js LIVE_TUNE: shots: { k: ${K}, pow: ${pw.toFixed(2)}, exp: ${JSON.stringify(EXP.ng)} }`);
  }
}

const OTHER = process.argv.slice(3).find((a) => a.trim().startsWith("{"));
if (MODE === "check" && OTHER) {
  const cand = { ...LIVE_TUNE, ...JSON.parse(OTHER) }, clip = (p) => Math.min(0.995, Math.max(0.005, p)), l = (p, y) => -(y ? Math.log(clip(p)) : Math.log(1 - clip(p)));
  console.log("candidate", JSON.stringify(cand), "\nagainst the site's", JSON.stringify(LIVE_TUNE));
  const BIG = /^(eng\.1|esp\.1|ita\.1|ger\.1|fra\.1|uefa\..*)$/;
  for (const [name, set] of [["TRAIN half", train], ["TEST half", test], ["ALL games", games], ["five big leagues and European cups", games.filter((g) => BIG.test(g.league))], ["the other competitions", games.filter((g) => !BIG.test(g.league))], ["season 2025-26", games.filter((g) => g.date < "2026-07")], ["season 2026-27", games.filter((g) => g.date >= "2026-07")]]) {
    const by = new Map(), fam = {}; let n = 0, a = 0, b = 0;
    for (const g of set) for (const at of CHECKS) {
      const ev = stateAt(g, at), A = liveAnalyse(ev, g.pre, {}, cand), B = liveAnalyse(ev, g.pre);
      if (!A?.probs || !B?.probs) continue;
      const mb = new Map(liveMarkets(ev, B).map((m) => [m.key, m.p]));
      for (const m of liveMarkets(ev, A)) { if (!mb.has(m.key)) continue; const y = won(m.key, g.hs, g.as) ? 1 : 0, la = l(m.p, y), lb = l(mb.get(m.key), y); n++; a += la; b += lb; by.set(g.id, (by.get(g.id) || 0) + la - lb);
        const lead = ev.home.score - ev.away.score, k = m.key === "X" && lead !== 0 ? "draw, a side leading" : (m.key === "1" && lead > 0) || (m.key === "2" && lead < 0) ? "the leader wins" : null;
        if (k) { const f = (fam[k] = fam[k] || { n: 0, y: 0, pa: 0, pb: 0 }); f.n++; f.y += y; f.pa += m.p; f.pb += mb.get(m.key); } }
      const hs = ev.home.score, as = ev.away.score, kind = (k, pa, pb, y) => { const f = (fam[k] = fam[k] || { n: 0, y: 0, pa: 0, pb: 0, by: new Map() }); f.n++; f.y += y ? 1 : 0; f.pa += pa; f.pb += pb; f.by.set(g.id, (f.by.get(g.id) || 0) + (y ? 1 : 0) - pa); };
      kind("no more goal", A.nextGoal.none, B.nextGoal.none, g.hs + g.as === hs + as);
      if (A.overs.length >= 3 && B.overs.length >= 3) { // the three goal lines above the score are all priced
        kind("exactly one more goal", A.overs[0].p - A.overs[1].p, B.overs[0].p - B.overs[1].p, g.hs + g.as === hs + as + 1);
        kind("three or more goals to come", A.overs[2].p, B.overs[2].p, g.hs + g.as >= hs + as + 3);
      }
      kind("home scores again", A.teamOver.home.p, B.teamOver.home.p, g.hs > hs); kind("away scores again", A.teamOver.away.p, B.teamOver.away.p, g.as > as);
      if (!(hs > 0 && as > 0)) kind("both score, still open", A.btts, B.btts, g.hs > 0 && g.as > 0);
      if (hs === as) kind("level now, level at the end", A.probs.d, B.probs.d, g.hs === g.as);
      if (hs !== as) kind(`${hs > as ? "home" : "away"} leads and wins`, hs > as ? A.probs.h : A.probs.a, hs > as ? B.probs.h : B.probs.a, hs > as ? g.hs > g.as : g.as > g.hs);
      if (hs !== as) kind(`a side leads at ${at === "HT" ? "half-time" : at <= 45 ? "15-35'" : at <= 65 ? "55-65'" : "75-80'"} and wins`, hs > as ? A.probs.h : A.probs.a, hs > as ? B.probs.h : B.probs.a, hs > as ? g.hs > g.as : g.as > g.hs);
      if (hs !== as) { const home = hs > as, fav = (g.pre.xg.home >= g.pre.xg.away) === home, big = Math.abs(hs - as) > 1; kind(`${fav ? "the favourite" : "the outsider"} leads by ${big ? "two or more" : "one"} and wins`, home ? A.probs.h : A.probs.a, home ? B.probs.h : B.probs.a, home ? g.hs > g.as : g.as > g.hs); }
    }
    const v = [...by.values()], d = sum(v, (x) => x) / n, se = Math.sqrt(sum(v, (x) => x * x)) / n;
    console.log(`  ${name}: ${by.size} games | log loss candidate ${(a / n).toFixed(5)} | site ${(b / n).toFixed(5)} | change ${(d >= 0 ? "+" : "") + d.toFixed(5)} ±${se.toFixed(5)} (negative = better) | ` + "\n      " + Object.entries(fam).map(([k, f]) => `${k}: happened ${(100 * f.y / f.n).toFixed(1)}%, site said ${(100 * f.pb / f.n).toFixed(1)}, candidate ${(100 * f.pa / f.n).toFixed(1)}${f.by ? ` (±${(100 * Math.sqrt(sum([...f.by.values()], (x) => x * x)) / f.n).toFixed(1)})` : ""}`).join("\n      "));
  }
  process.exit(0);
}
if (MODE === "check") {
  const S = LIVE_TUNE.shots, clip = (p) => Math.min(0.995, Math.max(0.005, p));
  if (!S) { console.log("LIVE_TUNE.shots is not set: nothing to check"); process.exit(0); }
  console.log("the site's setting:", JSON.stringify(S));
  const bare = (ev) => ({ ...ev, stats: undefined });
  for (const [name, set] of [["TEST half (the setting was fitted on the other half)", test], ["ALL games", games]]) {
    const rows = [], states = [];
    for (const g of set) for (const at of CHECKS) {
      const ev = stateAt(g, at), A = liveAnalyse(ev, g.pre), B = liveAnalyse(bare(ev), g.pre, {}, NOSTAT);
      if (!A?.probs || !B?.probs) continue;
      states.push({ g, at, ev });
      const mb = new Map(liveMarkets(ev, B).map((m) => [m.key, m.p]));
      for (const m of liveMarkets(ev, A)) if (mb.has(m.key)) rows.push({ g, at, key: m.key, p: m.p, p0: mb.get(m.key), y: won(m.key, g.hs, g.as) ? 1 : 0 });
    }
    const l = (p, y) => -(y ? Math.log(clip(p)) : Math.log(1 - clip(p)));
    const by = new Map(); for (const r of rows) by.set(r.g.id, (by.get(r.g.id) || 0) + l(r.p, r.y) - l(r.p0, r.y));
    const v = [...by.values()], d = sum(v, (x) => x) / rows.length, se = Math.sqrt(sum(v, (x) => x * x)) / rows.length;
    console.log(`\n-- ${name}: ${by.size} games, ${rows.length} market readings`);
    console.log(`  log loss with the statistics ${(sum(rows, (r) => l(r.p, r.y)) / rows.length).toFixed(5)} | without ${(sum(rows, (r) => l(r.p0, r.y)) / rows.length).toFixed(5)} | change ${(d >= 0 ? "+" : "") + d.toFixed(5)} ±${se.toFixed(5)} (negative = better)`);
    const cal = (list, key) => (list.length ? `said ${(100 * sum(list, (r) => r[key]) / list.length).toFixed(1)} → won ${(100 * sum(list, (r) => r.y) / list.length).toFixed(1)}` : "none");
    for (const pts of [2, 4]) {
      const moved = rows.filter((r) => Math.abs(r.p - r.p0) >= pts / 100), up = moved.filter((r) => r.p > r.p0), down = moved.filter((r) => r.p < r.p0);
      console.log(`  readings the statistics move by ${pts} points or more: ${moved.length} (${(100 * moved.length / rows.length).toFixed(1)}%)`);
      console.log(`    raised:  without ${cal(up, "p0")} | with ${cal(up, "p")}   (${up.length})`);
      console.log(`    lowered: without ${cal(down, "p0")} | with ${cal(down, "p")}   (${down.length})`);
    }
    // the OP pick of each game at each check point, by the site's own selector, without and with the statistics
    for (const level of ["safe", "mid", "bold"]) {
      const pick = (withStats) => { const out = []; for (const { g, at, ev } of states) { const p = bestLivePicks([{ ev: withStats ? ev : bare(ev), analysis: g.pre }], { level, max: 1 }).picks[0]; if (p) out.push({ g, at, key: p.key, p: p.p, y: won(p.key, g.hs, g.as) ? 1 : 0 }); } return out; };
      const a = pick(false), b = pick(true);
      const line = (list) => { const byg = new Map(); for (const r of list) byg.set(r.g.id, (byg.get(r.g.id) || 0) + (r.y - r.p)); return `${list.length} picks | ${cal(list, "p")} ±${(100 * Math.sqrt(sum([...byg.values()], (x) => x * x)) / list.length).toFixed(1)}`; };
      console.log(`  OP ${level}: without the statistics ${line(a)} | with ${line(b)}`);
      const old = new Map(a.map((r) => [r.g.id + "|" + r.at, r])), now = new Map(b.map((r) => [r.g.id + "|" + r.at, r]));
      const diff = b.filter((r) => old.get(r.g.id + "|" + r.at)?.key !== r.key), gone = a.filter((r) => now.get(r.g.id + "|" + r.at)?.key !== r.key);
      console.log(`    picks that changed: ${diff.length} (${(100 * diff.length / (b.length || 1)).toFixed(0)}%) | the new ones ${cal(diff, "p")} | the ones they replaced ${cal(gone, "p")}`);
    }
  }
}

if (MODE === "op") {
  if (!LIVE_TUNE.shots) { console.log("LIVE_TUNE.shots is not set"); process.exit(0); }
  // minutes since kick-off → what the feed shows: 45' + ~2 of stoppage, a 15-minute break, then the second half
  const clockAt = (el) => (el < 1 ? null : el <= 45 ? Math.ceil(el) : el <= 47 ? 45 : el <= 62 ? "HT" : el <= 62 + 45 ? 45 + Math.ceil(el - 62) : null);
  const STEP = 5 * 60e3, SPAN = 110 * 60e3;
  const fam = (k) => (/^[12]$/.test(k) ? "win" : k === "X" ? "draw" : /^(1X|X2)$/.test(k) ? "side or draw" : k === "12" ? "no draw" : /^O/.test(k) ? "over" : /^U/.test(k) ? "under" : k === "BTTS_Y" ? "btts yes" : k === "BTTS_N" ? "btts no" : "team scores again");
  for (const [name, set] of [["TEST half (the shots setting was fitted on the other half)", test], ...(process.argv.includes("test") ? [] : [["ALL games", games]])]) {
    const list = set.map((g) => ({ g, kick: Date.parse(g.date) })).filter((x) => Number.isFinite(x.kick)).sort((a, b) => a.kick - b.kick), byId = new Map(list.map((x) => [x.g.id, x.g]));
    console.log(`\n-- ${name}: ${list.length} games, ${new Date(list[0].kick).toISOString().slice(0, 10)} to ${new Date(list[list.length - 1].kick).toISOString().slice(0, 10)}`);
    const LEVELS = ["ultimate", "safe", "mid", "bold"], asked = LEVELS.filter((l) => process.argv.includes(l)); // name levels on the command line to replay only those
    for (const level of asked.length ? asked : LEVELS) for (const withStats of process.argv.includes("both") ? [true, false] : [true]) { // "both": also without the statistics
      const shown = []; let lo = 0, moments = 0;
      for (let T = list[0].kick; T <= list[list.length - 1].kick + SPAN; T += STEP) {
        while (lo < list.length && list[lo].kick + SPAN < T) lo++;
        if (lo >= list.length) break;
        if (list[lo].kick > T) { T += Math.floor((list[lo].kick - T) / STEP) * STEP; if (list[lo].kick > T) continue; } // nothing in play: jump to the next kick-off
        const rows = [];
        for (let i = lo; i < list.length && list[i].kick <= T; i++) { const at = clockAt((T - list[i].kick) / 60e3); if (at === null) continue; const ev = stateAt(list[i].g, at); rows.push({ ev: withStats ? ev : { ...ev, stats: undefined }, analysis: list[i].g.pre }); }
        if (!rows.length) continue;
        moments++;
        const k = bestLivePicks(rows, { level, max: 1 }).picks[0];
        if (!k) continue;
        const g = byId.get(k.eventId);
        shown.push({ g, key: k.key, p: k.p, y: won(k.key, g.hs, g.as) ? 1 : 0, minute: k.live.minute });
      }
      // the same bet on the same game stays on screen for several refreshes: count it once (at its first showing)
      const first = new Map(); for (const x of shown) { const id = x.g.id + "|" + x.key; if (!first.has(id)) first.set(id, x); }
      const u = [...first.values()], byg = new Map(); for (const r of u) byg.set(r.g.id, (byg.get(r.g.id) || 0) + (r.y - r.p));
      const said = sum(u, (r) => r.p) / u.length, wonRate = sum(u, (r) => r.y) / u.length, se = Math.sqrt(sum([...byg.values()], (x) => x * x)) / u.length;
      console.log(`  ${level.padEnd(8)} ${withStats ? "with the statistics   " : "without the statistics"} | moments ${moments} | distinct picks ${u.length} on ${byg.size} games | said ${(100 * said).toFixed(1)} → won ${(100 * wonRate).toFixed(1)} (gap ${(100 * (wonRate - said) >= 0 ? "+" : "")}${(100 * (wonRate - said)).toFixed(1)} ±${(100 * se).toFixed(1)})${withStats ? ` | OP_RECORD: { games: ${byg.size}, picks: ${u.length}, said: ${said.toFixed(3)}, won: ${wonRate.toFixed(3)} }` : ""}`);
      if (withStats) { const by = {}; for (const x of u) (by[fam(x.key)] = by[fam(x.key)] || []).push(x); console.log("      what it picked: " + Object.entries(by).sort((a, b) => b[1].length - a[1].length).map(([f, l]) => `${f} ${l.length} (${(100 * sum(l, (x) => x.y) / l.length).toFixed(0)}% won, said ${(100 * sum(l, (x) => x.p) / l.length).toFixed(0)}%)`).join(" · ")); }
    }
  }
}

// shape: is the number of goals still to come spread like a Poisson count? What the model says for
// "this side does not score again" and for one, two, three more goals in the game, against what
// happened; then a count with the same mean and less spread (binomial with n trials), n chosen on
// the train half and scored on the test half.
if (MODE === "shape") {
  const S = LIVE_TUNE.shots;
  const R = rowsOf(games).map((r) => ({ ...r, mu: Math.max(0.01, r.exp * (S ? ((S.k + r.ng) / (S.k + Math.max(0.05, S.exp[0] + S.exp[1] * r.xg + S.exp[2] * r.xgo) * r.el)) ** S.pow : 1)) }));
  const Tr = R.filter((r) => isTrain(r.g)), Te = R.filter((r) => !isTrain(r.g));
  const pc = (x) => (100 * x).toFixed(1);
  const cal = (rows, said, hit) => { const by = new Map(); for (const r of rows) by.set(r.g.id, (by.get(r.g.id) || 0) + (hit(r) - said(r))); return `said ${pc(sum(rows, said) / rows.length)} → ${pc(sum(rows, hit) / rows.length)} (±${pc(Math.sqrt(sum([...by.values()], (x) => x * x)) / rows.length)})`; };
  console.log(`\ngoals a side still scores: expected ${(sum(R, (r) => r.mu) / R.length).toFixed(3)}, scored ${(sum(R, (r) => r.act) / R.length).toFixed(3)} | spread around the expectation: Poisson says ${(sum(R, (r) => r.mu) / R.length).toFixed(3)}, seen ${(sum(R, (r) => (r.act - r.mu) ** 2) / R.length).toFixed(3)}`);
  console.log("-- \"this side does not score again\", Poisson (all games)");
  for (const at of CHECKS) console.log(`  ${String(at).padStart(2)}: ${cal(R.filter((r) => r.at === at), (r) => Math.exp(-r.mu), (r) => (r.act === 0 ? 1 : 0))}`);
  console.log("  by the score: " + [["2+ behind", (r) => r.lead <= -2], ["1 behind", (r) => r.lead === -1], ["level", (r) => r.lead === 0], ["1 ahead", (r) => r.lead === 1], ["2+ ahead", (r) => r.lead >= 2]].map(([n2, f]) => `${n2}: ${cal(R.filter(f), (r) => Math.exp(-r.mu), (r) => (r.act === 0 ? 1 : 0))}`).join(" | "));
  console.log("  it scores two or more: " + cal(R, (r) => 1 - Math.exp(-r.mu) * (1 + r.mu), (r) => (r.act >= 2 ? 1 : 0)) + " | three or more: " + cal(R, (r) => 1 - Math.exp(-r.mu) * (1 + r.mu + r.mu * r.mu / 2), (r) => (r.act >= 3 ? 1 : 0)));
  // a count with the same mean and less spread: binomial(n, mu / n)
  const lf = [0]; for (let i = 1; i < 200; i++) lf[i] = lf[i - 1] + Math.log(i);
  const lpois = (k, mu) => -mu + k * Math.log(mu) - lf[k];
  const lbin = (k, mu, n) => { const p = Math.min(0.98, mu / n); return k > n ? -30 : lf[n] - lf[k] - lf[n - k] + k * Math.log(p) + (n - k) * Math.log(1 - p); };
  const gainOf = (rows, n) => { const by = new Map(); for (const r of rows) by.set(r.g.id, (by.get(r.g.id) || 0) + lbin(r.act, r.mu, n) - lpois(r.act, r.mu)); const v = [...by.values()]; return { d: 1000 * sum(v, (x) => x) / rows.length, se: 1000 * Math.sqrt(sum(v, (x) => x * x)) / rows.length }; };
  console.log("-- the same mean with less spread: binomial with n trials against Poisson, likelihood of the goals that followed per reading ×1000");
  let best = null;
  for (const n of [5, 6, 7, 8, 10, 12, 16, 24, 48]) { const a = gainOf(Tr, n), b = gainOf(Te, n); console.log(`  n ${String(n).padStart(2)}: train ${a.d >= 0 ? "+" : ""}${a.d.toFixed(2)} ±${a.se.toFixed(2)} | test ${b.d >= 0 ? "+" : ""}${b.d.toFixed(2)} ±${b.se.toFixed(2)}`); if (!best || a.d > best.d) best = { n, d: a.d }; }
  const n = best.n, p0 = (r) => (1 - Math.min(0.98, r.mu / n)) ** n;
  console.log(`  chosen on the train half: n ${n} | TEST half, "this side does not score again": Poisson ${cal(Te, (r) => Math.exp(-r.mu), (r) => (r.act === 0 ? 1 : 0))} | binomial ${cal(Te, p0, (r) => (r.act === 0 ? 1 : 0))}`);
}

// rates: how each side's scoring follows the score, minute by minute. Not "what a side one goal
// down scores from here to the end" (that mixes what happens after the next goal), but the rate
// WHILE it is one goal down: goals scored in each state over the time spent in it (time counted
// on the goal clock and weighted by the side's pre-match rate and the red cards).
if (MODE === "rates") {
  const STATES = ["b2", "b1", "level", "a1", "a2"], st = (l) => (l <= -2 ? "b2" : l === -1 ? "b1" : l === 0 ? "level" : l === 1 ? "a1" : "a2");
  const shareOf = (e) => goalShare(Math.min(e.m.base + (e.m.add || 0), e.p === 1 ? 50 : 98), e.p);
  // per game: exposure and goals by state and part of the game (first half / second half)
  const tally = (g) => {
    const E = {}, G = {}; const add = (o, k, v) => { o[k] = (o[k] || 0) + v; };
    let hs = 0, as = 0, rh = 0, ra = 0, at = 0;
    const span = (to) => { // time from `at` to `to`, cut at half-time (0.445)
      for (const [a, b, part] of [[at, Math.min(to, 0.445), "1"], [Math.max(at, 0.445), to, "2"]]) { if (b <= a) continue; add(E, st(hs - as) + part, g.pre.xg.home * (b - a) * 0.72 ** rh * 1.22 ** ra); add(E, st(as - hs) + part, g.pre.xg.away * (b - a) * 0.72 ** ra * 1.22 ** rh); }
      at = Math.max(at, to);
    };
    for (const e of g.list) {
      const s2 = shareOf(e); span(s2);
      if (e.g) { const part = s2 <= 0.445 && e.p === 1 ? "1" : "2"; if (e.side === "h") { add(G, st(hs - as) + part, 1); hs++; } else { add(G, st(as - hs) + part, 1); as++; } }
      else if (e.side === "h") rh++; else ra++;
    }
    span(1);
    return { E, G };
  };
  const sets = { "set (b) train": train, "set (b) test": test };
  try { const { games: old } = loadGames(); const seen = new Set(games.map((g) => String(g.id))); const rest = old.filter((g) => g.kind !== "model" && !seen.has(String(g.id))); sets["set (a), games not in (b), train"] = rest.filter(isTrain); sets["set (a), games not in (b), test"] = rest.filter((g) => !isTrain(g)); } catch (e) { console.log("set (a) not read:", e.message); }
  const total = {};
  for (const [name, set] of Object.entries(sets)) {
    const per = set.map(tally), line = (part) => STATES.map((k) => { const keys = part ? [k + part] : [k + "1", k + "2"]; const E = sum(per, (t) => sum(keys, (q) => t.E[q] || 0)), G = sum(per, (t) => sum(keys, (q) => t.G[q] || 0)); const se = Math.sqrt(sum(per, (t) => (sum(keys, (q) => (t.G[q] || 0) - (G / E) * (t.E[q] || 0))) ** 2)) / E; return `${k} ×${(G / E).toFixed(2)} ±${se.toFixed(2)}`; }).join(" | ");
    console.log(`${name} (${set.length} games): ${line(null)}\n    first half:  ${line("1")}\n    second half: ${line("2")}`);
    if (/train/.test(name)) for (const t of per) for (const k of Object.keys(t.E)) { total[k] = total[k] || { E: 0, G: 0 }; total[k].E += t.E[k]; total[k].G += t.G[k] || 0; }
  }
  { // the scoring rate by the time since the last goal of either side (minute by minute, set (b), all games)
    const W = [["no goal yet", -1, -1], ["0-2 min after a goal", 0, 2], ["2-5", 2, 5], ["5-10", 5, 10], ["10-20", 10, 20], ["20-40", 20, 40], ["40+", 40, 999]];
    const E = W.map(() => 0), G = W.map(() => 0), perGame = [];
    const win = (since) => (since === null ? 0 : W.findIndex(([, a, b], i) => i > 0 && since >= a && since < b));
    const abs = (p, m) => (p === 1 ? m : 60 + m); // one running clock: the second half starts at "105" so the break never counts as 0-2 minutes
    for (const g of games) {
      const e0 = W.map(() => 0), g0 = W.map(() => 0);
      const goals = g.list.filter((e) => e.g).map((e) => ({ t: abs(e.p, e.m.base + (e.m.add || 0)), side: e.side }));
      const reds = g.list.filter((e) => !e.g).map((e) => ({ t: abs(e.p, e.m.base + (e.m.add || 0)), side: e.side }));
      for (const [p, from, to] of [[1, 0, 50], [2, 45, 98]]) for (let m = from; m < to; m++) {
        const t = abs(p, m), ds = goalShare(m + 1, p) - goalShare(m, p);
        if (ds <= 0) continue;
        const last = goals.filter((x) => x.t <= t).pop(), since = last ? t - last.t : null;
        const rh = reds.filter((x) => x.t <= t && x.side === "h").length, ra = reds.filter((x) => x.t <= t && x.side === "a").length;
        e0[win(since)] += (g.pre.xg.home * 0.72 ** rh * 1.22 ** ra + g.pre.xg.away * 0.72 ** ra * 1.22 ** rh) * ds;
      }
      goals.forEach((x, i) => { const prev = goals[i - 1]; g0[win(prev ? Math.max(0, x.t - prev.t) : null)]++; });
      perGame.push({ e0, g0 }); e0.forEach((v, i) => { E[i] += v; }); g0.forEach((v, i) => { G[i] += v; });
    }
    console.log("scoring rate by the time since the last goal of either side (1 = the pre-match rate on the goal clock), set (b):");
    W.forEach(([name], i) => { const r = G[i] / E[i], se = Math.sqrt(sum(perGame, (t) => (t.g0[i] - r * t.e0[i]) ** 2)) / E[i]; console.log(`  ${name.padEnd(22)} ×${r.toFixed(2)} ±${se.toFixed(2)}  (${G[i]} goals)`); });
  }
  { // the rate while the ball is in play (the two minutes after a goal left out), by the goals already scored in the game and the side's lead
    const cellOf = (T, l) => `${Math.min(T, 3)}:${st(l)}`, CELLS = ["0:level", "1:b1", "1:a1", "2:b2", "2:level", "2:a2", "3:b2", "3:b1", "3:level", "3:a1", "3:a2"];
    const abs = (p, m) => (p === 1 ? m : 60 + m);
    const PHASES = [["0-30'", 1, 0, 30], ["30'-HT", 1, 30, 99], ["45-60'", 2, 45, 60], ["60-75'", 2, 60, 75], ["75'-end", 2, 75, 999]], phaseOf = (p, m) => PHASES.findIndex(([, pp, a, b]) => pp === p && m >= a && m < b);
    const tallyCells = (g, byPhase = false) => {
      const E = {}, G = {}; let dead = 0, deadGoals = 0;
      const evs = g.list.map((e) => ({ ...e, t: abs(e.p, e.m.base + (e.m.add || 0)) }));
      const goals = evs.filter((e) => e.g);
      for (const [p, from, to] of [[1, 0, 50], [2, 45, 98]]) for (let m = from; m < to; m++) {
        const t = abs(p, m), ds = goalShare(m + 1, p) - goalShare(m, p);
        if (ds <= 0) continue;
        const past = evs.filter((x) => x.t <= t), pg = past.filter((x) => x.g), last = pg[pg.length - 1];
        const hs = pg.filter((x) => x.side === "h").length, as = pg.length - hs, rh = past.filter((x) => !x.g && x.side === "h").length, ra = past.filter((x) => !x.g && x.side === "a").length;
        const eh = g.pre.xg.home * ds * 0.72 ** rh * 1.22 ** ra, ea = g.pre.xg.away * ds * 0.72 ** ra * 1.22 ** rh;
        if (last && t - last.t < 2) { dead += eh + ea; continue; }
        const pre = byPhase ? phaseOf(p, m) + "|" : "";
        E[pre + cellOf(hs + as, hs - as)] = (E[pre + cellOf(hs + as, hs - as)] || 0) + eh; E[pre + cellOf(hs + as, as - hs)] = (E[pre + cellOf(hs + as, as - hs)] || 0) + ea;
      }
      goals.forEach((x, i) => { const before = goals.slice(0, i), hs = before.filter((y) => y.side === "h").length, as = before.length - hs, prev = before[before.length - 1];
        if (prev && x.t - prev.t < 2) { deadGoals++; return; }
        const c = (byPhase ? phaseOf(x.p, Math.min(x.m.base + (x.m.add || 0), x.p === 1 ? 49 : 97)) + "|" : "") + cellOf(hs + as, x.side === "h" ? hs - as : as - hs); G[c] = (G[c] || 0) + 1; });
      return { E, G, dead, deadGoals };
    };
    const table = (set) => { const per = set.map(tallyCells), out = {}; for (const c of CELLS) { const E = sum(per, (t) => t.E[c] || 0), G = sum(per, (t) => t.G[c] || 0), r = G / E; out[c] = { r, se: Math.sqrt(sum(per, (t) => ((t.G[c] || 0) - r * (t.E[c] || 0)) ** 2)) / E, G }; } out.dead = sum(per, (t) => t.deadGoals) / sum(per, (t) => t.dead); return out; };
    const tabs = Object.entries(sets).map(([name, set]) => [name, table(set)]);
    console.log("rate while the ball is in play, by goals already scored in the game : the side's lead (the two minutes after a goal left out):");
    for (const c of CELLS) console.log(`  ${c.padEnd(9)} ` + tabs.map(([name, t]) => `${name.replace("set ", "").replace(", games not in (b),", " only")}: ×${t[c].r.toFixed(2)} ±${t[c].se.toFixed(2)}`).join(" | "));
    console.log("  in the two minutes after a goal: " + tabs.map(([name, t]) => `×${t.dead.toFixed(2)}`).join(" | "));
    const six = (set, phases = null) => { // rate = zero before the first goal; after it, open × (b2 | b1 | 1 | a1 | a2) by the side's lead; `phases`: only those parts of the game
      const per = set.map((g) => tallyCells(g, !!phases)), E = {}, G = {}, keys = (c) => (phases ? phases.map((p) => p + "|" + c) : [c]); for (const c of CELLS) { E[c] = sum(per, (t) => sum(keys(c), (k) => t.E[k] || 0)); G[c] = sum(per, (t) => sum(keys(c), (k) => t.G[k] || 0)); }
      const L = { b2: 1, b1: 1, level: 1, a1: 1, a2: 1 }, after = CELLS.filter((c) => !c.startsWith("0:")), lead = (c) => c.split(":")[1]; let open = 1;
      for (let it = 0; it < 50; it++) { open = sum(after, (c) => G[c]) / sum(after, (c) => E[c] * L[lead(c)]); for (const k of ["b2", "b1", "a1", "a2"]) { const cs = after.filter((c) => lead(c) === k); L[k] = sum(cs, (c) => G[c]) / (open * sum(cs, (c) => E[c])); } }
      const r2 = (x) => Math.round(x * 100) / 100;
      return { zero: r2(G["0:level"] / E["0:level"]), open: r2(open), b2: r2(L.b2), b1: r2(L.b1), a1: r2(L.a1), a2: r2(L.a2) };
    };
    { // by part of the game: before the first goal, level after a goal, behind, ahead (set (b), each half of the games)
      const groups = [["0-0", (c) => c === "0:level"], ["level after a goal", (c) => /^[123]:level$/.test(c)], ["behind", (c) => /:b[12]$/.test(c)], ["ahead", (c) => /:a[12]$/.test(c)]];
      for (const [name, set] of [["set (b) train", train], ["set (b) test", test], ["set (b) all", games]]) {
        const per = set.map((g) => tallyCells(g, true));
        console.log(`  by part of the game, ${name}:`);
        PHASES.forEach(([ph], pi) => console.log(`    ${ph.padEnd(8)} ` + groups.map(([gn, f]) => { const keys = CELLS.filter(f).map((c) => pi + "|" + c); const E = sum(per, (t) => sum(keys, (k) => t.E[k] || 0)), G = sum(per, (t) => sum(keys, (k) => t.G[k] || 0)), r = G / E; return `${gn} ×${r.toFixed(2)} ±${(Math.sqrt(sum(per, (t) => sum(keys, (k) => (t.G[k] || 0) - r * (t.E[k] || 0)) ** 2)) / E).toFixed(2)}`; }).join(" | ")));
      }
    }
    { // the lead effect by who the side is: the stronger or the weaker of the two before kick-off (set (b))
      const who = (g) => { const E = {}, G = {}; const evs = g.list.map((e) => ({ ...e, t: abs(e.p, e.m.base + (e.m.add || 0)) })), goals = evs.filter((e) => e.g), strong = g.pre.xg.home >= g.pre.xg.away ? "h" : "a";
        const key = (side, l, late) => `${side === strong ? "stronger" : "weaker"} ${l < 0 ? "behind" : l > 0 ? "ahead" : "level"} ${late ? "60'+" : "before 60'"}`;
        for (const [p, from, to] of [[1, 0, 50], [2, 45, 98]]) for (let m = from; m < to; m++) {
          const t = abs(p, m), ds = goalShare(m + 1, p) - goalShare(m, p); if (ds <= 0) continue;
          const past = evs.filter((x) => x.t <= t), pg = past.filter((x) => x.g), last = pg[pg.length - 1]; if (last && t - last.t < 2) continue;
          const hs = pg.filter((x) => x.side === "h").length, as = pg.length - hs, rh = past.filter((x) => !x.g && x.side === "h").length, ra = past.filter((x) => !x.g && x.side === "a").length, late = p === 2 && m >= 60;
          const kh = key("h", hs - as, late), ka = key("a", as - hs, late); E[kh] = (E[kh] || 0) + g.pre.xg.home * ds * 0.72 ** rh * 1.22 ** ra; E[ka] = (E[ka] || 0) + g.pre.xg.away * ds * 0.72 ** ra * 1.22 ** rh;
        }
        goals.forEach((x, i) => { const before = goals.slice(0, i), hs = before.filter((y) => y.side === "h").length, as = before.length - hs, prev = before[before.length - 1]; if (prev && x.t - prev.t < 2) return; const k = key(x.side, x.side === "h" ? hs - as : as - hs, x.p === 2 && x.m.base >= 60); G[k] = (G[k] || 0) + 1; });
        return { E, G };
      };
      for (const [name, set] of [["train", train], ["test", test], ["all", games]]) { const per = set.map(who), keys = [...new Set(per.flatMap((t) => Object.keys(t.E)))].sort();
        console.log(`  by who the side is, set (b) ${name}: ` + keys.map((k) => { const E = sum(per, (t) => t.E[k] || 0), G = sum(per, (t) => t.G[k] || 0), r = G / E; return `${k} ×${r.toFixed(2)} ±${(Math.sqrt(sum(per, (t) => ((t.G[k] || 0) - r * (t.E[k] || 0)) ** 2)) / E).toFixed(2)}`; }).join(" | ")); }
    }
    for (const [name, set] of Object.entries(sets)) console.log(`  in six numbers, ${name}: ${JSON.stringify(six(set))}`);
    const bothTrain = Object.entries(sets).filter(([n]) => /train/.test(n)).flatMap(([, v]) => v);
    console.log("  in six numbers, both train halves together: " + JSON.stringify(six(bothTrain)));
    for (const [cut, early, late] of [["60'", [0, 1, 2], [3, 4]], ["75'", [0, 1, 2, 3], [4]]]) {
      console.log(`  early and late, cut at ${cut}: set (b) train ${JSON.stringify(six(train, early))} then ${JSON.stringify(six(train, late))} | set (b) test ${JSON.stringify(six(test, early))} then ${JSON.stringify(six(test, late))}`);
      console.log(`    both train halves together, for LIVE_TUNE.chain (cut at ${cut}): "early": ${JSON.stringify(six(bothTrain, early))}, "late": ${JSON.stringify(six(bothTrain, late))}`);
    }
    const pooled = table([...Object.entries(sets).filter(([n]) => /train/.test(n)).flatMap(([, v]) => v)]);
    console.log("  both train halves together, for LIVE_TUNE.chain: " + JSON.stringify(Object.fromEntries(CELLS.map((c) => [c, Math.round(pooled[c].r * 100) / 100]))));
  }
  const all = (k) => ({ E: (total[k + "1"]?.E || 0) + (total[k + "2"]?.E || 0), G: (total[k + "1"]?.G || 0) + (total[k + "2"]?.G || 0) });
  console.log("both train halves together: " + STATES.map((k) => `${k} ×${(all(k).G / all(k).E).toFixed(3)}`).join(" | "));
  console.log("  for lib/model.js LIVE_TUNE.chain: { " + STATES.map((k) => `${k}: ${(all(k).G / all(k).E).toFixed(2)}`).join(", ") + " }");
}

// kinds: every bet the engine could offer as a pick (estimated price 1.25 to 2.00), by kind of
// bet and by what it needs from the rest of the game: what it said against how often it won, on
// each half of the games. A kind that wins clearly less often than it says on both halves is
// not offered as a pick (lib/livecoupon.js weakPick).
if (MODE === "kinds") {
  const sitOf = (key, hs, as) => {
    const lead = hs - as, tot = hs + as; let x;
    const side = (l) => (l >= 2 ? "leading by 2+" : l === 1 ? "leading by 1" : l === 0 ? "level" : "behind");
    if (key === "1" || key === "2") return "win, " + side(key === "1" ? lead : -lead);
    if (key === "1X" || key === "X2") return "side or draw, " + side(key === "1X" ? lead : -lead);
    if (key === "12") return "no draw, " + (lead === 0 ? "level now" : Math.abs(lead) === 1 ? "one goal between them" : "two or more between them");
    if (key === "X") return "draw";
    if ((x = key.match(/^O(\d+(?:\.\d+)?)$/))) { const need = Math.floor(+x[1]) + 1 - tot; return "over, needs " + (need <= 1 ? "1 goal" : "2+ goals"); }
    if ((x = key.match(/^U(\d+(?:\.\d+)?)$/))) { const room = Math.floor(+x[1]) - tot; return "under, " + (room <= 0 ? "no goal allowed" : room === 1 ? "one goal allowed" : "2+ goals allowed"); }
    if ((x = key.match(/^([HA])O/))) return "side scores again, " + side(x[1] === "H" ? lead : -lead);
    if (key === "BTTS_Y") return "both score: yes, " + (hs === 0 && as === 0 ? "neither has" : "one has");
    if (key === "BTTS_N") return "both score: no, " + (hs === 0 && as === 0 ? "neither has" : "one has");
    return key;
  };
  const cells = new Map();
  const add = (k, half, p, y, id) => { const c = cells.get(k) || { tr: { n: 0, p: 0, y: 0, by: new Map() }, te: { n: 0, p: 0, y: 0, by: new Map() } }; const h = c[half]; h.n++; h.p += p; h.y += y; h.by.set(id, (h.by.get(id) || 0) + y - p); cells.set(k, c); };
  for (const g of games) for (const at of [10, 20, 30, 40, "HT", 50, 60, 70, 80]) {
    const ev = stateAt(g, at), L = liveAnalyse(ev, g.pre);
    if (!L?.probs) continue;
    const half = isTrain(g) ? "tr" : "te", when = at === "HT" ? "HT" : at <= 45 ? "1st half" : at <= 60 ? "46-60'" : "61-80'";
    for (const m of liveMarkets(ev, L)) {
      const odds = (1 / m.p) / 1.07; if (!(odds >= 1.25 && odds < 2)) continue;
      const y = won(m.key, g.hs, g.as) ? 1 : 0, band = odds < 1.5 ? "≈1.25-1.50" : "≈1.50-2.00", sit = sitOf(m.key, ev.home.score, ev.away.score);
      add(sit, half, m.p, y, g.id); add(sit + " | " + band, half, m.p, y, g.id); add(sit + " | " + when, half, m.p, y, g.id);
    }
  }
  const line = (h) => (h.n ? `said ${(100 * h.p / h.n).toFixed(1)} → won ${(100 * h.y / h.n).toFixed(1)} (${(100 * (h.y - h.p) / h.n >= 0 ? "+" : "")}${(100 * (h.y - h.p) / h.n).toFixed(1)} ±${(100 * Math.sqrt(sum([...h.by.values()], (x) => x * x)) / h.n).toFixed(1)}, ${h.n})` : "none");
  const keys = [...cells.keys()].sort();
  console.log("\nkind of bet, what it needs | train half | test half   (bets the engine could offer at an estimated price of 1.25 to 2.00)");
  for (const k of keys) { const c = cells.get(k); if (c.tr.n + c.te.n < 400) continue; const gap = (h) => (h.n ? (h.y - h.p) / h.n : 0), flag = gap(c.tr) < -0.02 && gap(c.te) < -0.02 ? "  <-- weak on both halves" : gap(c.tr) > 0.02 && gap(c.te) > 0.02 ? "  (better than said on both)" : ""; console.log(`${k.includes("|") ? "      " : "  "}${k.padEnd(k.includes("|") ? 52 : 56)} ${line(c.tr)} | ${line(c.te)}${flag}`); }
}

// best: what every game in play is given (its one best live bet, lib/livecoupon.js gameBests) and
// the live cote 2 and cote 3 (buildLiveCoupon, strict), on the half of the games kept aside.
if (MODE === "best") {
  const pc = (x) => (100 * x).toFixed(1);
  const cal = (list) => { const by = new Map(); for (const r of list) by.set(r.id, (by.get(r.id) || 0) + r.y - r.p); return `said ${pc(sum(list, (r) => r.p) / list.length)} → won ${pc(sum(list, (r) => r.y) / list.length)} (±${pc(Math.sqrt(sum([...by.values()], (x) => x * x)) / list.length)}, ${list.length})`; };
  const fam = (k) => (/^[12]$/.test(k) ? "win" : /^(1X|X2)$/.test(k) ? "side or draw" : /^O/.test(k) ? "over" : /^U/.test(k) ? "under" : k === "BTTS_Y" ? "both score" : "side scores again");
  for (const [name, set] of [["TEST half", test], ["TRAIN half", train]]) {
    // each game at nine moments: the bet it is given
    const rows = []; let states = 0;
    for (const g of set) for (const at of [10, 20, 30, 40, "HT", 50, 60, 70, 80]) {
      const ev = stateAt(g, at); states++;
      const b = gameBests([{ ev, analysis: g.pre }]).games[g.id]?.best;
      if (b) rows.push({ id: g.id, at, key: b.key, p: b.p, y: won(b.key, g.hs, g.as) ? 1 : 0 });
    }
    console.log(`\n-- ${name}: every game's best live bet, at nine moments of the game: a bet for ${pc(rows.length / states)}% of the moments | ${cal(rows)}`);
    console.log("   by chance: " + [[0.55, 0.62], [0.62, 0.68], [0.68, 0.76]].map(([a, b]) => `${Math.round(a * 100)}–${Math.round(b * 100)}%: ${cal(rows.filter((r) => r.p >= a && r.p < b))}`).join(" | "));
    const by = {}; for (const r of rows) (by[fam(r.key)] = by[fam(r.key)] || []).push(r);
    console.log("   by kind: " + Object.entries(by).sort((a, b) => b[1].length - a[1].length).map(([k, l]) => `${k} ${cal(l)}`).join(" | "));
    if (name !== "TEST half") continue;
    // the live cote 2 and cote 3 as a visitor would have found them, every ten minutes
    const list = set.map((g) => ({ g, kick: Date.parse(g.date) })).filter((x) => Number.isFinite(x.kick)).sort((a, b) => a.kick - b.kick), byId = new Map(list.map((x) => [x.g.id, x.g]));
    const clockAt = (el) => (el < 1 ? null : el <= 45 ? Math.ceil(el) : el <= 47 ? 45 : el <= 62 ? "HT" : el <= 62 + 45 ? 45 + Math.ceil(el - 62) : null);
    const STEP = 10 * 60e3, SPAN = 110 * 60e3;
    for (const target of [2, 3]) {
      const seen = new Map(); let lo = 0, moments = 0, withOne = 0, legs = 0;
      for (let T = list[0].kick; T <= list[list.length - 1].kick + SPAN; T += STEP) {
        while (lo < list.length && list[lo].kick + SPAN < T) lo++;
        if (lo >= list.length) break;
        if (list[lo].kick > T) { T += Math.floor((list[lo].kick - T) / STEP) * STEP; if (list[lo].kick > T) continue; }
        const rows2 = [];
        for (let i = lo; i < list.length && list[i].kick <= T; i++) { const at = clockAt((T - list[i].kick) / 60e3); if (at !== null) rows2.push({ ev: stateAt(list[i].g, at), analysis: list[i].g.pre }); }
        if (!rows2.length) continue;
        moments++;
        const c = buildLiveCoupon(rows2, { target, strict: true, maxLegs: 4 });
        if (!c.legs.length) continue;
        withOne++; legs += c.legs.length;
        const id = c.legs.map((l) => l.eventId + ":" + l.key).sort().join("|");
        if (!seen.has(id)) seen.set(id, { id: c.legs[0].eventId, p: c.legs.reduce((a, l) => a * l.p, 1), odds: c.odds, y: c.legs.every((l) => { const g = byId.get(l.eventId); return won(l.key, g.hs, g.as); }) ? 1 : 0 });
      }
      const u = [...seen.values()];
      console.log(`   live cote ${target}: a coupon at ${pc(withOne / moments)}% of the moments with football in play (${(legs / (withOne || 1)).toFixed(1)} legs on average) | distinct coupons: ${u.length ? cal(u) : "none"} | average ≈odds ${(sum(u, (r) => r.odds) / (u.length || 1)).toFixed(2)}`);
    }
  }
}
