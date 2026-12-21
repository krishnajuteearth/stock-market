// Replays intraday rules on past sessions of 5-minute candles. Pure.
// A rule is a function (candles so far) -> 'CE' (want to be long), 'PE' (short) or null (flat).
// It only ever sees candles up to the current one, so it cannot peek ahead.
// Results are in index points per unit, before costs: an option buyer also pays time decay,
// the spread and charges, so real results are worse. shortcut: no option pricing here because
// that needs India VIX for every past day; add it if point results look worth pursuing.
import { chartSignal } from './options.js';
import { patterns } from './candles.js';

const IST = 5.5 * 36e5, CUTOFF_MIN = 15 * 60 + 15;
const lastBias = (bars) => patterns(bars).findLast((p) => p.bias !== 'neutral')?.bias ?? null;
const SIDE = { bullish: 'CE', bearish: 'PE' };

export const RULES = {
  // the app's current rule: opening range plus 9/21 EMA
  'Opening range + EMA': (bars) => chartSignal(bars.map((b) => b.c)).side,
  // follow the latest directional candle pattern (engulfing, hammer, shooting star)
  'Candle patterns only': (bars) => SIDE[lastBias(bars)] ?? null,
  // the current rule, but only while the latest candle pattern points the same way
  'Both must agree': (bars) => { const side = RULES['Opening range + EMA'](bars); return side && SIDE[lastBias(bars)] === side ? side : null; },
};

// One session. Acts at each candle's close; flat by 15:15 India time; at most maxPerDay entries.
// Returns trades [{ side, entry, exit, points }].
export function replayDay(bars, rule, { maxPerDay = 3 } = {}) {
  const trades = [];
  let pos = null;
  bars.forEach((b, i) => {
    const late = ((b.t + 5 * 6e4 + IST) % 864e5) / 6e4 >= CUTOFF_MIN || i === bars.length - 1;
    const want = late ? null : rule(bars.slice(0, i + 1));
    if (pos && want !== pos.side) { trades.push({ ...pos, exit: b.c, points: (b.c - pos.entry) * (pos.side === 'CE' ? 1 : -1) }); pos = null; }
    if (!pos && want && trades.length < maxPerDay) pos = { side: want, entry: b.c };
  });
  return trades;
}

// days: [[candle, ...], ...]. costPoints is charged once per trade.
export function replay(days, rule, { costPoints = 0, ...opts } = {}) {
  const perDay = days.map((bars) => replayDay(bars, rule, opts).reduce((s, t) => s + t.points - costPoints, 0));
  const trades = days.flatMap((bars) => replayDay(bars, rule, opts));
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  return {
    days: days.length, trades: trades.length, wins: trades.filter((t) => t.points > costPoints).length,
    points: sum(perDay), avgPerTrade: trades.length ? sum(perDay) / trades.length : null,
    daysUp: perDay.filter((p) => p > 0).length, daysDown: perDay.filter((p) => p < 0).length,
    bestDay: Math.max(...perDay), worstDay: Math.min(...perDay), perDay,
  };
}
