// Strategy review. Pure: one holding's numbers and your limits in, one check per
// strategy out. It reports which of your rules a holding meets; it does not say what to do.
const f = (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
const have = (...vs) => vs.every((v) => v != null && Number.isFinite(v));
const check = (lens, met, text) => ({ lens, status: met == null ? 'na' : met ? 'met' : 'broken', text });

export const LENSES = ['Trend', 'Momentum', 'Signal rating', 'Loss limit', 'Position size', 'Rules backtest'];

// h: { pnlPct, weightPct, rating, dev200, spread, setup, ret6m, backtest: { strategyPct, buyHoldPct } }
// limits: { stopLossPct, minWeightPct, maxStockPct }
export function review(h, limits) {
  const bt = h.backtest;
  const checks = [
    have(h.dev200, h.spread)
      ? check('Trend', h.dev200 > 0 && h.spread > 0, `Price ${f(h.dev200)} vs 200 DMA, 50 DMA ${h.spread > 0 ? 'above' : 'below'} 200 DMA`)
      : check('Trend', null, 'Not enough price history'),
    h.setup
      ? check('Momentum', h.setup !== 'No setup', `${h.setup}${have(h.ret6m) ? `, 6 months ${f(h.ret6m)}` : ''}`)
      : check('Momentum', null, 'Under a year of price history'),
    h.rating && h.rating !== 'No data'
      ? check('Signal rating', h.rating !== 'Watch' && h.rating !== 'Avoid', h.rating)
      : check('Signal rating', null, 'No data'),
    have(h.pnlPct)
      ? check('Loss limit', h.pnlPct > -limits.stopLossPct, `${f(h.pnlPct)} vs your limit -${limits.stopLossPct}%`)
      : check('Loss limit', null, 'No price'),
    have(h.weightPct)
      ? check('Position size', h.weightPct <= limits.maxStockPct && h.weightPct >= limits.minWeightPct,
          h.weightPct > limits.maxStockPct ? `${h.weightPct.toFixed(1)}% is above your ${limits.maxStockPct}% cap`
          : h.weightPct < limits.minWeightPct ? `${h.weightPct.toFixed(1)}% is below your ${limits.minWeightPct}% minimum` : `${h.weightPct.toFixed(1)}% of portfolio`)
      : check('Position size', null, 'No price'),
    bt && have(bt.strategyPct, bt.buyHoldPct)
      ? check('Rules backtest', bt.strategyPct > bt.buyHoldPct, `Your rules ${f(bt.strategyPct)} vs buy and hold ${f(bt.buyHoldPct)}`)
      : check('Rules backtest', null, 'Not enough price history'),
  ];
  const count = (s) => checks.filter((c) => c.status === s).length;
  return { checks, met: count('met'), broken: count('broken') };
}

// Most broken rules first.
export const rankReviews = (rows) => rows.toSorted((a, b) => b.broken - a.broken || a.met - b.met);
