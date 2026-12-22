// HTTP server: JSON API + static front end. All market data calls and any API
// keys stay here; the browser only talks to this server.
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProvider } from './lib/providers/index.js';
import { createMarket } from './lib/market.js';
import { openStore } from './lib/store.js';
import { normalizeConfig, DEFAULT_CONFIG, INDICATORS } from './lib/signals.js';
import { sma } from './lib/indicators.js';
import { summarize } from './lib/portfolio.js';
import { risk } from './lib/risk.js';
import { backtest } from './lib/backtest.js';
import { scan, rank } from './lib/scanner.js';
import { review, rankReviews, exitLevels } from './lib/strategy.js';
import { scenarioTable } from './lib/research.js';
import * as plan from './lib/plan.js';
import { attention } from './lib/attention.js';
import { NIFTY50, trailingReturn, momentumBacktest } from './lib/trends.js';
import * as opt from './lib/options.js';
import * as candles from './lib/candles.js';
import * as intraday from './lib/intraday.js';
import { alertState, diffAlerts } from './lib/alerts.js';
import * as csv from './lib/csv.js';

const PORT = Number(process.env.PORT) || 4400;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
mkdirSync(DATA_DIR, { recursive: true });

// Password for hosted use. On this computer only (the default) none is needed.
const PASSWORD = process.env.APP_PASSWORD || '';
if (!PASSWORD && !['127.0.0.1', 'localhost', '::1'].includes(HOST)) {
  console.error(`Refusing to start: HOST=${HOST} lets other computers reach this app, so set APP_PASSWORD first.`);
  process.exit(1);
}
const sha = (text) => createHash('sha256').update(text).digest();
// Browser password prompt (HTTP Basic). Any username; the password must match.
function authorized(req) {
  if (!PASSWORD) return true;
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Basic' || !token) return false;
  const given = Buffer.from(token, 'base64').toString().split(':').slice(1).join(':');
  return timingSafeEqual(sha(given), sha(PASSWORD));
}

const DB_FILE = path.join(DATA_DIR, 'stocks.db');
const newDatabase = !existsSync(DB_FILE);
const store = openStore(DB_FILE);
const market = createMarket(getProvider());
const config = () => normalizeConfig(store.get('config') || {});

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (message) => new HttpError(400, message);

// ---- phone alerts -----------------------------------------------------------
// ntfy.sh delivers to whoever knows the topic, so the topic is the only lock: keep it long and private.
const TOPIC_OK = /^[A-Za-z0-9_-]{16,64}$/;
const phoneTopic = () => process.env.NTFY_TOPIC || store.get('ntfyTopic') || '';
async function pushPhone(title, message) {
  const topic = phoneTopic();
  if (!TOPIC_OK.test(topic)) return false;
  const res = await fetch(`https://ntfy.sh/${topic}`, { method: 'POST', headers: { Title: title }, body: message, signal: AbortSignal.timeout(10e3) });
  if (!res.ok) throw new Error(`ntfy.sh answered ${res.status}`);
  return true;
}
function raiseAlert(symbol, type, message) {
  store.addAlert(symbol, type, message);
  pushPhone(symbol, message).catch((err) => console.error('Phone alert failed:', err.message));
}

// ---- input validation -------------------------------------------------------
const SYMBOL = /^[A-Z0-9^][A-Z0-9.&\-^=]{0,24}$/;
const symbolOf = (v) => {
  const s = String(v ?? '').trim().toUpperCase();
  if (!SYMBOL.test(s)) throw bad(`Invalid stock symbol "${String(v ?? '').slice(0, 30)}"`);
  return s;
};
const textOf = (v, field, max = 80) => {
  const s = String(v ?? '').trim();
  if (!s || s.length > max) throw bad(`${field} is required (up to ${max} characters)`);
  return s;
};
const optText = (v, max = 120) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));
const amountOf = (v, field) => {
  const n = v === '' || v == null ? 0 : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e12) throw bad(`${field} must be a number, zero or more`);
  return n;
};
const kindOf = (v) => {
  if (v !== 'portfolio' && v !== 'watchlist') throw bad('Kind must be "portfolio" or "watchlist"');
  return v;
};
const listOf = (id) => {
  const list = store.list(Number(id));
  if (!list) throw new HttpError(404, 'That portfolio or watchlist no longer exists');
  return list;
};
// "all" = every portfolio, consolidated. Otherwise one list id.
const itemsFor = (param) => (param === 'all' || !param ? store.items().filter((i) => i.kind === 'portfolio') : store.items(listOf(param).id));

// ---- handlers ---------------------------------------------------------------
async function view(param) {
  const merge = param === 'all' || !param;
  const items = itemsFor(param);
  const stocks = await market.getStocks([...new Set(items.map((i) => i.symbol))], config());
  const { rows, totals } = summarize(items.map((i) => ({ ...i, price: stocks[i.symbol].quote?.price ?? null, prevClose: stocks[i.symbol].quote?.prevClose ?? null })), { merge });
  return { rows: rows.map(({ price, prevClose, ...r }) => ({ ...r, stock: stocks[r.symbol] })), totals, at: Date.now(), provider: market.provider };
}

const heldIn = async (param) => (await view(param)).rows.filter((r) => r.value > 0);
async function riskFor(param, given = null) {
  const held = given || await heldIn(param);
  const histories = {};
  await Promise.all(held.map(async (r) => { histories[r.symbol] = await market.history(r.symbol).catch(() => []); }));
  return risk(held.map((r) => ({ symbol: r.symbol, name: r.name, sector: r.sector, value: r.value })), histories, config().risk);
}

// Your holdings today against the same holdings plus the amounts you are thinking of adding.
// shortcut: Yahoo lists Indian ETFs as plain shares, so the name decides; a fund without these words shows as Unknown.
const isFund = (hit, name) => hit?.type === 'ETF' || /\b(ETF|BeES|Exchange Traded Fund)\b/i.test(name || '');
async function whatIf(body) {
  const adds = (Array.isArray(body.adds) ? body.adds : []).slice(0, 10).map((a) => ({ symbol: symbolOf(a.symbol), value: amountOf(a.amount, 'Amount') })).filter((a) => a.value > 0);
  if (!adds.length) throw bad('Add at least one stock or fund with an amount');
  const held = await heldIn(body.list);
  const after = new Map(held.map((h) => [h.symbol, { ...h }]));
  for (const { symbol, value } of adds) {
    if (after.has(symbol)) { after.get(symbol).value += value; continue; }
    const s = await market.getStock(symbol, config());
    if (s.error || s.quote?.price == null) throw bad(`No price found for ${symbol}. Pick it from the suggestions, for example NIFTYBEES.NS`);
    if (symbol.startsWith('^')) throw bad(`${symbol} is an index, which cannot be bought. Use a fund that follows it`);
    if (s.quote.currency !== 'INR') throw bad(`${symbol} is priced in ${s.quote.currency}. This check works in rupees only`);
    const hit = (await market.search(symbol).catch(() => [])).find((x) => x.symbol === symbol);
    after.set(symbol, { symbol, name: s.quote.name, sector: hit?.sector || (isFund(hit, s.quote.name) ? 'Funds' : null), value });
  }
  const [before, then] = await Promise.all([held.length ? riskFor(null, held) : { empty: true }, riskFor(null, [...after.values()])]);
  return { added: adds.reduce((s, a) => s + a.value, 0), before, after: then };
}

async function attentionFor(param) {
  const [s, r] = await Promise.all([strategyFor(param), riskFor(param)]);
  return { items: attention({ reviews: s.rows, flags: r.flags || [], alerts: store.alerts(), now: Date.now(), stopLossPct: s.limits.stopLossPct }), at: Date.now() };
}

async function history(symbol) {
  const bars = await market.history(symbol);
  const closes = bars.map((b) => b.c);
  const d50 = sma(closes, 50), d200 = sma(closes, 200);
  return bars.map((b, i) => ({ t: b.t, c: b.c, dma50: d50[i], dma200: d200[i] }));
}

// "all" scans every stock in every portfolio and watchlist.
async function scanFor(param) {
  const items = param === 'all' || !param ? store.symbols() : store.items(listOf(param).id);
  const names = new Map(items.map((i) => [i.symbol, i.name]));
  const rows = await Promise.all([...names].map(async ([symbol, name]) => {
    try {
      const result = scan(await market.history(symbol));
      return result ? { symbol, name, ...result } : { symbol, name, error: 'Under a year of price history' };
    } catch (err) {
      return { symbol, name, error: err.message };
    }
  }));
  return { rows: rank(rows), at: Date.now() };
}

// Every holding checked against each strategy, using your limits from Settings.
async function strategyFor(param) {
  const cfg = config();
  const { rows } = await view(param);
  const limits = { ...cfg.strategy, maxStockPct: cfg.risk.maxStockPct };
  const out = await Promise.all(rows.filter((r) => r.qty > 0).map(async (r) => {
    const s = r.stock;
    const [bars, fundamentals] = await Promise.all([market.history(r.symbol).catch(() => []), market.fundamentals(r.symbol)]);
    const sc = scan(bars);
    let bt = null;
    try {
      const b = backtest(bars, fundamentals, cfg, { ...cfg.backtest, currency: s.quote?.currency });
      bt = { strategyPct: b.strategy.returnPct, buyHoldPct: b.buyHold.returnPct };
    } catch { /* too little history: that check shows as not available */ }
    const price = s.quote?.price ?? null;
    return { symbol: r.symbol, name: r.name, value: r.value, price, avgPrice: r.avgPrice, pnlPct: r.pnlPct, exits: exitLevels(bars, { price, avgPrice: r.avgPrice }, limits), ...review({ pnlPct: r.pnlPct, weightPct: r.allocationPct, rating: s.rating, dev200: s.technical?.dev200, spread: s.technical?.spread, setup: sc?.setup, ret6m: sc?.ret6m, backtest: bt }, limits) };
  }));
  return { rows: rankReviews(out), limits, at: Date.now() };
}

// Research notes are files in research/<SYMBOL>.json, written by hand or by a research run.
// The scenario table is worked out here from the note's assumptions and today's price.
async function researchFor(param) {
  const { rows } = await view(param);
  const out = await Promise.all(rows.map(async (r) => {
    let note = null;
    try { note = JSON.parse(await readFile(path.join(ROOT, 'research', `${r.symbol}.json`), 'utf8')); } catch { /* no note for this stock */ }
    const price = r.stock.quote?.price ?? null;
    if (note) note.sources = (note.sources || []).filter((s) => /^https?:\/\//.test(s?.url || ''));
    return { symbol: r.symbol, name: r.name, price, avgPrice: r.avgPrice, pnlPct: r.pnlPct, note, table: scenarioTable(note?.scenario, price, r.avgPrice) };
  }));
  return { rows: out, at: Date.now() };
}

// Nifty 50 plus every stock you track, ranked by return over the horizon, with the rule's past record.
const HORIZONS = { 6: 126, 12: 252 }; // months -> trading days
const TREND_TOP = 10;
async function trendsFor(q) {
  const months = Number(q.get('horizon') || 6);
  const days = HORIZONS[months];
  if (!days) throw bad('Horizon must be 6 or 12 months');
  const mine = new Map(store.symbols().map((s) => [s.symbol, s.name]));
  const held = new Set(store.items().filter((i) => i.kind === 'portfolio' && i.qty > 0).map((i) => i.symbol));
  const histories = {};
  const rows = [];
  await Promise.all([...new Set([...NIFTY50, ...mine.keys()])].map(async (symbol) => {
    const bars = await market.history(symbol).catch(() => []);
    const ret = trailingReturn(bars.map((b) => b.c), days);
    if (ret == null) return; // too little history (or no data): cannot be ranked on this horizon
    histories[symbol] = bars;
    const sc = scan(bars);
    rows.push({ symbol, name: mine.get(symbol) || null, held: held.has(symbol), tracked: mine.has(symbol), retPct: ret, price: bars.at(-1).c, setup: sc?.setup ?? null, fromHighPct: sc?.fromHighPct ?? null });
  }));
  rows.sort((a, b) => b.retPct - a.retPct);
  return { months, top: TREND_TOP, rows, ...momentumBacktest(histories, { lookback: days, hold: days, top: TREND_TOP }), at: Date.now() };
}

// ---- options practice (virtual money only; no real orders are ever sent) ----
const NIFTY = '^NSEI', VIX = '^INDIAVIX', BANK = '^NSEBANK';
const expiryMs = opt.expiryMs;
const expiries = (now = Date.now()) => opt.expiries(now);
// What the daily GitHub job has recorded (scripts/daily-paper.js); null until it has run.
const paperLog = () => { try { return JSON.parse(readFileSync(path.join(ROOT, 'paper-log.json'), 'utf8')); } catch { return null; } };
const account = () => store.get('paper') || opt.newAccount();
async function niftyNow() {
  const [n, v] = await Promise.all([market.getStock(NIFTY, config()), market.getStock(VIX, config())]);
  if (n.error) throw new Error(n.error);
  if (v.error) throw new Error(`India VIX: ${v.error}`);
  return { quote: n.quote, spot: n.quote.price, vix: v.quote.price, vol: v.quote.price / 100 };
}
// The candle rules replayed on the past sessions Yahoo still has. Recomputed only when new candles arrive.
const ruleTests = {};
async function rulesBacktest(symbol, COST) {
  const bars = await market.intradayPast(symbol);
  if (ruleTests[symbol]?.last === bars.at(-1)?.t) return ruleTests[symbol];
  const byDay = Object.groupBy(bars, (b) => new Date(b.t + 5.5 * 36e5).toISOString().slice(0, 10));
  const dates = Object.keys(byDay).sort(), days = dates.map((d) => byDay[d]);
  const half = Math.floor(days.length / 2);
  const row = (name, rule) => {
    const r = intraday.replay(days, rule);
    const sum = (xs) => xs.reduce((x, y) => x + y, 0);
    return { name, trades: r.trades, winPct: r.trades ? (r.wins / r.trades) * 100 : null, points: r.points, afterCost: r.points - COST * r.trades, avgPerTrade: r.avgPerTrade, daysUp: r.daysUp, daysDown: r.daysDown, bestDay: r.bestDay, worstDay: r.worstDay, firstHalf: sum(r.perDay.slice(0, half)), secondHalf: sum(r.perDay.slice(half)) };
  };
  return (ruleTests[symbol] = {
    last: bars.at(-1)?.t, days: days.length, from: dates[0], to: dates.at(-1), cost: COST,
    startLevel: days[0]?.[0].o, endLevel: days.at(-1)?.at(-1).c,
    rows: [...Object.entries(intraday.RULES).map(([name, rule]) => row(name, rule)), row('Always long (comparison)', () => 'CE')],
  });
}
async function optionsFor(q) {
  const dates = expiries();
  const expiry = dates.includes(q.get('expiry')) ? q.get('expiry') : dates[0];
  const [{ quote, spot, vix, vol }, bars] = await Promise.all([niftyNow(), market.intraday(NIFTY)]);
  const now = Date.now();
  const price = (type, strike, exp) => opt.premium(type, spot, strike, expiryMs(exp) - now, vol);
  const sig = opt.chartSignal(bars.map((b) => b.c));
  const mid = opt.atm(spot);
  const strikes = Array.from({ length: 11 }, (_, i) => mid + (i - 5) * opt.STEP).map((strike) => ({ strike, ce: price('CE', strike, expiry), pe: price('PE', strike, expiry) }));
  return {
    quote, spot, vix, expiry, expiries: dates, atm: mid, lot: opt.LOT, strikes,
    bars: bars.map((b, i) => ({ ...b, fast: sig.fast[i] ?? null, slow: sig.slow[i] ?? null })),
    signal: { side: sig.side, reason: sig.reason, stop: sig.stop, marks: sig.marks.map((m) => ({ ...m, t: bars[m.index].t })) },
    account: opt.mark(account(), (p) => price(p.type, p.strike, p.expiry)),
    auto: !!store.get('paperAuto'),
    bank: await bankRule().then(({ bars, sig, ...b }) => b, () => null), // the rule only; no virtual options on Bank Nifty
    log: paperLog(),
    backtest: await rulesBacktest(NIFTY, 3).catch(() => null), // the tab still works if the 60-day download fails
    bankBacktest: await rulesBacktest(BANK, 7).catch(() => null), // 7 points: about the same share of the index as Nifty's 3
    candles: ((r) => ({ ...r, patterns: r.patterns.map((p) => ({ ...p, t: bars[p.index].t, price: bars[p.index].c })) }))(candles.read(bars)),
    at: now,
  };
}
// The fill price is always worked out here from the live Nifty level, never taken from the browser.
async function paperBuy(body) {
  const { spot, vol } = await niftyNow();
  const type = String(body.type), strike = Number(body.strike), lots = Number(body.lots), expiry = String(body.expiry);
  if (!expiries().includes(expiry)) throw bad('Pick one of the listed expiry dates');
  if (!Number.isInteger(strike / opt.STEP) || Math.abs(strike - spot) > 2000) throw bad(`Strike must be a multiple of ${opt.STEP} within 2,000 points of Nifty`);
  try {
    store.set('paper', opt.buy(account(), { type, strike, expiry, lots }, opt.premium(type, spot, strike, expiryMs(expiry) - Date.now(), vol), Date.now()));
  } catch (err) { throw bad(err.message); }
  return { ok: true };
}
async function paperSell(body) {
  const { spot, vol } = await niftyNow();
  const acct = account();
  const p = acct.open.find((x) => x.id === Number(body.id));
  if (!p) throw new HttpError(404, 'That position is no longer open');
  store.set('paper', opt.sell(acct, p.id, opt.premium(p.type, spot, p.strike, expiryMs(p.expiry) - Date.now(), vol), Date.now()));
  return { ok: true };
}

// The same chart rule read on Bank Nifty's 5-minute candles.
async function bankRule() {
  const bars = await market.intraday(BANK);
  const sig = opt.chartSignal(bars.map((b) => b.c));
  return { bars, sig, price: bars.at(-1)?.c ?? null, side: sig.side, reason: sig.reason, stop: sig.stop ?? null, marks: sig.marks.map((m) => ({ ...m, t: bars[m.index].t })) };
}
const isLive = (bars) => bars.length > 0 && Date.now() - bars.at(-1).t < 20 * 60e3; // stale bars = market shut
// An alert each time the rule changes side on one index.
function switchAlert(symbol, name, key, bars, sig) {
  if (!isLive(bars)) return;
  const text = opt.signalAlert(store.get(key), sig, bars.at(-1).c, name);
  if (text) { raiseAlert(symbol, 'signal', text); store.set(key, sig.side); }
}
async function bankTick() {
  const { bars, sig } = await bankRule();
  switchAlert(BANK, 'Bank Nifty', 'bankSignal', bars, sig);
}

// Daily auto-trading of the chart rule with virtual money; runs only while this server is running.
async function autoTick() {
  const [{ spot, vol }, bars] = await Promise.all([niftyNow(), market.intraday(NIFTY)]);
  const now = Date.now();
  const live = isLive(bars);
  const sig = opt.chartSignal(bars.map((b) => b.c));
  switchAlert(NIFTY, 'Nifty', 'paperSignal', bars, sig); // whether or not auto-trading is on
  if (!store.get('paperAuto')) return;
  const acct = account();
  const next = opt.autoStep(acct, { side: sig.side, live, now, spot, vol, expiry: expiries(now)[0] });
  if (next !== acct) store.set('paper', next);
}
setInterval(() => autoTick().catch((err) => console.error('Auto paper trade:', err.message)), 60e3).unref();
setInterval(() => bankTick().catch((err) => console.error('Bank Nifty rule:', err.message)), 60e3).unref();

// ---- plan: money picture, trade size, journal --------------------------------
const MONEY_FIELDS = { income: 'Monthly income', expenses: 'Monthly expenses', emi: 'Monthly EMI', savings: 'Savings', debt: 'Total debt', debtRate: 'Debt interest rate' };
const moreThanZero = (v, field) => { const n = amountOf(v, field); if (!(n > 0)) throw bad(`${field} must be more than 0`); return n; };
const optional = (v, field, read = amountOf) => (v == null || v === '' ? null : read(v, field));
function tradeOf(body) {
  const t = {
    capital: moreThanZero(body.capital, 'Trading money'), riskPct: moreThanZero(body.riskPct, 'Risk %'),
    entry: moreThanZero(body.entry, 'Entry'), stop: moreThanZero(body.stop, 'Stop-loss'),
    target: optional(body.target, 'Target', moreThanZero), lot: moreThanZero(body.lot || 1, 'Lot size'), costs: optional(body.costs, 'Charges') ?? 0,
  };
  if (t.riskPct > 100) throw bad('Risk % cannot be more than 100');
  if (!Number.isInteger(t.lot)) throw bad('Lot size must be a whole number');
  if (t.stop === t.entry) throw bad('Stop-loss must be different from entry');
  if (t.target != null && (t.target > t.entry) !== (t.stop < t.entry)) throw bad('Target and stop-loss must be on opposite sides of entry');
  return t;
}
function planFor() {
  const goal = store.get('planGoal') || null, money = store.get('planMoney') || null, journal = store.get('journal') || [], limits = store.get('planLimits') || { capital: null, riskPct: 1 };
  return {
    goal, growth: goal && plan.growth(goal),
    money, picture: money && plan.moneyPicture(money), limits, stats: plan.journalStats(journal),
    journal: journal.map((t) => ({ ...t, ...(t.exit == null ? {} : plan.closedResult(t)) })).reverse(),
  };
}
function addTrade(body) {
  const t = tradeOf(body), size = plan.sizeTrade(t);
  if (!size.qty) throw bad('No quantity fits inside your risk limit, so there is nothing to save');
  const journal = store.get('journal') || [];
  store.set('planLimits', { capital: t.capital, riskPct: t.riskPct });
  store.set('journal', [...journal, { id: Math.max(0, ...journal.map((x) => x.id)) + 1, at: Date.now(), name: textOf(body.name, 'Name'), entry: t.entry, stop: t.stop, target: t.target, qty: size.qty, costs: t.costs, risk: size.loss, exit: null, exitAt: null }]);
  return { ok: true };
}
function changeTrade(id, change) {
  const journal = store.get('journal') || [];
  if (!journal.some((t) => t.id === id)) throw new HttpError(404, 'That trade is not in the journal');
  store.set('journal', journal.flatMap((t) => (t.id === id ? change(t) : [t])));
  return { ok: true };
}

async function runBacktest(q) {
  const symbol = symbolOf(q.get('symbol'));
  const cfg = config();
  const score = (name, fallback) => {
    const n = q.get(name) == null || q.get(name) === '' ? fallback : Number(q.get(name));
    if (!Number.isFinite(n) || n < -1 || n > 1) throw bad(`${name} must be between -1 and 1`);
    return n;
  };
  const entryScore = score('entry', cfg.backtest.entryScore);
  const exitScore = score('exit', cfg.backtest.exitScore);
  if (exitScore >= entryScore) throw bad('Exit score must be below the entry score');
  const [bars, fundamentals, stock] = await Promise.all([market.history(symbol), market.fundamentals(symbol), market.getStock(symbol, cfg)]);
  try {
    return { symbol, entryScore, exitScore, ...backtest(bars, fundamentals, cfg, { entryScore, exitScore, currency: stock.quote?.currency }) };
  } catch (err) {
    throw bad(err.message);
  }
}

function exportCsv(param) {
  const items = param && param !== 'all' ? store.items(listOf(param).id) : store.items();
  return csv.stringify([['list', 'kind', 'symbol', 'name', 'sector', 'quantity', 'avg_price'], ...items.map((i) => [i.listName, i.kind, i.symbol, i.name, i.sector, i.qty, i.avgPrice])]);
}

// Columns by header name: symbol is required; list defaults to the chosen list.
function importCsv(text, param) {
  const [header, ...rows] = csv.parse(text);
  if (!header) throw bad('The file is empty');
  const col = Object.fromEntries(header.map((h, i) => [h.trim().toLowerCase().replace(/[\s-]+/g, '_'), i]));
  if (col.symbol == null) throw bad('The file needs a "symbol" column (others: list, kind, name, sector, quantity, avg_price)');
  const fallback = param && param !== 'all' ? listOf(param) : null;
  const cell = (row, name) => (col[name] == null ? '' : (row[col[name]] ?? '').trim());
  return store.transaction(() => {
    const byName = new Map(store.lists().map((l) => [`${l.kind}:${l.name.toLowerCase()}`, l]));
    let imported = 0;
    rows.forEach((row, n) => {
      try {
        const listName = cell(row, 'list');
        let list = fallback;
        if (listName) {
          const kind = kindOf(cell(row, 'kind').toLowerCase() || 'portfolio');
          const key = `${kind}:${listName.toLowerCase()}`;
          if (!byName.has(key)) byName.set(key, store.addList(textOf(listName, 'List name'), kind));
          list = byName.get(key);
        }
        if (!list) throw bad('no "list" value, and no portfolio was selected to import into');
        store.putItem(list.id, { symbol: symbolOf(cell(row, 'symbol')), name: optText(cell(row, 'name')), sector: optText(cell(row, 'sector')), qty: amountOf(cell(row, 'quantity'), 'quantity'), avgPrice: amountOf(cell(row, 'avg_price'), 'avg_price') });
        imported++;
      } catch (err) {
        throw bad(`Row ${n + 2}: ${err.message}. Nothing was imported.`);
      }
    });
    return { imported };
  });
}

// Hosts with a temporary disk (Render's free plan) start with an empty database after every
// restart: load seed.csv so the holdings come back by themselves. An existing database that is
// empty was emptied on purpose, so it stays empty.
if (newDatabase) {
  try {
    console.log(`New database: loaded ${importCsv(readFileSync(path.join(ROOT, 'seed.csv'), 'utf8')).imported} rows from seed.csv`);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not load seed.csv:', err.message);
  }
}

const routes = [
  ['GET', /^\/api\/search$/, ({ q }) => { const s = (q.get('q') || '').trim().slice(0, 60); return s.length < 2 ? [] : market.search(s); }],
  ['GET', /^\/api\/lists$/, () => ({ lists: store.lists(), symbols: store.symbols() })],
  ['POST', /^\/api\/lists$/, ({ body }) => store.addList(textOf(body.name, 'Name'), kindOf(body.kind))],
  ['PATCH', /^\/api\/lists\/(\d+)$/, ({ m, body }) => { listOf(m[1]); store.renameList(Number(m[1]), textOf(body.name, 'Name')); return { ok: true }; }],
  ['DELETE', /^\/api\/lists\/(\d+)$/, ({ m }) => { listOf(m[1]); store.deleteList(Number(m[1])); return { ok: true }; }],
  ['POST', /^\/api\/lists\/(\d+)\/items$/, async ({ m, body }) => {
    const list = listOf(m[1]);
    const symbol = symbolOf(body.symbol);
    if (store.hasItem(list.id, symbol)) throw new HttpError(409, `${symbol} is already in ${list.name}. Edit it under Portfolios.`);
    // Reject symbols the data provider does not know before saving them.
    const stock = await market.getStock(symbol, config());
    if (stock.error) throw bad(`Could not find market data for ${symbol}: ${stock.error}`);
    store.putItem(list.id, { symbol, name: optText(body.name) || stock.quote.name, sector: optText(body.sector), qty: amountOf(body.qty, 'Quantity'), avgPrice: amountOf(body.avgPrice, 'Average price') });
    return { ok: true };
  }],
  ['PATCH', /^\/api\/items\/(\d+)$/, ({ m, body }) => { if (!store.updateItem(Number(m[1]), amountOf(body.qty, 'Quantity'), amountOf(body.avgPrice, 'Average price'))) throw new HttpError(404, 'That holding no longer exists'); return { ok: true }; }],
  ['DELETE', /^\/api\/items\/(\d+)$/, ({ m }) => { if (!store.deleteItem(Number(m[1]))) throw new HttpError(404, 'That holding no longer exists'); return { ok: true }; }],
  ['GET', /^\/api\/view$/, ({ q }) => view(q.get('list'))],
  ['GET', /^\/api\/stocks$/, ({ q }) => {
    const symbols = [...new Set((q.get('symbols') || '').split(',').filter(Boolean).map(symbolOf))];
    if (symbols.length > 12) throw bad('Compare up to 12 stocks at a time');
    return market.getStocks(symbols, config());
  }],
  ['GET', /^\/api\/history$/, ({ q }) => history(symbolOf(q.get('symbol')))],
  ['GET', /^\/api\/backtest$/, ({ q }) => runBacktest(q)],
  ['GET', /^\/api\/risk$/, ({ q }) => riskFor(q.get('list'))],
  ['GET', /^\/api\/scan$/, ({ q }) => scanFor(q.get('list'))],
  ['GET', /^\/api\/strategy$/, ({ q }) => strategyFor(q.get('list'))],
  ['GET', /^\/api\/research$/, ({ q }) => researchFor(q.get('list'))],
  ['GET', /^\/api\/trends$/, ({ q }) => trendsFor(q)],
  ['GET', /^\/api\/options$/, ({ q }) => optionsFor(q)],
  ['GET', /^\/api\/attention$/, ({ q }) => attentionFor(q.get('list'))],
  ['POST', /^\/api\/whatif$/, ({ body }) => whatIf(body)],
  ['GET', /^\/api\/plan$/, () => planFor()],
  ['POST', /^\/api\/plan\/money$/, ({ body }) => {
    store.set('planMoney', Object.fromEntries(Object.entries(MONEY_FIELDS).map(([k, label]) => [k, amountOf(body[k] || 0, label)])));
    return planFor();
  }],
  ['POST', /^\/api\/plan\/goal$/, ({ body }) => {
    const g = { now: amountOf(body.now, 'Invested now'), monthly: amountOf(body.monthly, 'Each month'), years: moreThanZero(body.years, 'Years'), target: optional(body.target, 'Goal', moreThanZero), inflation: amountOf(body.inflation, 'Price rise') };
    if (g.years > 50 || g.inflation > 50) throw bad('Years and price rise can be at most 50');
    store.set('planGoal', g);
    return planFor();
  }],
  ['POST', /^\/api\/plan\/size$/, ({ body }) => plan.sizeTrade(tradeOf(body))],
  ['POST', /^\/api\/journal$/, ({ body }) => addTrade(body)],
  ['PATCH', /^\/api\/journal\/(\d+)$/, ({ m, body }) => { if (body.exit == null || body.exit === '') throw bad('Type the exit price first'); const exit = amountOf(body.exit, 'Exit price'); return changeTrade(Number(m[1]), (t) => [{ ...t, exit, exitAt: Date.now() }]); }],
  ['DELETE', /^\/api\/journal\/(\d+)$/, ({ m }) => changeTrade(Number(m[1]), () => [])],
  ['POST', /^\/api\/paper\/buy$/, ({ body }) => paperBuy(body)],
  ['POST', /^\/api\/paper\/sell$/, ({ body }) => paperSell(body)],
  ['POST', /^\/api\/paper\/auto$/, ({ body }) => { store.set('paperAuto', body.on === true); return { ok: true }; }],
  ['POST', /^\/api\/paper\/reset$/, () => { store.set('paper', opt.newAccount()); return { ok: true }; }],
  ['GET', /^\/api\/config$/, () => ({ config: config(), defaults: DEFAULT_CONFIG, indicators: INDICATORS })],
  ['PUT', /^\/api\/config$/, ({ body }) => {
    let next;
    try { next = normalizeConfig(body); } catch (err) { throw bad(err.message); }
    store.set('config', next);
    return { config: next };
  }],
  ['GET', /^\/api\/alerts$/, () => ({ alerts: store.alerts(), unread: store.unread(), phone: { topic: phoneTopic(), fixed: !!process.env.NTFY_TOPIC } })],
  ['POST', /^\/api\/alerts\/phone$/, ({ body }) => {
    const topic = String(body.topic ?? '').trim();
    if (topic && !TOPIC_OK.test(topic)) throw bad('Topic must be 16 to 64 letters, digits, - or _');
    store.set('ntfyTopic', topic);
    return { ok: true };
  }],
  ['POST', /^\/api\/alerts\/phone\/test$/, async () => {
    if (!(await pushPhone('Stock Terminal', 'Test alert: your phone is connected.'))) throw bad('Save a topic first');
    return { ok: true };
  }],
  ['POST', /^\/api\/alerts\/read$/, () => { store.markAlertsRead(); return { ok: true }; }],
  ['DELETE', /^\/api\/alerts$/, () => { store.clearAlerts(); return { ok: true }; }],
  ['GET', /^\/api\/export\.csv$/, ({ q }) => ({ raw: exportCsv(q.get('list')), type: 'text/csv; charset=utf-8', headers: { 'Content-Disposition': 'attachment; filename="portfolios.csv"' } })],
  ['POST', /^\/api\/import$/, ({ q, text }) => importCsv(text, q.get('list'))],
];

// ---- plumbing ---------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

async function readBody(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 2e6) throw new HttpError(413, 'That upload is too large (2 MB limit)');
  }
  return text;
}

async function serveStatic(pathname, res) {
  const file = path.join(PUBLIC, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
  if (!file.startsWith(PUBLIC + path.sep)) throw new HttpError(403, 'Forbidden');
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch {
    throw new HttpError(404, 'Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const send = (status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') return res.end('ok'); // host's uptime check: no data, no password
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Stock Terminal", charset="UTF-8"' });
      return res.end('Password required');
    }
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed');
      return await serveStatic(url.pathname, res);
    }
    // There is no login, so refuse requests another website makes from the user's browser.
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) throw new HttpError(403, 'Cross-site request refused');
    for (const [method, pattern, handler] of routes) {
      const m = req.method === method && url.pathname.match(pattern);
      if (!m) continue;
      const ctx = { q: url.searchParams, m, body: {}, text: '' };
      if (method !== 'GET' && method !== 'DELETE') {
        ctx.text = await readBody(req);
        if ((req.headers['content-type'] || '').includes('application/json')) {
          try { ctx.body = JSON.parse(ctx.text || '{}'); } catch { throw bad('Request body is not valid JSON'); }
          if (ctx.body === null || typeof ctx.body !== 'object') throw bad('Request body must be a JSON object');
        }
      }
      const result = await handler(ctx);
      if (result?.raw != null) {
        res.writeHead(200, { 'Content-Type': result.type, ...result.headers });
        return res.end(result.raw);
      }
      return send(200, result);
    }
    throw new HttpError(404, 'Not found');
  } catch (err) {
    if (!err.status) console.error(`${req.method} ${req.url} failed:`, err);
    if (res.headersSent) return res.end();
    send(err.status || 502, { error: err.status ? err.message : `Market data request failed: ${err.message}` });
  }
});

// ---- alerts -----------------------------------------------------------------
async function checkAlerts() {
  const symbols = store.symbols().map((s) => s.symbol);
  if (!symbols.length) return;
  const stocks = await market.getStocks(symbols, config());
  for (const symbol of symbols) {
    const stock = stocks[symbol];
    // Only judge fresh, complete data; a failed fetch must not look like a signal change.
    if (stock.error || stock.quote.status === 'stale' || stock.technical.error) continue;
    const next = alertState(stock);
    const prev = store.get(`state:${symbol}`);
    if (prev) for (const a of diffAlerts(prev, next)) raiseAlert(symbol, a.type, a.message);
    store.set(`state:${symbol}`, next);
  }
}
const alertLoop = () => checkAlerts().catch((err) => console.error('Alert check failed:', err.message));
setInterval(alertLoop, 60e3);
alertLoop();

server.listen(PORT, HOST, () => console.log(`Stock dashboard running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (data: ${market.provider.label})`));
