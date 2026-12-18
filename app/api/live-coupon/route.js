import { NextResponse } from "next/server";
import { analysedBoard, remember } from "../../../lib/board";
import { buildLiveCoupon, liveGames } from "../../../lib/livecoupon";
import { bookPool, extraLive } from "../../../lib/morelive";

export const maxDuration = 60;

// Live coupons, re-built every 20 seconds from the games in play; every price is an estimate (no
// live odds feed).
//   ?target=20 (2–500)      the best live coupon for that target; ?exclude=id,id for another combination
//   ?keep=id:key:odds,…     the legs the visitor already sees (odds: the price when first shown): they
//                           stay while they are still worth taking, so the coupon does not change at each refresh
//   ?games=1                also the games in play with their markets, for a visitor's own live coupon
//   ?strict=1               the live cote 2 and cote 3: no coupon at all rather than one short of its target
export async function GET(request) {
  const sp = request.nextUrl.searchParams;
  const target = Math.min(500, Math.max(2, Number(sp.get("target")) || 20));
  const exclude = (sp.get("exclude") || "").split(",").filter(Boolean).slice(0, 100);
  const withGames = sp.get("games") === "1";
  const strict = sp.get("strict") === "1";
  const keep = (sp.get("keep") || "").split(",").map((x) => x.split(":")).filter((x) => x.length >= 2 && /^[\w.-]{1,24}$/.test(x[0]) && /^[\w.+-]{1,16}$/.test(x[1])).slice(0, 12)
    .map(([eventId, key, odds]) => ({ eventId, key, odds: Number(odds) || 0 }));
  try {
    const build = async () => {
      const rows = await analysedBoard(2);
      // the second source's games the bookmaker prices in play join the pool at their real prices
      // (never once the reading is 15 minutes old, nor once the score has moved since it)
      const x = await extraLive(rows.map((r) => r.ev)).catch(() => ({ games: [], pricesAt: null }));
      const extra = bookPool(x.games, x.pricesAt);
      const coupon = buildLiveCoupon(rows, { target, exclude, keep, extra, strict, maxLegs: target > 100 ? 12 : target > 20 ? 10 : target > 4 ? 8 : 4 });
      return withGames ? { coupon, games: liveGames(rows) } : { coupon };
    };
    // a visitor's own kept legs are theirs alone: built at once (the board itself is shared), never cached
    const out = keep.length ? await build() : await remember(`livecoupon:${target}:${withGames ? 1 : 0}:${strict ? 1 : 0}:${exclude.join(",")}`, 20e3, build);
    return NextResponse.json({ ...out, at: new Date().toISOString() }, { headers: { "cache-control": keep.length ? "private, no-store" : "public, s-maxage=15, stale-while-revalidate=30" } });
  } catch (e) {
    return NextResponse.json({ error: e.message }, { status: 502 });
  }
}
