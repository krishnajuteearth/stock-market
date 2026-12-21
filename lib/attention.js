// One list of what is worth looking at, built from checks the app already makes. Pure.
// It says which of your limits or rules is not met; it does not say what to do about it.
// reviews: strategy rows; flags: risk warnings; alerts: stored alerts, newest first.
export function attention({ reviews = [], flags = [], alerts = [], now, stopLossPct }) {
  const items = flags.map((text) => ({ level: 1, name: 'Portfolio', symbol: null, text, tab: 'risk' }));
  for (const r of reviews) {
    const add = (level, text, tab = 'strategy') => items.push({ level, name: r.name || r.symbol, symbol: r.symbol, text, tab });
    if (r.price == null) { add(1, 'No price right now, so it is left out of your totals', 'dashboard'); continue; }
    // A fall this large is as often an unadjusted split or bonus as a real loss.
    if (r.pnlPct != null && r.pnlPct < -90) { add(1, `Down ${Math.abs(r.pnlPct).toFixed(0)}% on your average price. Check whether a split or bonus changed the share count`, 'manage'); continue; }
    if (r.pnlPct != null && r.pnlPct <= -stopLossPct) add(1, `Down ${Math.abs(r.pnlPct).toFixed(1)}%, past your loss limit of ${stopLossPct}%`);
    const broken = r.checks.filter((c) => c.status === 'broken').map((c) => c.lens);
    if (broken.length >= 4) add(2, `Does not meet ${broken.length} of your ${r.checks.length} rules: ${broken.join(', ')}`);
  }
  const seen = new Set();
  for (const a of alerts) {
    if (now - a.at > 864e5) break;
    if (seen.has(a.symbol)) continue; // newest alert per stock is enough here; the Alerts tab has them all
    seen.add(a.symbol);
    items.push({ level: 3, name: a.symbol, symbol: a.symbol, text: a.message, tab: 'alerts' });
  }
  return items.sort((a, b) => a.level - b.level);
}
