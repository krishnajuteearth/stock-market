import test from 'node:test';
import assert from 'node:assert/strict';
import { sma, lastCross, pctDiff } from '../lib/indicators.js';
import { DEFAULT_CONFIG, normalizeConfig, evaluate, metricsFrom } from '../lib/signals.js';
import { snapshot } from '../lib/fundamentals.js';
import { backtest } from '../lib/backtest.js';
import { summarize } from '../lib/portfolio.js';
import { risk } from '../lib/risk.js';
import { alertState, diffAlerts } from '../lib/alerts.js';
import { parse, stringify } from '../lib/csv.js';
import { scan, rank } from '../lib/scanner.js';
import { review, rankReviews, exitLevels } from '../lib/strategy.js';
import { scenarioTable } from '../lib/research.js';
import { trailingReturn, momentumBacktest } from '../lib/trends.js';
import { attention } from '../lib/attention.js';
import * as plan from '../lib/plan.js';
import * as opt from '../lib/options.js';
import * as candles from '../lib/candles.js';
import { replayDay, replay } from '../lib/intraday.js';

const DAY = 864e5;
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('sma and crossovers', () => {
  assert.deepEqual(sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  close(pctDiff(110, 100), 10);
  assert.equal(pctDiff(1, 0), null);
  assert.deepEqual(lastCross([1, 1, 3], [2, 2, 2], 5), { type: 'golden', index: 2 });
  assert.deepEqual(lastCross([3, 3, 1], [2, 2, 2], 5), { type: 'death', index: 2 });
  assert.equal(lastCross([3, 3, 3], [2, 2, 2], 5), null);
});

test('rating is the weighted average of indicator signals', () => {
  const cfg = normalizeConfig();
  const all = evaluate(metricsFrom({ price: 110, dma50: 100, dma200: 90, pe: 15, peg: 0.8, evEbitda: 8 }), cfg);
  assert.equal(all.score, 1);
  assert.equal(all.rating, 'Strong Buy');

  // technicals bullish (weights 1+1.5+1.5), P/E neutral (1), PEG bearish (1), EV/EBITDA missing
  const mixed = evaluate(metricsFrom({ price: 110, dma50: 100, dma200: 90, pe: 30, peg: 3, evEbitda: null }), cfg);
  close(mixed.score, (4 - 1) / 6);
  assert.equal(mixed.rating, 'Buy');
  assert.equal(mixed.signals.find((s) => s.key === 'ev_ebitda').signal, 'no data');

  // loss-making company: negative P/E is bearish even though -5 < 20
  const loss = evaluate(metricsFrom({ pe: -5 }), cfg);
  assert.equal(loss.signals.find((s) => s.key === 'pe').signal, 'bearish');
  assert.equal(evaluate(metricsFrom({}), cfg).rating, 'No data');
});

test('config: user thresholds, weights and switches change the result; bad input is rejected', () => {
  const cfg = normalizeConfig({ indicators: { pe: { bullish: { op: '<', value: 35 } }, peg: { enabled: false }, price_vs_dma50: { weight: 0 } } });
  const r = evaluate(metricsFrom({ price: 90, dma50: 100, pe: 30, peg: 9 }), cfg);
  assert.equal(r.signals.find((s) => s.key === 'pe').signal, 'bullish');
  assert.equal(r.signals.some((s) => s.key === 'peg'), false);
  assert.equal(r.score, 1); // bearish DMA signal has weight 0
  assert.deepEqual(normalizeConfig(DEFAULT_CONFIG), normalizeConfig());
  assert.throws(() => normalizeConfig({ indicators: { pe: { weight: 'abc' } } }));
  assert.throws(() => normalizeConfig({ indicators: { pe: { bullish: { op: 'drop', value: 1 } } } }));
  assert.throws(() => normalizeConfig({ ratings: { buy: 0.9 } }));
});

test('fundamentals snapshot: P/E, PEG and reporting lag', () => {
  const t0 = Date.UTC(2024, 2, 31), t1 = Date.UTC(2025, 2, 31);
  const f = { eps: [{ t: t0, v: 40 }, { t: t1, v: 50 }], annualEps: [{ t: t0, v: 40 }, { t: t1, v: 50 }], revenue: [{ t: t0, v: 100 }, { t: t1, v: 110 }] };
  const now = snapshot(f, 1000, t1 + DAY);
  close(now.pe, 20);
  close(now.epsGrowth, 25);
  close(now.peg, 0.8);
  close(now.revenueGrowth, 10);
  // 10 days after year end the new results are not public yet under a 45-day lag
  close(snapshot(f, 1000, t1 + 10 * DAY, { lagDays: 45 }).pe, 25);
  // provider P/E wins over price / EPS (EPS may be in USD or pre-bonus) and moves with price
  const withPe = { ...f, currency: 'USD', pe: [{ t: t1, v: 15 }] };
  const live = snapshot(withPe, 1000, t1 + 5 * DAY, { currency: 'INR', bars: [{ t: t1, c: 900 }, { t: t1 + 4 * DAY, c: 990 }] });
  close(live.pe, (15 * 1000) / 900);
  close(live.peg, live.pe / 25);
  assert.equal(snapshot(withPe, 1000, t1 + DAY).peAsOf, t1); // no price history: provider value as-is, dated
  assert.equal(snapshot(withPe, 1000, t1 - DAY).pe, null); // before the first provider P/E: no data
});

test('backtest: follows an uptrend, stays out of a downtrend, no lookahead', () => {
  const cfg = normalizeConfig();
  const bars = (fn) => Array.from({ length: 400 }, (_, i) => ({ t: Date.UTC(2023, 0, 1) + i * DAY, c: fn(i) }));
  const opts = { entryScore: 0.2, exitScore: -0.2 };

  const up = backtest(bars((i) => 100 + i), {}, cfg, opts);
  assert.equal(up.trades.length, 1);
  assert.equal(up.trades[0].open, true);
  // entered at the first signal bar (index 199), earns from the next bar on: same as buy and hold
  close(up.strategy.returnPct, up.buyHold.returnPct);
  close(up.strategy.returnPct, (499 / 299 - 1) * 100);

  const down = backtest(bars((i) => 1000 - i), {}, cfg, opts);
  assert.equal(down.trades.length, 0);
  assert.equal(down.strategy.returnPct, 0);
  assert.ok(down.buyHold.returnPct < 0 && down.buyHold.maxDrawdownPct > 0);

  assert.throws(() => backtest(bars((i) => i + 1).slice(0, 100), {}, cfg, opts));
});

test('portfolio maths', () => {
  const { rows, totals } = summarize([
    { symbol: 'A', qty: 10, avgPrice: 100, price: 120, prevClose: 118 },
    { symbol: 'B', qty: 5, avgPrice: 200, price: 160, prevClose: 170 },
    { symbol: 'W', qty: 0, avgPrice: 0, price: 50, prevClose: 49 },
    { symbol: 'X', qty: 1, avgPrice: 10, price: null },
  ]);
  assert.equal(totals.invested, 2000);
  assert.equal(totals.value, 2000);
  assert.equal(totals.pnl, 0);
  assert.equal(totals.dayPnl, 20 - 50);
  assert.equal(rows[0].pnlPct, 20);
  assert.equal(rows[0].allocationPct, 60);
  assert.equal(totals.best.symbol, 'A');
  assert.equal(totals.worst.symbol, 'B');
  assert.deepEqual(totals.unpriced, ['X']);

  const merged = summarize([{ symbol: 'A', qty: 10, avgPrice: 100, price: 120 }, { symbol: 'A', qty: 30, avgPrice: 140, price: 120 }], { merge: true });
  assert.equal(merged.rows.length, 1);
  assert.equal(merged.rows[0].avgPrice, 130);
  assert.equal(merged.totals.invested, 5200);
});

test('risk: weights, concentration flags, volatility', () => {
  const hist = (fn) => Array.from({ length: 60 }, (_, i) => ({ t: Date.UTC(2025, 0, 1) + i * DAY, c: fn(i) }));
  const r = risk(
    [{ symbol: 'A', sector: 'IT', value: 600 }, { symbol: 'B', sector: 'IT', value: 300 }, { symbol: 'C', sector: 'Banks', value: 100 }],
    { A: hist(() => 100), B: hist((i) => (i % 2 ? 110 : 100)), C: hist(() => 50) },
    { maxStockPct: 50, maxSectorPct: 80 },
  );
  assert.equal(r.stocks[0].weightPct, 60);
  assert.equal(r.sectors[0].weightPct, 90);
  assert.equal(r.flags.length, 2);
  close(r.effectiveHoldings, 1 / (0.36 + 0.09 + 0.01));
  assert.equal(r.stocks[0].volatilityPct, 0);
  assert.ok(r.volatilityPct > 0 && r.maxDrawdownPct > 0);
  assert.equal(risk([], {}, {}).empty, true);
});

test('alerts fire only on a change', () => {
  const stock = (dev50, rating, pe) => ({ technical: { dev50, dev200: 5, spread: 2 }, rating, signals: [{ key: 'pe', signal: pe }] });
  const a = alertState(stock(-1, 'Hold', 'neutral'));
  assert.deepEqual(diffAlerts(a, a), []);
  const types = diffAlerts(a, alertState(stock(2, 'Buy', 'bullish'))).map((x) => x.type);
  assert.deepEqual(types, ['dma50', 'valuation', 'rating']);
  // no alert when data was simply missing before
  assert.deepEqual(diffAlerts(alertState(stock(null, 'No data', 'no data')), alertState(stock(2, 'Buy', 'bullish'))), []);
});

test('price alerts carry the numbers and stay silent on the first check', () => {
  const stock = (price, changePct) => ({ quote: { price, changePct }, technical: { high52: 120, low52: 80, low20: 95 } });
  const calm = alertState(stock(100, 0.5));
  assert.deepEqual(diffAlerts(alertState({}), alertState(stock(130, 5))), []);
  assert.deepEqual(diffAlerts(calm, alertState(stock(125, 4.2))).map((x) => x.message), ['Up 4.2% today, now 125', 'New 52-week high: 125, above the earlier high of 120']);
  assert.deepEqual(diffAlerts(calm, alertState(stock(94, -3))).map((x) => x.type), ['low20', 'move']);
  assert.deepEqual(diffAlerts(alertState(stock(125, 4.2)), alertState(stock(126, 5))), []);
});

test('csv round trip', () => {
  const rows = [['list', 'name'], ['My, Portfolio', 'He said "hi"\nbye']];
  assert.deepEqual(parse(stringify(rows)), rows);
  assert.equal(stringify([['=SUM(A1)', -5]]), "'=SUM(A1),-5\r\n");
  assert.deepEqual(parse('﻿a,b\r\n1,2\r\n\r\n'), [['a', 'b'], ['1', '2']]);
});

test('scanner finds breakouts and sets entry and stop', () => {
  const bars = (n, f) => Array.from({ length: n }, (_, i) => ({ t: i * DAY, c: f(i), v: 1000 }));
  assert.equal(scan(bars(100, () => 10)), null);

  // steady climb, then a jump on triple volume: clears the past year's high
  const up = bars(300, (i) => 100 + i);
  up.push({ t: 300 * DAY, c: 450, v: 3000 });
  const b = scan(up);
  assert.equal(b.setup, '52-week breakout');
  assert.equal(b.entry, 399);
  assert.equal(b.stop, 381); // lowest close of the past 20 days
  close(b.volRatio, 3);
  assert.equal(b.volumeConfirmed, true);
  assert.ok(b.ret3m > 0 && b.ret6m > b.ret3m);

  const down = scan(bars(300, (i) => 500 - i));
  assert.equal(down.setup, 'No setup');
  assert.equal(down.entry, null);

  assert.deepEqual(rank([{ symbol: 'D', ...down }, { symbol: 'E', error: 'x' }, { symbol: 'U', ...b }]).map((r) => r.symbol), ['U', 'D', 'E']);
});

test('strategy review checks a holding against each rule', () => {
  const limits = { stopLossPct: 25, minWeightPct: 2, maxStockPct: 25 };
  const status = (r) => Object.fromEntries(r.checks.map((c) => [c.lens, c.status]));
  const good = review({ pnlPct: 30, weightPct: 10, rating: 'Buy', dev200: 12, spread: 4, setup: 'Uptrend', ret6m: 20, backtest: { strategyPct: 50, buyHoldPct: 40 } }, limits);
  assert.equal(good.met, 6);
  assert.equal(good.broken, 0);

  const weak = { pnlPct: -60, weightPct: 0.7, rating: 'Watch', dev200: -27, spread: -14, setup: 'No setup', ret6m: -45, backtest: { strategyPct: -10, buyHoldPct: 5 } };
  const bad = review(weak, limits);
  assert.equal(bad.broken, 6);
  assert.equal(review({ ...weak, pnlPct: -25, weightPct: 30 }, limits).broken, 6); // exactly at the loss limit, and over the cap

  // missing data is "not available", never a broken rule
  const blank = review({ pnlPct: -97, weightPct: 0.1, rating: 'No data' }, limits);
  assert.deepEqual(status(blank), { Trend: 'na', Momentum: 'na', 'Signal rating': 'na', 'Loss limit': 'broken', 'Position size': 'broken', 'Rules backtest': 'na' });
  assert.equal(normalizeConfig({}).strategy.stopLossPct, 25);
  assert.throws(() => normalizeConfig({ strategy: { stopLossPct: 0 } }));

  assert.deepEqual(rankReviews([{ id: 'g', ...good }, { id: 'b', ...bad }]).map((r) => r.id), ['b', 'g']);
});

test('exit levels come from past closes and your cost', () => {
  const bars = Array.from({ length: 250 }, (_, i) => ({ c: 100 + i })); // 100 .. 349
  const e = Object.fromEntries(exitLevels(bars, { price: 349, avgPrice: 200 }, { stopLossPct: 25 }).map((x) => [x.rule, x]));
  assert.equal(e['20-day low'].level, 330);
  close(e['50 DMA'].level, 324.5);
  close(e['200 DMA'].level, 249.5);
  assert.equal(e['Loss limit (-25% on cost)'].level, 150);
  close(e['20-day low'].pnlPct, 65);
  assert.ok(e['20-day low'].awayPct < 0 && !e['20-day low'].hit);
  // price already under a level is flagged; too little history just drops that level
  const short = exitLevels(bars.slice(0, 30), { price: 100, avgPrice: 200 }, { stopLossPct: 25 });
  assert.deepEqual(short.map((x) => x.rule), ['20-day low', 'Loss limit (-25% on cost)']);
  assert.equal(short[1].hit, true);
});

test('scenario table: implied price is profit x P/E / shares', () => {
  const t = scenarioTable({ sharesCr: 20, profitsCr: [100, 200], pes: [30, 60] }, 400, 250);
  assert.deepEqual(t.map((r) => r.cells.map((c) => c.price)), [[150, 300], [300, 600]]);
  close(t[0].cells[0].changePct, -62.5);
  assert.equal(t[0].cells[0].belowCost, true);
  assert.equal(t[1].cells[1].belowCost, false);
  // no table for a missing note, loss-making inputs or unknown share count
  assert.equal(scenarioTable(null, 400, 250), null);
  assert.equal(scenarioTable({ sharesCr: 20, profitsCr: [-5], pes: [30] }, 400, 250), null);
  assert.equal(scenarioTable({ sharesCr: 0, profitsCr: [5], pes: [30] }, 400, 250), null);
});

test('trend rule: ranks by past return and replays the pick on past periods', () => {
  close(trailingReturn([100, 110, 121], 2), 21);
  assert.equal(trailingReturn([100, 110], 2), null);

  // 30 bars: W keeps rising 1% a day, L keeps falling, two flat stocks; R rises then reverses.
  const bars = (f) => Array.from({ length: 31 }, (_, i) => ({ t: i * DAY, c: f(i) }));
  const h = { W: bars((i) => 100 * 1.01 ** i), L: bars((i) => 100 * 0.99 ** i), F1: bars(() => 50), F2: bars(() => 70) };
  const r = momentumBacktest(h, { lookback: 10, hold: 10, top: 1 });
  assert.equal(r.periods.length, 2); // picks made 10 and 20 bars ago
  assert.equal(r.periods[0].at, 20 * DAY);
  close(r.periods[0].topPct, (1.01 ** 10 - 1) * 100, 1e-6); // W was picked and kept rising
  assert.deepEqual([r.summary.count, r.summary.beat, r.summary.lost], [2, 2, 0]);

  // a past winner that then falls shows up as a losing period: the rule is not a forecast
  const rev = momentumBacktest({ ...h, W: bars((i) => (i <= 20 ? 100 + 10 * i : 300 - 20 * (i - 20))) }, { lookback: 10, hold: 10, top: 1 });
  assert.ok(rev.periods[0].topPct < 0 && rev.summary.lost === 1);

  // too few stocks, or too little history: no result rather than a misleading one
  assert.equal(momentumBacktest({ W: h.W }, { lookback: 10, hold: 10, top: 1 }).summary, null);
});

test('options: model premium, chart rule and virtual account', () => {
  // pricing: a textbook value, put-call parity, and intrinsic value at expiry
  const T = 365 * DAY;
  close(opt.premium('CE', 100, 100, T, 0.2, 0.05), 10.4506, 1e-3);
  close(opt.premium('CE', 100, 100, T, 0.2, 0.05) - opt.premium('PE', 100, 100, T, 0.2, 0.05), 100 - 100 * Math.exp(-0.05), 1e-6);
  assert.equal(opt.premium('CE', 25700, 25500, 0, 0.13), 200);
  assert.equal(opt.premium('PE', 25700, 25500, -5, 0.13), 0);
  assert.equal(opt.atm(25728.55), 25750);

  // chart rule: a steady rise turns the call side on, a steady fall the put side, flat gives nothing
  const up = opt.chartSignal(Array.from({ length: 40 }, (_, i) => 100 + i));
  assert.equal(up.side, 'CE');
  assert.deepEqual(up.marks.map((m) => [m.index, m.side]), [[21, 'CE']]);
  assert.equal(opt.chartSignal(Array.from({ length: 40 }, (_, i) => 100 - i)).side, 'PE');
  assert.equal(opt.chartSignal(Array.from({ length: 40 }, () => 100)).side, null);
  assert.equal(opt.chartSignal([1, 2, 3]).side, null);
  // rise then fall: the call side switches off again, and the switch is marked
  const turn = opt.chartSignal([...Array.from({ length: 30 }, (_, i) => 100 + i), ...Array.from({ length: 30 }, (_, i) => 129 - 3 * i)]);
  assert.ok(turn.marks.length >= 2 && turn.marks[0].side === 'CE' && turn.side === 'PE');

  // virtual account: buy, mark to model price, sell, and refuse what it cannot afford
  let a = opt.newAccount(100000);
  a = opt.buy(a, { type: 'CE', strike: 25750, expiry: '2026-12-22', lots: 2 }, 100, 1);
  assert.equal(a.cash, 100000 - 100 * 2 * opt.LOT);
  const m = opt.mark(a, () => 120);
  assert.equal(m.open[0].pnl, 20 * 2 * opt.LOT);
  assert.equal(m.equity, 100000 + 20 * 2 * opt.LOT);
  a = opt.sell(a, 1, 80, 2);
  assert.deepEqual([a.open.length, a.closed[0].pnl, a.cash], [0, -20 * 2 * opt.LOT, 100000 - 20 * 2 * opt.LOT]);
  assert.throws(() => opt.buy(a, { type: 'CE', strike: 25750, expiry: 'x', lots: 100 }, 500, 3), /Not enough virtual cash/);
  assert.throws(() => opt.buy(a, { type: 'CE', strike: 25750, expiry: 'x', lots: 1.5 }, 100, 3), /whole number/);
  assert.throws(() => opt.buy(a, { type: 'XX', strike: 25750, expiry: 'x', lots: 1 }, 100, 3));
  assert.throws(() => opt.buy(a, { type: 'CE', strike: 30000, expiry: 'x', lots: 1 }, 0.01, 3), /almost zero/);
  assert.throws(() => opt.sell(a, 99, 100, 3), /no longer open/);
});

test('options auto-trading: enters on the rule, exits when it flips, at 15:15 and next day', () => {
  const at = (hhmm) => Date.parse(`2026-12-21T${hhmm}:00+05:30`); // a Monday
  const ctx = { live: true, spot: 25730, vol: 0.13, expiry: '2026-12-22' };
  let a = opt.newAccount();
  assert.equal(opt.autoStep(a, { ...ctx, side: 'CE', live: false, now: at('10:00') }), a); // market shut: nothing
  assert.equal(opt.autoStep(a, { ...ctx, side: null, now: at('10:00') }), a); // no signal: nothing
  a = opt.autoStep(a, { ...ctx, side: 'CE', now: at('10:00') });
  assert.deepEqual([a.open.length, a.open[0].type, a.open[0].strike, a.open[0].lots, a.open[0].auto], [1, 'CE', 25750, 1, true]);
  assert.equal(opt.autoStep(a, { ...ctx, side: 'CE', now: at('10:01') }), a); // already in: nothing
  a = opt.autoStep(a, { ...ctx, side: 'PE', now: at('11:00') }); // rule flips: sell the call, buy the put
  assert.deepEqual([a.closed.length, a.open[0].type], [1, 'PE']);
  a = opt.autoStep(a, { ...ctx, side: null, now: at('12:00') }); // rule off: flat
  assert.deepEqual([a.closed.length, a.open.length], [2, 0]);
  a = opt.autoStep(a, { ...ctx, side: 'CE', now: at('13:00') }); // third and last entry of the day
  a = opt.autoStep(a, { ...ctx, side: null, now: at('13:30') });
  assert.equal(opt.autoStep(a, { ...ctx, side: 'CE', now: at('14:00') }), a); // daily cap reached
  // 15:15 closes an open auto position and blocks new ones; manual positions are left alone
  let b = opt.autoStep(opt.buy(opt.newAccount(), { type: 'PE', strike: 25700, expiry: '2026-12-22', lots: 1 }, 80, at('09:30')), { ...ctx, side: 'CE', now: at('15:00') });
  assert.equal(b.open.length, 2);
  b = opt.autoStep(b, { ...ctx, side: 'CE', now: at('15:15') });
  assert.deepEqual([b.open.length, b.open[0].auto, b.closed[0].auto], [1, false, true]);
  // a position left over from an earlier day is sold at the first live tick
  const old = opt.autoStep(opt.newAccount(), { ...ctx, side: 'CE', now: at('10:00') });
  const next = opt.autoStep(old, { ...ctx, side: 'CE', now: at('10:00') + 864e5 });
  assert.deepEqual([next.closed.length, next.open.length, next.open[0].at], [1, 1, at('10:00') + 864e5]);
});

test('options: a finished session replays to closed trades, and expiries are the coming Tuesdays', () => {
  const t0 = Date.parse('2026-12-21T03:45:00Z'); // 09:15 India time, a Monday
  // flat for 15 minutes, then a steady climb to the close: one call trade, sold at the 15:15 cutoff
  const bars = Array.from({ length: 75 }, (_, i) => ({ t: t0 + i * 3e5, c: i < 3 ? 25700 : 25700 + i * 4 }));
  const a = opt.replaySession(opt.newAccount(), bars, { volAt: () => 0.13, expiry: opt.expiries(t0, 1)[0] });
  assert.deepEqual([a.open.length, a.closed.length, a.closed[0].type, new Date(a.closed[0].exitAt).toISOString().slice(11, 16)], [0, 1, 'CE', '09:45']);
  assert.ok(Math.abs(a.cash - 500000 - a.closed[0].pnl) < 1e-6);
  assert.deepEqual(opt.expiries(t0, 2), ['2026-12-22', '2026-12-29']);
  assert.deepEqual(opt.expiries(Date.parse('2026-12-22T10:30:00Z'), 1), ['2026-12-29']); // after 15:30 on expiry day
});

test('options: the rule gives a stop level and an alert only when its side changes', () => {
  const up = opt.chartSignal([100, 101, 102, ...Array.from({ length: 30 }, (_, i) => 103 + i)]);
  assert.deepEqual([up.side, up.stop], ['CE', 100]); // stop is the opening range low
  assert.equal(opt.signalAlert('CE', up, 132), null);
  assert.match(opt.signalAlert(null, up, 132), /call side at Nifty 132.*below 100.*32 points/);
  assert.match(opt.signalAlert('CE', { side: null, stop: null }, 101), /switched off/);
  assert.match(opt.signalAlert(null, up, 132, 'Bank Nifty'), /call side at Bank Nifty 132.*Bank Nifty below 100/);
  assert.equal(opt.signalAlert(undefined, { side: null, stop: null }, 101), null);
});

test('candles: patterns, structure and where price sits in the day', () => {
  const bar = (o, h, l, c) => ({ o, h, l, c });
  const names = (bars) => candles.patterns(bars).map((p) => `${p.index}:${p.name}`);
  // falling candle then a bigger rising one that covers it, and the mirror
  assert.deepEqual(names([bar(105, 106, 99, 100), bar(99, 108, 98, 107)]), ['1:Bullish engulfing']);
  assert.deepEqual(names([bar(100, 106, 99, 105), bar(106, 107, 97, 98)]), ['1:Bearish engulfing']);
  const fall = [bar(110, 111, 107, 108), bar(108, 109, 105, 106), bar(106, 107, 103, 104), bar(104, 105, 101, 102)];
  const rise = [bar(100, 103, 99, 102), bar(102, 105, 101, 104), bar(104, 107, 103, 106), bar(106, 109, 105, 108)];
  assert.deepEqual(names([...fall, bar(101, 101.4, 96, 102)]), ['4:Hammer']); // long lower wick after a fall
  assert.deepEqual(names([...rise, bar(109, 114, 108.6, 108)]), ['4:Shooting star']); // long upper wick after a rise
  assert.deepEqual(names([...rise, bar(101, 101.4, 96, 102)]), []); // same shape after a rise is not a hammer
  assert.deepEqual(names([...rise, bar(108, 112, 104, 108.2)]), ['4:Doji']);
  assert.deepEqual(names([...rise, bar(108, 108.3, 107.9, 108.01)]), []); // tiny candle: ignored
  assert.ok(candles.patterns([...fall, bar(101, 101.4, 96, 102)])[0].meaning.length > 20);

  assert.equal(candles.structure(rise), null);
  assert.equal(candles.structure([...rise, ...rise.map((b) => bar(b.o + 8, b.h + 8, b.l + 8, b.c + 8))]), 'up');
  assert.equal(candles.structure([...fall, ...fall.map((b) => bar(b.o - 8, b.h - 8, b.l - 8, b.c - 8))]), 'down');
  assert.equal(candles.structure([...rise, ...rise]), 'sideways'); // same high, higher low: no clear step

  const r = candles.read(rise);
  assert.deepEqual([r.dayHigh, r.dayLow, r.green, r.red], [109, 99, 4, 0]);
  close(r.positionPct, 90, 1e-9);
});

test('intraday replay: acts at the close, flat by 15:15, capped entries, no peeking ahead', () => {
  const t0 = Date.parse('2026-12-18T09:15:00+05:30');
  const day = (closes) => closes.map((c, i) => ({ t: t0 + i * 5 * 6e4, o: c, h: c, l: c, c }));
  const bars = day([100, 101, 105, 103, 110, 108]);
  const seen = [];
  const rule = (b) => { seen.push(b.length); return b.length === 2 ? 'CE' : b.length === 3 ? 'CE' : b.length === 4 ? 'PE' : null; };
  // long at 101, flipped short at 103 (+2), short covered at 110 (-7)
  assert.deepEqual(replayDay(bars, rule).map((t) => [t.side, t.entry, t.exit, t.points]), [['CE', 101, 103, 2], ['PE', 103, 110, -7]]);
  assert.deepEqual(seen, [1, 2, 3, 4, 5]); // never shown a later candle, and not asked on the last one
  assert.equal(replayDay(bars, () => 'CE', { maxPerDay: 1 }).length, 1);
  assert.deepEqual(replayDay(bars, () => 'CE').map((t) => t.points), [8]); // held to the last candle
  // 15:15 cut-off: 72 candles in, the position is closed and nothing new opens
  const full = day(Array.from({ length: 75 }, (_, i) => 100 + i));
  assert.deepEqual(replayDay(full, () => 'CE').map((t) => [t.entry, t.exit]), [[100, 171]]);
  const r = replay([bars, bars], rule, { costPoints: 1 });
  assert.deepEqual([r.days, r.trades, r.wins, r.points, r.daysDown, r.worstDay], [2, 4, 2, -14, 2, -7]);
});

test('plan: money left, debt payoff, trade size and journal results', () => {
  const p = plan.moneyPicture({ income: 50000, expenses: 30000, emi: 10000, savings: 80000, debt: 100000, debtRate: 0 });
  assert.deepEqual([p.left, p.monthsCovered, p.emiPct, p.clearNow, p.clearFaster], [10000, 2, 20, 10, 5]);
  assert.equal(plan.monthsToClear(100000, 24, 2000), null); // interest alone is 2,000 a month
  assert.equal(plan.monthsToClear(100000, 12, 8885), 12);

  const t = plan.sizeTrade({ capital: 100000, riskPct: 1, entry: 100, stop: 95, target: 110 });
  assert.deepEqual([t.side, t.qty, t.loss, t.gain, t.rewardRisk], ['Buy', 200, 1000, 2000, 2]);
  close(t.breakEvenWinPct, 100 / 3);
  // one Nifty lot risking 20 points of premium is 1,300: over a 1,000 limit, so nothing fits
  const o = plan.sizeTrade({ capital: 100000, riskPct: 1, entry: 80, stop: 60, lot: 65 });
  assert.deepEqual([o.qty, o.oneLotRisk, o.loss], [0, 1300, 0]);
  assert.equal(plan.sizeTrade({ capital: 1000, riskPct: 50, entry: 100, stop: 99 }).capped, true); // cash, not risk, is the limit

  const trade = (exit, exitAt) => ({ entry: 100, stop: 95, qty: 10, costs: 0, risk: 50, exit, exitAt });
  const s = plan.journalStats([trade(110, 1), trade(95, 2), trade(90, 3), trade(null, null)]);
  assert.deepEqual([s.closed, s.pnl, s.worstStreak, s.pastStop, s.openRisk], [3, -50, 2, 1, 50]);
  close(s.avgR, -1 / 3);
});

test('plan: growth at assumed returns and the monthly amount a goal needs', () => {
  const flat = plan.growth({ now: 1000, monthly: 100, years: 1, target: 3400, inflation: 0 }, [0]);
  assert.deepEqual([flat.putIn, flat.rows[0].end, flat.rows[0].needMonthly], [2200, 2200, 200]);
  const g = { now: 100000, monthly: 0, years: 10, target: null, inflation: 6 };
  const [r] = plan.growth(g, [6]).rows;
  close(r.end, 100000 * 1.06 ** 10, 1e-4);
  close(r.today, 100000, 1e-4); // growing only as fast as prices means no real gain
  // paying in the needed amount really does reach the goal
  const need = plan.growth({ ...g, target: 500000 }, [12]).rows[0].needMonthly;
  close(plan.growth({ ...g, monthly: need }, [12]).rows[0].today, 500000, 1e-3);
});

test('attention: limits first, then rules, then the newest alert per stock from the last day', () => {
  const c = (lens, status) => ({ lens, status });
  const row = (symbol, pnlPct, broken, price = 10) => ({ symbol, name: symbol, price, pnlPct, checks: ['a', 'b', 'c', 'd', 'e'].map((l, i) => c(l, i < broken ? 'broken' : 'met')) });
  const items = attention({
    now: 10 * DAY, stopLossPct: 15, flags: ['X is 60%'],
    reviews: [row('OK', 5, 3), row('WEAK', -5, 4), row('LOSS', -20, 1), row('SPLIT', -97, 5), row('NOPRICE', null, 0, null)],
    alerts: [{ at: 10 * DAY - 1, symbol: 'OK', message: 'new' }, { at: 10 * DAY - 2, symbol: 'OK', message: 'older' }, { at: 8 * DAY, symbol: 'WEAK', message: 'too old' }],
  });
  assert.deepEqual(items.map((i) => `${i.level}:${i.symbol}`), ['1:null', '1:LOSS', '1:SPLIT', '1:NOPRICE', '2:WEAK', '3:OK']);
  assert.match(items[2].text, /split or bonus/);
  assert.equal(items.at(-1).text, 'new');
});
