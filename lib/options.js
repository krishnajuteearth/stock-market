// Options practice. Pure: pricing model, a chart rule for Nifty, and a virtual-money account.
// Nothing here places a real order. Premiums are MODEL prices (Black-Scholes from the Nifty
// level and India VIX), not quotes from the exchange, so real premiums will differ.

export const LOT = 65; // Nifty lot size; NSE revises it, check before relying on rupee amounts
export const STEP = 50; // gap between Nifty strikes
export const RATE = 0.065; // risk-free rate used by the model
const YEAR_MS = 365 * 864e5;
const TICK = 0.05;

// Standard normal CDF (Abramowitz-Stegun 26.2.17, error under 1e-7).
function cdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

// Model premium per unit. type: 'CE' (call) or 'PE' (put). vol as a fraction (0.13 = 13%).
// At or after expiry it is the intrinsic value.
export function premium(type, spot, strike, msToExpiry, vol, rate = RATE) {
  const call = type === 'CE';
  const t = msToExpiry / YEAR_MS;
  if (!(t > 0) || !(vol > 0)) return Math.max(0, call ? spot - strike : strike - spot);
  const sd = vol * Math.sqrt(t);
  const d1 = (Math.log(spot / strike) + (rate + (vol * vol) / 2) * t) / sd;
  const d2 = d1 - sd;
  const pv = strike * Math.exp(-rate * t);
  return call ? spot * cdf(d1) - pv * cdf(d2) : pv * cdf(-d2) - spot * cdf(-d1);
}

export const expiryMs = (date) => Date.parse(`${date}T10:00:00Z`); // 15:30 India time
export const atm = (spot) => Math.round(spot / STEP) * STEP;

export function ema(values, n) {
  const k = 2 / (n + 1);
  const out = [];
  values.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1] * (1 - k)));
  return out;
}

// Chart rule on one session's 5-minute closes, oldest first.
// CE side: price above the first 15 minutes' high AND 9 EMA above 21 EMA.
// PE side: price below the first 15 minutes' low AND 9 EMA below 21 EMA. Otherwise no signal.
// `marks` are the bars where the rule switched side: the chart's entry and exit points.
export function chartSignal(closes, { fast = 9, slow = 21, opening = 3 } = {}) {
  if (closes.length < slow + 1) return { side: null, reason: 'Too early in the session for this rule', marks: [], fast: [], slow: [] };
  const f = ema(closes, fast), s = ema(closes, slow);
  const high = Math.max(...closes.slice(0, opening)), low = Math.min(...closes.slice(0, opening));
  const sideAt = (i) => (closes[i] > high && f[i] > s[i] ? 'CE' : closes[i] < low && f[i] < s[i] ? 'PE' : null);
  const marks = [];
  let prev = null;
  for (let i = slow; i < closes.length; i++) {
    const side = sideAt(i);
    if (side !== prev) marks.push({ index: i, side, price: closes[i] });
    prev = side;
  }
  const reason = prev === 'CE' ? `Price is above the opening range high (${high.toFixed(2)}) and the ${fast} EMA is above the ${slow} EMA`
    : prev === 'PE' ? `Price is below the opening range low (${low.toFixed(2)}) and the ${fast} EMA is below the ${slow} EMA`
    : `Price is inside the opening range (${low.toFixed(2)} to ${high.toFixed(2)}) or the EMAs disagree with it`;
  // the rule's stop: the far side of the opening range, where the breakout it acted on has fully failed
  return { side: prev, reason, marks, fast: f, slow: s, openingHigh: high, openingLow: low, stop: prev === 'CE' ? low : prev === 'PE' ? high : null };
}

// ---- virtual-money account --------------------------------------------------
// shortcut: buy-to-open and sell-to-close only (no option writing, no margin), no brokerage
// or taxes; add those before treating results as realistic.
export const newAccount = (cash = 500000) => ({ start: cash, cash, nextId: 1, open: [], closed: [] });

export function buy(acct, { type, strike, expiry, lots, auto = false }, price, at) {
  if (type !== 'CE' && type !== 'PE') throw new Error('Type must be CE or PE');
  if (!Number.isInteger(lots) || lots < 1 || lots > 100) throw new Error('Lots must be a whole number from 1 to 100');
  if (!(price >= TICK)) throw new Error('This option is priced at almost zero by the model; pick a strike nearer the Nifty level');
  const cost = price * lots * LOT;
  if (cost > acct.cash) throw new Error(`Not enough virtual cash: this costs ₹${cost.toFixed(0)} and you have ₹${acct.cash.toFixed(0)}`);
  return { ...acct, cash: acct.cash - cost, nextId: acct.nextId + 1, open: [...acct.open, { id: acct.nextId, type, strike, expiry, lots, entry: price, at, auto }] };
}

export function sell(acct, id, price, at) {
  const p = acct.open.find((x) => x.id === id);
  if (!p) throw new Error('That position is no longer open');
  const pnl = (price - p.entry) * p.lots * LOT;
  return { ...acct, cash: acct.cash + price * p.lots * LOT, open: acct.open.filter((x) => x.id !== id), closed: [{ ...p, exit: price, exitAt: at, pnl }, ...acct.closed].slice(0, 200) };
}

// priceOf(position) -> current model premium.
export function mark(acct, priceOf) {
  const open = acct.open.map((p) => { const ltp = priceOf(p); return { ...p, ltp, value: ltp * p.lots * LOT, pnl: (ltp - p.entry) * p.lots * LOT }; });
  const equity = acct.cash + open.reduce((s, p) => s + p.value, 0);
  const wins = acct.closed.filter((t) => t.pnl > 0).length;
  return { start: acct.start, cash: acct.cash, equity, pnl: equity - acct.start, open, closed: acct.closed, trades: acct.closed.length, wins };
}

// ---- daily auto-trading of the chart rule (virtual money) ---------------------
// One step of the routine; the server calls it once a minute. It only ever touches positions
// it opened itself (auto: true). Rules, all fixed:
//   enter: rule is on a side, before 15:15 India time, no auto position open, under maxPerDay
//          entries today -> buy 1 lot of the at-the-money option of that side, nearest expiry
//   exit:  rule left that side, or it is 15:15, or the position is from an earlier day
// `live` = fresh market data; when false nothing happens (nights, weekends, holidays).
// shortcut: acts on the still-forming 5-minute bar, so a signal can flicker; maxPerDay caps the churn.
const IST = 5.5 * 36e5, CUTOFF_MIN = 15 * 60 + 15;
const istDay = (t) => Math.floor((t + IST) / 864e5);
export function autoStep(acct, { side, live, now, spot, vol, expiry, maxPerDay = 3 }) {
  if (!live) return acct;
  const late = ((now + IST) % 864e5) / 6e4 >= CUTOFF_MIN;
  const price = (p) => premium(p.type, spot, p.strike, expiryMs(p.expiry) - now, vol);
  let a = acct;
  const pos = a.open.find((p) => p.auto);
  if (pos && (late || side !== pos.type || istDay(pos.at) !== istDay(now))) a = sell(a, pos.id, price(pos), now);
  const today = [...a.open, ...a.closed].filter((p) => p.auto && istDay(p.at) === istDay(now)).length;
  if (side && !late && !a.open.some((p) => p.auto) && today < maxPerDay) {
    const order = { type: side, strike: atm(spot), expiry, lots: 1, auto: true };
    try { a = buy(a, order, price(order), now); } catch { /* no cash or no price: skip this entry */ }
  }
  return a;
}

// The next `count` Tuesdays (Nifty's weekly expiry day) that have not expired at `now`, as YYYY-MM-DD in India time.
export function expiries(now, count = 4) {
  const out = [];
  for (let d = 0; out.length < count; d++) {
    const day = new Date(now + IST + d * 864e5); // shifted so UTC fields read as India time
    const date = day.toISOString().slice(0, 10);
    if (day.getUTCDay() === 2 && expiryMs(date) > now) out.push(date);
  }
  return out;
}

// One finished session of 5-minute candles run through autoStep at each candle's close.
// volAt(t) gives the volatility to price with at that time.
export function replaySession(acct, bars, { volAt, expiry }) {
  return bars.reduce((a, b, i) => autoStep(a, { side: chartSignal(bars.slice(0, i + 1).map((x) => x.c)).side, live: true, now: b.t + 5 * 6e4, spot: b.c, vol: volAt(b.t), expiry }), acct);
}

// The alert text when the rule's side changes from `was`; null when it has not changed.
export function signalAlert(was, sig, price, name = 'Nifty') {
  if ((was ?? null) === sig.side) return null;
  if (!sig.side) return `Chart rule switched off at ${name} ${price.toFixed(0)} (was ${was} side)`;
  const call = sig.side === 'CE';
  return `Chart rule switched to the ${call ? 'call' : 'put'} side at ${name} ${price.toFixed(0)}. Rule's stop level: ${name} ${call ? 'below' : 'above'} ${sig.stop.toFixed(0)} (the other side of the opening range, ${Math.abs(price - sig.stop).toFixed(0)} points away). A fixed rule, not advice.`;
}
