// Scenario maths for a research note. Pure. Implied price = yearly net profit x P/E / shares.
// The profit and P/E values are assumptions written in the note, not forecasts.
// s: { sharesCr, profitsCr: [..], pes: [..] } (profit and shares both in crore).
export function scenarioTable(s, price, avgPrice) {
  const nums = (xs) => Array.isArray(xs) && xs.length > 0 && xs.every((x) => Number.isFinite(x) && x > 0);
  if (!s || !(s.sharesCr > 0) || !nums(s.profitsCr) || !nums(s.pes)) return null;
  return s.profitsCr.map((profitCr) => ({
    profitCr,
    cells: s.pes.map((pe) => {
      const implied = (profitCr * pe) / s.sharesCr;
      return { pe, price: implied, changePct: price > 0 ? (implied / price - 1) * 100 : null, belowCost: avgPrice > 0 && implied < avgPrice };
    }),
  }));
}
