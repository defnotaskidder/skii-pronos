import { NextResponse } from "next/server";
import { analysedBoard, remember } from "../../../lib/board";
import { bestLivePicks, gameBests } from "../../../lib/livecoupon";
import { bookAgrees, extraLive, withRealPrices } from "../../../lib/morelive";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

// Every football game in play that the engine stands behind, with its one best live bet
// (lib/livecoupon.js gameBests: the likeliest bet of a kind that proved true on replayed games,
// at an estimated price worth taking; none when the game has no such bet), and the game that
// holds the ultimate live pick, if any. Re-read every 20 seconds.
//   { games: { [eventId]: { best, alts } }, ultimate: { eventId, key } | null, ultimates: [{ eventId, key }], live }
// ultimates: every bet that passes the ultimate checks right now, best first: a page keeps the one
// it shows while it is still in the list.
export async function GET() {
  try {
    const out = await remember("livebest", 20e3, async () => {
      const rows = await analysedBoard(2);
      const { games, live } = gameBests(rows);
      const x = await extraLive(rows.map((r) => r.ev)).catch(() => ({ known: [], pricesAt: null }));
      const us = withRealPrices(bestLivePicks(rows, { level: "ultimate", max: 8 }).picks, x).filter(bookAgrees).map((u) => ({ eventId: u.eventId, key: u.key, label: u.label, p: u.p, odds: u.odds }));
      return { games, live, ultimate: us[0] ? { eventId: us[0].eventId, key: us[0].key } : null, ultimates: us };
    });
    return NextResponse.json({ ...out, at: new Date().toISOString() }, { headers: { "cache-control": "public, s-maxage=15, stale-while-revalidate=30" } });
  } catch (e) {
    return NextResponse.json({ games: {}, ultimate: null, error: e.message }, { status: 502 });
  }
}
