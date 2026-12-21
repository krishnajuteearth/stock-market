// Run once a day after the market closes (see .github/workflows/daily-paper.yml).
// Replays the latest Nifty session through the chart rule with virtual money and
// appends the day's trades to paper-log.json. Safe to run twice: a recorded day is skipped.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import yahoo from '../lib/providers/yahoo.js';
import * as opt from '../lib/options.js';

const FILE = new URL('../paper-log.json', import.meta.url);
const START = 500000;
const ist = (t) => new Date(t + 5.5 * 36e5).toISOString();
const log = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : { start: START, cash: START, days: [] };

const [bars, vix] = await Promise.all([yahoo.intraday('^NSEI'), yahoo.intraday('^INDIAVIX')]);
if (!bars.length || !vix.length) throw new Error('No Nifty or India VIX candles from Yahoo');
const date = ist(bars[0].t).slice(0, 10);
if (log.days.some((d) => d.date === date)) { console.log(`${date} is already recorded`); process.exit(0); }
if (ist(bars.at(-1).t).slice(11, 16) < '15:10') { console.log(`${date} session is not finished yet`); process.exit(0); }

const volAt = (t) => (vix.findLast((v) => v.t <= t) ?? vix[0]).c / 100;
const acct = opt.replaySession(opt.newAccount(log.cash), bars, { volAt, expiry: opt.expiries(bars[0].t, 1)[0] });
if (acct.open.length) throw new Error('A position was left open after 15:15');
const trades = acct.closed.toSorted((a, b) => a.at - b.at).map((p) => ({ type: p.type, strike: p.strike, expiry: p.expiry, lots: p.lots, in: ist(p.at).slice(11, 16), out: ist(p.exitAt).slice(11, 16), entry: +p.entry.toFixed(2), exit: +p.exit.toFixed(2), pnl: +p.pnl.toFixed(2) }));
log.days.push({ date, open: bars[0].o, close: bars.at(-1).c, trades, pnl: +(acct.cash - log.cash).toFixed(2) });
log.cash = +acct.cash.toFixed(2);
writeFileSync(FILE, JSON.stringify(log, null, 2) + '\n');
console.log(`${date}: ${trades.length} trades, ${log.days.at(-1).pnl}, balance ${log.cash}`);
