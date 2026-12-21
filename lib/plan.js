// Money picture, trade sizing and trade journal. Pure: your numbers in, arithmetic out.
// It applies limits you choose; it does not say what to buy or sell.
const have = (v) => v != null && Number.isFinite(v);

// Months to clear a debt at a fixed monthly payment; null when the payment does not cover the interest.
export function monthsToClear(debt, yearlyRatePct, payment) {
  if (debt <= 0) return 0;
  const r = yearlyRatePct / 1200;
  if (payment <= debt * r) return null;
  return Math.ceil(r === 0 ? debt / payment : -Math.log(1 - (debt * r) / payment) / Math.log(1 + r));
}

// m: { income, expenses, emi, savings, debt, debtRate } per month / in total. expenses exclude EMI.
export function moneyPicture(m) {
  const left = m.income - m.expenses - m.emi;
  const need = m.expenses + m.emi;
  // The EMI is already going to the debt, so it counts towards clearing it together with what is left.
  const payment = m.emi + Math.max(left, 0);
  return {
    left,
    monthsCovered: need > 0 ? m.savings / need : null,
    emiPct: m.income > 0 ? (m.emi / m.income) * 100 : null,
    interestPerMonth: (m.debt * m.debtRate) / 1200,
    clearNow: monthsToClear(m.debt, m.debtRate, m.emi),
    clearFaster: monthsToClear(m.debt, m.debtRate, payment),
  };
}

// t: { capital, riskPct, entry, stop, target, lot, costs }. A stop above entry means a short trade.
export function sizeTrade({ capital, riskPct, entry, stop, target, lot = 1, costs = 0 }) {
  const dir = stop < entry ? 1 : -1;
  const limit = (capital * riskPct) / 100;
  const perUnit = Math.abs(entry - stop);
  const oneLotRisk = perUnit * lot + costs;
  const byRisk = Math.floor((limit - costs) / (perUnit * lot));
  const byCash = Math.floor(capital / (entry * lot));
  const lots = Math.max(0, Math.min(byRisk, byCash));
  const qty = lots * lot;
  const loss = qty ? qty * perUnit + costs : 0;
  const gain = qty && have(target) ? qty * (target - entry) * dir - costs : null;
  return {
    side: dir === 1 ? 'Buy' : 'Sell short', limit, oneLotRisk, lots, qty, money: qty * entry, loss, gain,
    rewardRisk: gain == null ? null : gain / loss,
    breakEvenWinPct: gain > 0 ? (loss / (loss + gain)) * 100 : null,
    capped: lots > 0 && byCash < byRisk,
  };
}

export const closedResult = (t) => {
  const pnl = (t.exit - t.entry) * (t.stop < t.entry ? 1 : -1) * t.qty - t.costs;
  return { pnl, r: pnl / t.risk }; // r: result as a multiple of the money you planned to risk
};

// trades oldest first; risk = the planned loss at the stop.
export function journalStats(trades) {
  const done = trades.filter((t) => have(t.exit)).sort((a, b) => a.exitAt - b.exitAt).map((t) => closedResult(t));
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  let streak = 0, worstStreak = 0;
  for (const d of done) { streak = d.pnl < 0 ? streak + 1 : 0; worstStreak = Math.max(worstStreak, streak); }
  return {
    closed: done.length, pnl: sum(done.map((d) => d.pnl)),
    winPct: done.length ? (done.filter((d) => d.pnl > 0).length / done.length) * 100 : null,
    avgR: done.length ? sum(done.map((d) => d.r)) / done.length : null,
    worstStreak, pastStop: done.filter((d) => d.r < -1.1).length, // lost clearly more than planned
    openRisk: sum(trades.filter((t) => !have(t.exit)).map((t) => t.risk)),
  };
}

// Growth at assumed yearly returns, which are examples and not forecasts. g: { now, monthly, years, target, inflation }.
// today = the end value in today's prices; afterFall = the end value if markets drop 30% right at the end;
// needMonthly = the monthly amount that reaches target, given in today's prices.
export function growth({ now, monthly, years, target, inflation }, rates = [4, 8, 12]) {
  const n = Math.round(years * 12), rise = (1 + inflation / 100) ** years;
  return {
    putIn: now + monthly * n, targetThen: have(target) ? target * rise : null,
    rows: rates.map((rate) => {
      const r = (1 + rate / 100) ** (1 / 12) - 1, up = (1 + r) ** n, each = r === 0 ? n : (up - 1) / r;
      const end = now * up + monthly * each;
      return { rate, end, today: end / rise, afterFall: end * 0.7, needMonthly: have(target) ? Math.max(0, (target * rise - now * up) / each) : null };
    }),
  };
}
