// Finished games with what happened minute by minute: goals, red cards, and every shot and corner
// with its side (ESPN summaries, fetched gently), plus the closing 1X2 and goals line. Only the
// competitions whose summaries keep the full play-by-play. livestats.mjs replays them to measure
// what the shots seen so far say about the goals still to come.
//   node statpull.mjs [max games, default 9000] [months, default 202508..202612]
// Writes livestats.json (git-ignored); run again to resume.
import fs from "node:fs";
const here = (f) => new URL(f, import.meta.url);
const LEAGUES = ["eng.1", "esp.1", "ita.1", "ger.1", "fra.1", "eng.2", "ned.1", "por.1", "uefa.champions", "uefa.europa", "uefa.europa.conf", "bra.1", "arg.1", "mex.1", "usa.1", "col.1", "chi.1", "aus.1"];
const N = Number(process.argv[2] || 9000);
const MONTHS = (process.argv[3] || "202508,202509,202510,202511,202512,202601,202602,202603,202604,202605,202606,202607,202608,202609,202610,202611,202612").split(",");
const UA = { accept: "application/json", "user-agent": "Mozilla/5.0 (compatible; SkiiPronos/1.0)" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  for (let t = 0, w = 2000; t < 6; t++, w *= 2) {
    try { const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(25000) }); if (r.ok) return await r.json(); if (r.status === 404 || r.status === 400) return null; } catch { /* retry */ }
    await sleep(w);
  }
  return null;
}
const dec = (ml) => { const x = Number(ml); return !Number.isFinite(x) || x === 0 ? null : Math.round((x > 0 ? 1 + x / 100 : 1 + 100 / -x) * 1000) / 1000; };
const CODE = { "shot-on-target": "S", "shot-off-target": "s", "shot-blocked": "b", "shot-hit-woodwork": "w", "corner-awarded": "c" };
const file = here("./livestats.json");
const out = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
const done = new Set(out.map((g) => g.id));
const todo = [];
for (const lg of LEAGUES) for (const ym of MONTHS) {
  const d = await get(`https://site.api.espn.com/apis/site/v2/sports/soccer/${lg}/scoreboard?dates=${ym}&limit=1000`);
  for (const e of d?.events || []) if (e.status?.type?.completed && !done.has(e.id) && !todo.some((x) => x.id === e.id)) todo.push({ id: e.id, lg, date: e.date });
  await sleep(120);
}
// spread over the competitions and the months rather than one league at a time
todo.sort((a, b) => (Number(a.id) % 9973) - (Number(b.id) % 9973));
const list = todo.slice(0, Math.max(0, N - out.length));
console.log(new Date().toISOString().slice(11, 19), "already", out.length, "| finished games not read yet", todo.length, "| reading", list.length);
let i = 0, fail = 0, thin = 0, since = 0;
const save = () => fs.writeFileSync(file, JSON.stringify(out));
async function worker() {
  while (i < list.length) {
    const g = list[i++];
    const d = await get(`https://site.api.espn.com/apis/site/v2/sports/soccer/${g.lg}/summary?event=${g.id}`);
    if (!d) { fail++; continue; }
    const c = d.header?.competitions?.[0]?.competitors || [], H = c.find((x) => x.homeAway === "home"), A = c.find((x) => x.homeAway === "away");
    if (!H || !A) { fail++; continue; }
    const sideOf = (name) => (name === H.team?.displayName ? "h" : name === A.team?.displayName ? "a" : null);
    // goals and red cards: the key events (they carry the team id), as livepull.mjs reads them
    const ev = (d.keyEvents || []).filter((k) => (k.scoringPlay || /red/i.test(k.type?.text || "")) && !/shootout/i.test(k.type?.text || ""))
      .map((k) => ({ c: k.clock?.displayValue || "", p: k.period?.number ?? null, t: k.type?.text || "", g: !!k.scoringPlay, team: k.team?.id ?? null }));
    // shots and corners: the play-by-play
    const st = [];
    for (const x of d.commentary || []) { const k = CODE[x.play?.type?.type]; if (k) st.push([x.play.period?.number ?? null, x.play.clock?.displayValue || "", k, sideOf(x.play.team?.displayName)]); }
    if (st.length < 6) thin++;
    const pc = (d.pickcenter || [])[0] || (d.odds || [])[0];
    const box = (t) => { const s = Object.fromEntries(((d.boxscore?.teams || []).find((b) => b.team?.id === t.id)?.statistics || []).map((x) => [x.name, Number(x.displayValue)])); return { sh: s.totalShots ?? null, sot: s.shotsOnTarget ?? null, co: s.wonCorners ?? null, po: s.possessionPct ?? null }; };
    out.push({ id: g.id, league: g.lg, date: g.date, hs: Number(H.score), as: Number(A.score), home: H.id, away: A.id,
      o: pc ? { h: dec(pc.homeTeamOdds?.moneyLine), d: dec(pc.drawOdds?.moneyLine), a: dec(pc.awayTeamOdds?.moneyLine), line: Number(pc.overUnder) || null, over: dec(pc.overOdds), under: dec(pc.underOdds) } : null,
      ev, st, box: { h: box(H), a: box(A) } });
    if (++since >= 250) { since = 0; save(); console.log(new Date().toISOString().slice(11, 19), "read", out.length, "| failed", fail, "| without play-by-play", thin); }
    await sleep(150);
  }
}
await Promise.all([worker(), worker(), worker(), worker(), worker()]);
save();
console.log(new Date().toISOString().slice(11, 19), "done: games", out.length, "| failed", fail, "| without play-by-play", thin);
