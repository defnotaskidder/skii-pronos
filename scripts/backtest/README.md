# Backtests behind the engine's choices

Every claim in `lib/calibration.js`, `lib/model.js` (scoring shift, live goal clock) and the README was measured with these. Run from this folder with Node 20+.

On the site's own graded picks (public API, read-only):
- `node pull.mjs` — download the graded picks into `picks.json` (git-ignored data, re-create it).
- `node walk3.mjs` — walk-forward test of learned corrections: each day forecast from earlier days only (raw model, the old bucket + league scheme, market-family offsets…). Lower log loss is better.
- `node walk4.mjs` — do "strong" / "weak" league labels predict anything? (They did not.)
- `node goaltimes.mjs 700` — when goals are scored (ESPN summaries of finished games), for the live clock.

The live model and the OP live pick, on finished games replayed minute by minute (run these with `node --import ./lib-register.mjs <script>`: they import the site's own `lib/` code):
- `node livepull.mjs 2400` — goal and red-card timelines of graded games, with each side (`livetimes.json`, git-ignored; needs `picks.json`).
- `live.mjs` — every live market at twelve check points against the final score: said → won by market, minute and game state.
- `liverate.mjs` — goals scored after each check point against the goals the model expected, by state (the leader / trailer multipliers).
- `livefit.mjs priced` — fits those multipliers on half of the games and scores them, and any settings given on the command line, on the other half.
- `livedraw.mjs` — the draw and the low-scoring bets; is the goal expectation rebuilt from the 1X2 stretched? (It is not.)
- `liveop.mjs` — the OP pick as a visitor would have seen it every five minutes, graded; the numbers shown on the card (`OP_RECORD`).
- `node statpull.mjs 9000` — finished games of the 18 competitions whose feed keeps the play-by-play, August 2025 onwards: closing prices, goals and red cards, every shot and corner with its minute and side (`livestats.json`, git-ignored, resumable; about 20 minutes for 8,600 games).
- `livestats.mjs fit` — do the statistics seen so far say anything about the goals still to come? Goals after each check point against what the live model expected, by shots, saved shots and corners; each term fitted on half of the games and scored on the other half. `livestats.mjs check` runs the setting in use through the site's own code (log loss of every live market with and without the shots, the readings they move, the OP pick with and without them); `check '{"ahead1":1}'` scores other settings against the site's. `livestats.mjs shape` — is the number of goals still to come spread like a Poisson count? (It is narrower.) `livestats.mjs kinds` — every bet the engine could offer as a pick, by kind and by what it needs from the rest of the game, said against won on each half of the games: the kinds `weakPick` leaves out. `livestats.mjs best` — the one best live bet each game is given and the live cote 2 and cote 3. `livestats.mjs rates` — why: each side's scoring rate minute by minute, by the time since the last goal, the goals already scored, the lead, the part of the game and who the side is; prints the numbers of `LIVE_TUNE.chain`. `livestats.mjs op` — the OP pick as a visitor would have seen it, every five minutes from the real kick-off times: the numbers on the card (`OP_RECORD`). Add `1x2` to rebuild the pre-match read from the three prices alone, as a restarted server does.
- `formtest.mjs` — does recent form say anything the closing price does not? Favourites at 60% or more, grouped by their own and the underdog's last five games: what the price said against how often they won. On 6,151 such favourites the price is right (69.8% said, 69.9% won) and no form group is off by more than its noise: a favourite that won 4–5 of its last five wins as often as its price says (+0.2 ±1.2), and so does one that won 2 or fewer (+0.9 ±0.9). Choosing coupon legs on form does not make them safer than their price.
- `livehold.mjs` — how often the live coupon changes what it recommends, minute by minute, with nothing happening on the pitch: the rule before 22 Nov 2026, today's rule rebuilt from nothing, and today's rule as the page uses it (the legs on screen are kept). `holdline.mjs [gameIndex]` prints one game's timeline, before and now.

On the closing-line history in `.cache/soccer` (`node scripts/soccer-history.mjs`, then `node scripts/train-soccer.mjs`):
- `node base.mjs` — predicted vs actual for every market the score matrix prices.
- `node shape.mjs '[{"rho":-0.07},{"c3":0.1}]' 3` — alternative score-matrix shapes, train vs hold-out.
- `node shift.mjs` — would a constant shift make a derived market truer on the hold-out season?
- `node devig.mjs` — ways of removing the bookmaker's margin.
- `node opcote.mjs` — the OP cote 2 (best pair or treble of priced favourites reaching odds 2) rebuilt for every day of the history at closing prices: announced chance against how often it landed, and variants (totals, two legs, three legs, short favourites only).

Change the engine only when the hold-out (or walk-forward) number improves by more than its standard error.
