"use client";
// Every football game in play with its one best live bet (/api/live-best), read every 30 seconds.
// A bet already on screen stays while the engine still lists it for that game and it is no more
// than 6 points under the game's best one: a card does not jump from bet to bet at each refresh.
// The game that holds the ultimate live pick shows that bet, and stays the ultimate one while it
// still passes the checks (it does not hop between two games as close as each other).
import { useEffect, useRef, useState } from "react";

export function useLiveBest() {
  const [state, setState] = useState({ bets: {}, ultimate: null });
  const shown = useRef({});
  const top = useRef(null); // the ultimate pick on screen: { eventId, key }
  useEffect(() => {
    let alive = true, timer;
    const get = async () => {
      if (document.visibilityState !== "hidden") {
        try {
          const d = await (await fetch("/api/live-best")).json();
          if (alive && !d.error) {
            const next = {};
            for (const [id, g] of Object.entries(d.games || {})) {
              const prev = shown.current[id];
              const held = prev && prev.key !== g.best.key ? (g.alts || []).find((a) => a.key === prev.key && a.p >= g.best.p - 0.06) : null;
              next[id] = held ? { ...g.best, ...held } : g.best;
            }
            const list = d.ultimates || (d.ultimate ? [d.ultimate] : []);
            const u = list.find((x) => top.current && x.eventId === top.current.eventId && x.key === top.current.key) || list[0] || null;
            top.current = u ? { eventId: u.eventId, key: u.key } : null;
            if (u && d.games?.[u.eventId]) { const g = d.games[u.eventId]; next[u.eventId] = { ...g.best, ...([g.best, ...(g.alts || [])].find((x) => x.key === u.key) || (u.label ? { key: u.key, label: u.label, p: u.p, odds: u.odds } : {})) }; }
            shown.current = next;
            setState({ bets: next, ultimate: u ? u.eventId : null });
          }
        } catch { /* the cards simply keep what they show */ }
      }
      if (alive) timer = setTimeout(get, 30e3);
    };
    get();
    return () => { alive = false; clearTimeout(timer); };
  }, []);
  return state;
}
