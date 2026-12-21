// Alerts fire when a stock's state changes between two checks. Pure.
import { INDICATORS } from './signals.js';

const side = (v) => (v == null ? null : v > 0);
const BIG_MOVE = 3; // % change in one day that counts as a big move
const n = (v) => v.toLocaleString('en-IN', { maximumFractionDigits: 2 });

export function alertState(stock) {
  const t = stock.technical || {};
  const { price, changePct } = stock.quote || {};
  const has = (v) => v != null && price != null;
  return {
    move: changePct == null ? null : changePct >= BIG_MOVE ? 'up' : changePct <= -BIG_MOVE ? 'down' : 'none',
    range: !has(t.high52) ? null : price > t.high52 ? 'high' : price < t.low52 ? 'low' : 'none',
    below20: has(t.low20) ? price < t.low20 : null,
    price, changePct, high52: t.high52, low52: t.low52, low20: t.low20,
    above50: side(t.dev50),
    above200: side(t.dev200),
    golden: side(t.spread),
    rating: stock.rating,
    signals: Object.fromEntries((stock.signals || []).map((s) => [s.key, s.signal])),
  };
}

export function diffAlerts(prev, next) {
  const out = [];
  const flip = (key, type, up, down) => {
    if (prev[key] != null && next[key] != null && prev[key] !== next[key]) out.push({ type, message: next[key] ? up : down });
  };
  flip('above50', 'dma50', 'Price crossed above the 50 DMA', 'Price fell below the 50 DMA');
  flip('above200', 'dma200', 'Price crossed above the 200 DMA', 'Price fell below the 200 DMA');
  flip('golden', 'cross', 'Golden Cross: 50 DMA moved above 200 DMA', 'Death Cross: 50 DMA moved below 200 DMA');
  flip('below20', 'low20', `Price fell below its 20-day low of ${next.low20 == null ? '' : n(next.low20)}, now ${next.price == null ? '' : n(next.price)}`, 'Price is back above its 20-day low');
  // A new state that is not "none"; a state missing before (first check) stays silent.
  const entered = (key) => prev[key] != null && next[key] && next[key] !== 'none' && next[key] !== prev[key];
  if (entered('move')) out.push({ type: 'move', message: `${next.move === 'up' ? 'Up' : 'Down'} ${Math.abs(next.changePct).toFixed(1)}% today, now ${n(next.price)}` });
  if (entered('range')) out.push({ type: 'range', message: next.range === 'high'
    ? `New 52-week high: ${n(next.price)}, above the earlier high of ${n(next.high52)}`
    : `New 52-week low: ${n(next.price)}, below the earlier low of ${n(next.low52)}` });
  for (const [key, meta] of Object.entries(INDICATORS)) {
    if (meta.group !== 'fundamental') continue;
    const was = prev.signals?.[key];
    if (next.signals?.[key] === 'bullish' && (was === 'neutral' || was === 'bearish'))
      out.push({ type: 'valuation', message: `Valuation turned attractive: ${meta.label} now meets your bullish condition` });
  }
  const real = (r) => r && r !== 'No data';
  if (real(prev.rating) && real(next.rating) && prev.rating !== next.rating)
    out.push({ type: 'rating', message: `Rating changed from ${prev.rating} to ${next.rating}` });
  return out;
}
