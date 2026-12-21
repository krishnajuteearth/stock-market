// Candle reading for one session of bars [{ o, h, l, c }], oldest first. Pure.
// It describes what the candles did; it does not predict the next one.
// shortcut: no volume checks, because Yahoo reports zero volume for the Nifty index;
// add them if this is pointed at a stock or a futures contract.

const MEANING = {
  'Bullish engulfing': 'A rising candle fully covers the falling one before it: buyers took over for that bar',
  'Bearish engulfing': 'A falling candle fully covers the rising one before it: sellers took over for that bar',
  Hammer: 'Long lower wick after a fall: sellers pushed down but buyers brought the price back',
  'Shooting star': 'Long upper wick after a rise: buyers pushed up but sellers brought the price back',
  Doji: 'Open and close almost equal on a wide candle: neither side won',
};

// Patterns found, oldest first: [{ index, name, bias: 'bullish' | 'bearish' | 'neutral', meaning }].
// Only candles at least as tall as the session's average count, so tiny bars are not labelled.
export function patterns(bars) {
  const avg = bars.reduce((s, b) => s + (b.h - b.l), 0) / (bars.length || 1);
  const out = [];
  const add = (index, name, bias) => out.push({ index, name, bias, meaning: MEANING[name] });
  bars.forEach((b, i) => {
    const body = Math.abs(b.c - b.o), range = b.h - b.l;
    const upper = b.h - Math.max(b.o, b.c), lower = Math.min(b.o, b.c) - b.l;
    const p = bars[i - 1];
    if (p && p.c < p.o && b.c > b.o && b.o <= p.c && b.c >= p.o && body > p.o - p.c) return add(i, 'Bullish engulfing', 'bullish');
    if (p && p.c > p.o && b.c < b.o && b.o >= p.c && b.c <= p.o && body > p.c - p.o) return add(i, 'Bearish engulfing', 'bearish');
    if (range < avg || range === 0) return;
    if (body <= 0.1 * range) return add(i, 'Doji', 'neutral');
    const before = bars[i - 4] && bars[i - 1].c - bars[i - 4].c; // move over the three bars before this one
    if (lower >= 2 * body && upper <= 0.5 * body && before < 0) return add(i, 'Hammer', 'bullish');
    if (upper >= 2 * body && lower <= 0.5 * body && before > 0) return add(i, 'Shooting star', 'bearish');
  });
  return out;
}

// Last three candles against the three before: 'up' = higher high and higher low,
// 'down' = lower high and lower low, otherwise 'sideways'. null until six candles exist.
export function structure(bars) {
  if (bars.length < 6) return null;
  const hi = (xs) => Math.max(...xs.map((b) => b.h)), lo = (xs) => Math.min(...xs.map((b) => b.l));
  const a = bars.slice(-6, -3), b = bars.slice(-3);
  return hi(b) > hi(a) && lo(b) > lo(a) ? 'up' : hi(b) < hi(a) && lo(b) < lo(a) ? 'down' : 'sideways';
}

export function read(bars) {
  const last = bars.at(-1);
  const dayHigh = Math.max(...bars.map((b) => b.h)), dayLow = Math.min(...bars.map((b) => b.l));
  return {
    patterns: patterns(bars), structure: structure(bars), dayHigh, dayLow,
    // where the last close sits in the day's range: 0 = at the low, 100 = at the high
    positionPct: last && dayHigh > dayLow ? ((last.c - dayLow) / (dayHigh - dayLow)) * 100 : null,
    green: bars.filter((b) => b.c > b.o).length, red: bars.filter((b) => b.c < b.o).length,
  };
}
