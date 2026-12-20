// Market trend ranking and its track record. Pure.
// The rule: rank stocks by their return over the past `lookback` trading days and take the
// top few. It describes what has been rising; it cannot know what will rise next, so the
// backtest below shows how the same rule did in the past.

// A starting list to rank alongside your own stocks. Index members change; edit freely.
export const NIFTY50 = ['ADANIENT', 'ADANIPORTS', 'APOLLOHOSP', 'ASIANPAINT', 'AXISBANK', 'BAJAJ-AUTO', 'BAJFINANCE', 'BAJAJFINSV', 'BEL', 'BHARTIARTL', 'CIPLA', 'COALINDIA', 'DRREDDY', 'EICHERMOT', 'ETERNAL', 'GRASIM', 'HCLTECH', 'HDFCBANK', 'HDFCLIFE', 'HEROMOTOCO', 'HINDALCO', 'HINDUNILVR', 'ICICIBANK', 'ITC', 'INDUSINDBK', 'INFY', 'JSWSTEEL', 'JIOFIN', 'KOTAKBANK', 'LT', 'M&M', 'MARUTI', 'NTPC', 'NESTLEIND', 'ONGC', 'POWERGRID', 'RELIANCE', 'SBILIFE', 'SHRIRAMFIN', 'SBIN', 'SUNPHARMA', 'TCS', 'TATACONSUM', 'TATASTEEL', 'TECHM', 'TITAN', 'TRENT', 'ULTRACEMCO', 'WIPRO'].map((s) => `${s}.NS`);

const avg = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

// Return over the last n bars, in %, or null when there is not enough history.
export const trailingReturn = (closes, n) => (closes.length > n ? (closes.at(-1) / closes.at(-1 - n) - 1) * 100 : null);

// Replays the rule on back-to-back periods, newest first: at each past date, pick the `top`
// stocks by `lookback` return, hold them for `hold` days, and compare with holding every stock.
// shortcut: bars are lined up by counting back from each stock's latest bar, not by date;
// fine for one exchange's daily bars, switch to date alignment if markets are mixed.
export function momentumBacktest(histories, { lookback, hold, top }) {
  const series = Object.values(histories).map((bars) => bars.map((b) => b.c));
  const dates = Object.values(histories).reduce((a, b) => (b.length > a.length ? b : a), []);
  const periods = [];
  for (let back = hold; ; back += hold) {
    const eligible = series.filter((c) => c.length > back + lookback);
    if (eligible.length < top * 2) break; // too few stocks for "top" to mean anything
    const rows = eligible.map((c) => {
      const at = c.length - 1 - back;
      return { past: c[at] / c[at - lookback] - 1, next: (c[at + hold] / c[at] - 1) * 100 };
    });
    const picked = rows.toSorted((a, b) => b.past - a.past).slice(0, top);
    periods.push({ at: dates.at(-1 - back)?.t ?? null, stocks: eligible.length, topPct: avg(picked.map((r) => r.next)), allPct: avg(rows.map((r) => r.next)) });
  }
  if (!periods.length) return { periods, summary: null };
  return {
    periods,
    summary: {
      count: periods.length,
      avgTopPct: avg(periods.map((p) => p.topPct)),
      avgAllPct: avg(periods.map((p) => p.allPct)),
      beat: periods.filter((p) => p.topPct > p.allPct).length,
      lost: periods.filter((p) => p.topPct < 0).length,
      worstTopPct: Math.min(...periods.map((p) => p.topPct)),
    },
  };
}
