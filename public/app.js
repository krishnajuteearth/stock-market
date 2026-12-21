// Front end. Display only: every number shown here is calculated by the server.
const $ = (sel, el = document) => el.querySelector(sel);
const S = { lists: [], symbols: [], list: 'all', tab: 'dashboard', cols: 'market', view: null, alerts: null, cfg: null, meta: null, offline: null, lastOk: null, compare: new Set(), compareData: {}, pending: null, allocKey: '', horizon: 6, expiry: '', attKey: null, attAt: 0, whatIf: Array.from({ length: 4 }, () => ({ symbol: '', amount: '' })) };
const charts = {};
const REFRESH_MS = 15000;

// ---- helpers ----------------------------------------------------------------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ok = (v) => v != null && Number.isFinite(v);
const num = (v, d = 2) => (ok(v) ? new Intl.NumberFormat('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d }).format(v) : '—');
const signed = (v, d = 2) => (ok(v) ? `${v > 0 ? '+' : ''}${num(v, d)}` : '—');
const pct = (v) => (ok(v) ? `${signed(v)}%` : '—');
const tone = (v) => (!ok(v) || v === 0 ? '' : v > 0 ? 'up' : 'down');
const arrow = (v) => (!ok(v) || v === 0 ? '' : v > 0 ? '▲ ' : '▼ ');
const money = (v, ccy = 'INR') => (ok(v) ? new Intl.NumberFormat('en-IN', { style: 'currency', currency: ccy || 'INR', maximumFractionDigits: 2 }).format(v) : '—');
const bigMoney = (v, ccy) => (!ok(v) ? '—' : ccy === 'INR' || !ccy ? `₹${num(v / 1e7, 0)} Cr` : new Intl.NumberFormat('en', { style: 'currency', currency: ccy, notation: 'compact' }).format(v));
const day = (t) => (t ? new Date(t).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const clock = (t) => (t ? new Date(t).toLocaleTimeString('en-IN', { hour12: false }) : '—');
const stamp = (t) => (!t ? '—' : new Date(t).toDateString() === new Date().toDateString() ? clock(t) : `${day(t)} ${clock(t).slice(0, 5)}`);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const slug = (s) => s.toLowerCase().replace(/\s+/g, '-');
const chip = (rating) => `<span class="chip ${slug(rating || 'No data')}">${esc(rating || 'No data')}</span>`;
const td = (html, cls = '') => `<td class="${cls}">${html}</td>`;
const th = (label, cls = '') => `<th scope="col" class="${cls}">${label}</th>`;

async function api(path, { method = 'GET', body, csv } = {}) {
  const res = await fetch(path, { method, headers: body ? { 'Content-Type': csv ? 'text/csv' : 'application/json' } : {}, body: body && !csv ? JSON.stringify(body) : body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const STATUS = {
  realtime: ['LIVE', 'Real-time price'],
  delayed: ['DELAYED', 'Delayed price'],
  closed: ['CLOSED', 'Market closed. This is the last traded price.'],
  stale: ['STALE', 'Could not refresh. This is an old price.'],
};
function badge(q) {
  const status = S.offline ? 'stale' : q.status;
  const [label, title] = STATUS[status];
  return `<span class="badge ${status}" title="${title}">${label}${status === 'delayed' ? ` ${q.delayMinutes}m` : ''}</span>`;
}
// A value coloured by the signal the user's rules gave it.
function signalCell(stock, key, text) {
  const s = stock.signals?.find((x) => x.key === key)?.signal;
  const mark = s === 'bullish' ? ['up', '▲ ', 'Bullish by your rule'] : s === 'bearish' ? ['down', '▼ ', 'Bearish by your rule'] : ['', '', s === 'neutral' ? 'Neutral by your rule' : 'Not scored'];
  return `<td class="n ${mark[0]}" title="${mark[2]}">${text === '—' ? '' : mark[1]}${text}</td>`;
}
function chart(id, config) {
  charts[id]?.destroy();
  const el = document.getElementById(id);
  if (!el) return;
  if (!window.Chart) return void (el.parentElement.innerHTML = '<p class="muted">Charts need the Chart.js library, which could not be loaded. Check your internet connection.</p>');
  Chart.defaults.animation = false;
  Chart.defaults.color = css('--muted');
  Chart.defaults.borderColor = css('--line');
  Chart.defaults.font.family = css('--mono');
  Chart.defaults.font.size = 11;
  Chart.defaults.maintainAspectRatio = false;
  charts[id] = new Chart(el, config);
}
const line = (label, data, color, extra = {}) => ({ type: 'line', label, data, borderColor: color, backgroundColor: color, borderWidth: 1.5, pointRadius: 0, tension: 0, spanGaps: true, ...extra });
const lineOptions = (yTitle) => ({ interaction: { mode: 'index', intersect: false }, scales: { x: { ticks: { maxTicksLimit: 8, maxRotation: 0 } }, y: { title: { display: Boolean(yTitle), text: yTitle } } }, plugins: { legend: { labels: { boxWidth: 12 } } } });

// ---- data -------------------------------------------------------------------
async function loadLists() {
  const d = await api('/api/lists');
  S.lists = d.lists;
  S.symbols = d.symbols;
  if (S.list !== 'all' && !S.lists.some((l) => String(l.id) === String(S.list))) S.list = 'all';
  const group = (kind, label) => {
    const items = S.lists.filter((l) => l.kind === kind);
    return items.length ? `<optgroup label="${label}">${items.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('')}</optgroup>` : '';
  };
  $('#listSel').innerHTML = `<option value="all">All portfolios (combined)</option>${group('portfolio', 'Portfolios')}${group('watchlist', 'Watchlists')}`;
  $('#listSel').value = S.list;
}
const currentList = () => S.lists.find((l) => String(l.id) === String(S.list));

async function refresh() {
  try {
    const [view, alerts] = await Promise.all([api(`/api/view?list=${S.list}`), api('/api/alerts')]);
    Object.assign(S, { view, alerts, offline: null, lastOk: Date.now() });
  } catch (err) {
    S.offline = err.message;
  }
  renderFresh();
  if (S.tab === 'dashboard') renderDashboard();
  if (S.tab === 'alerts') renderAlerts();
  if (S.tab === 'options' && document.activeElement?.id !== 'optLots') renderOptions(); // keep Nifty and P&L live
}

function renderFresh() {
  const el = $('#fresh');
  el.classList.toggle('bad', Boolean(S.offline));
  el.textContent = S.offline
    ? `Not updating. Last good update: ${S.lastOk ? stamp(S.lastOk) : 'none yet'}`
    : `Updated ${clock(S.lastOk)} · ${S.view?.provider.label || ''} · refreshes every ${REFRESH_MS / 1000}s`;
  const banner = $('#banner');
  banner.hidden = !S.offline;
  banner.textContent = S.offline ? `Could not refresh: ${S.offline}. Prices below are old and marked STALE.` : '';
  const n = S.alerts?.unread || 0;
  $('#alertCount').hidden = !n;
  $('#alertCount').textContent = n;
}

// ---- dashboard --------------------------------------------------------------
const stockCell = (r) => td(`<button type="button" class="link" data-detail="${esc(r.symbol)}">${esc(r.symbol)}</button><small>${esc(r.name || r.stock?.quote?.name || '')}</small>`);
const range = (lo, hi) => (ok(lo) && ok(hi) ? `${num(lo)} – ${num(hi)}` : '—');

const COLS = {
  market: {
    head: ['Stock', ['Price', 'n'], ['Change', 'n'], ['Change %', 'n'], ['Day low – high', 'n'], ['52-week low – high', 'n'], ['Volume', 'n'], ['Market cap', 'n'], 'Price time'],
    row: (r, s, q) => [
      td(`${num(q.price)} ${badge(q)}`, 'n'),
      td(arrow(q.change) + signed(q.change), `n ${tone(q.change)}`),
      td(pct(q.changePct), `n ${tone(q.changePct)}`),
      td(range(q.dayLow, q.dayHigh), 'n'),
      td(range(q.low52, q.high52), 'n'),
      td(num(q.volume, 0), 'n'),
      td(bigMoney(s.fundamental.marketCap, q.currency), 'n'),
      td(stamp(q.time)),
    ],
  },
  positions: {
    head: ['Stock', ['Qty', 'n'], ['Avg price', 'n'], ['Price', 'n'], ['Invested', 'n'], ['Value', 'n'], ['Profit / loss', 'n'], ['Return', 'n'], ['Day P/L', 'n'], ['Allocation', 'n']],
    row: (r, s, q) => [
      td(num(r.qty, r.qty % 1 ? 2 : 0), 'n'), td(num(r.avgPrice), 'n'), td(`${num(q.price)} ${badge(q)}`, 'n'),
      td(num(r.invested), 'n'), td(num(r.value), 'n'),
      td(arrow(r.pnl) + signed(r.pnl), `n ${tone(r.pnl)}`), td(pct(r.pnlPct), `n ${tone(r.pnlPct)}`),
      td(signed(r.dayPnl), `n ${tone(r.dayPnl)}`), td(ok(r.allocationPct) ? `${num(r.allocationPct, 1)}%` : '—', 'n'),
    ],
  },
  signals: {
    head: ['Stock', ['Price', 'n'], ['vs 50 DMA', 'n'], ['vs 200 DMA', 'n'], ['50 vs 200 DMA', 'n'], 'Cross', ['P/E', 'n'], ['PEG', 'n'], ['EV/EBITDA', 'n'], ['Revenue growth', 'n'], ['Profit growth', 'n'], ['Score', 'n'], 'Rating'],
    row: (r, s, q) => [
      td(num(q.price), 'n'),
      signalCell(s, 'price_vs_dma50', pct(s.technical.dev50)),
      signalCell(s, 'price_vs_dma200', pct(s.technical.dev200)),
      signalCell(s, 'dma50_vs_dma200', pct(s.technical.spread)),
      td(crossText(s.technical.cross)),
      signalCell(s, 'pe', num(s.fundamental.pe, 1)),
      signalCell(s, 'peg', num(s.fundamental.peg)),
      signalCell(s, 'ev_ebitda', num(s.fundamental.evEbitda, 1)),
      td(pct(s.fundamental.revenueGrowth), `n ${tone(s.fundamental.revenueGrowth)}`),
      td(pct(s.fundamental.profitGrowth), `n ${tone(s.fundamental.profitGrowth)}`),
      td(signed(s.score), 'n'),
      td(chip(s.rating)),
    ],
  },
};
function crossText(c) {
  return c ? `<span class="${c.type === 'golden' ? 'up' : 'down'}">${c.type === 'golden' ? 'Golden Cross' : 'Death Cross'}</span> <span class="muted">${day(c.at)}</span>` : '<span class="muted">none recently</span>';
}

// Slower to work out than prices, so it is refreshed every 5 minutes or when the view changes.
async function loadAttention() {
  if (S.attKey === S.list && Date.now() - S.attAt < 5 * 60e3) return;
  Object.assign(S, { attKey: S.list, attAt: Date.now() });
  const list = S.list, el = $('#attention');
  try {
    const { items } = await api(`/api/attention?list=${list}`);
    if (list !== S.list) return;
    const mark = { 1: ['avoid', 'LIMIT'], 2: ['watch', 'RULES'], 3: ['hold', 'NEW'] };
    el.innerHTML = `<div class="panel"><div class="panelhead"><h2>What needs a look (${items.length})</h2></div>
      ${items.length ? `<div class="scroll"><table><tbody>${items.map((i) => `<tr>${td(`<span class="chip ${mark[i.level][0]}">${mark[i.level][1]}</span>`)}${td(i.symbol ? `<button type="button" class="link" data-detail="${esc(i.symbol)}">${esc(i.name)}</button>` : esc(i.name), 'wrap')}${td(esc(i.text), 'wrap')}${td(`<button type="button" data-act="goTab" data-to="${i.tab}">Open</button>`)}</tr>`).join('')}</tbody></table></div>` : '<p class="up">Nothing is past your limits, and there are no new alerts today.</p>'}
      <p class="muted">Limits and rules come from Settings. This shows what is not met, not what to buy or sell.</p></div>`;
  } catch (err) { S.attKey = null; el.innerHTML = `<div class="panel error">Could not work out what needs a look: ${esc(err.message)}</div>`; }
}
function renderDashboard() {
  loadAttention();
  const v = S.view;
  if (!v) return void ($('#stockTable').innerHTML = `<tbody><tr><td>${S.offline ? 'No data yet.' : 'Loading…'}</td></tr></tbody>`);
  const t = v.totals;
  const list = currentList();
  const ccys = [...new Set(v.rows.map((r) => r.stock.quote?.currency).filter(Boolean))];
  const ccy = ccys[0] || 'INR';
  const mover = (m) => (m ? `${esc(m.symbol)} <i class="${tone(m.pnlPct)}">${pct(m.pnlPct)}</i>` : '—');
  const kpi = (label, value, sub = '') => `<div class="kpi"><span>${label}</span><b>${value}</b>${sub}</div>`;
  $('#kpis').innerHTML = t.positions
    ? kpi('Current value', money(t.value, ccy)) +
      kpi('Invested', money(t.invested, ccy)) +
      kpi('Total profit / loss', `<span class="${tone(t.pnl)}">${arrow(t.pnl)}${money(t.pnl, ccy)}</span>`) +
      kpi('Return', `<span class="${tone(t.pnlPct)}">${pct(t.pnlPct)}</span>`) +
      kpi("Today's change", `<span class="${tone(t.dayPnl)}">${money(t.dayPnl, ccy)}</span>`) +
      kpi('Best performer', mover(t.best)) +
      kpi('Worst performer', mover(t.worst)) +
      (ccys.length > 1 ? `<div class="kpi"><span>Note</span><i class="down">This view mixes ${esc(ccys.join(' and '))}. Totals add the raw numbers without converting currency.</i></div>` : '') +
      (t.unpriced.length ? `<div class="kpi"><span>Note</span><i class="down">No price for ${esc(t.unpriced.join(', '))}. Left out of the totals.</i></div>` : '')
    : '';

  $('#tableTitle').textContent = list ? list.name : 'All portfolios';
  document.querySelectorAll('[data-cols]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.cols === S.cols));
  const cols = COLS[S.cols];
  const head = `<thead><tr>${cols.head.map((h) => (Array.isArray(h) ? th(h[0], h[1]) : th(h))).join('')}</tr></thead>`;
  const body = v.rows.length
    ? v.rows.map((r) => (r.stock.error ? `<tr>${stockCell(r)}<td class="error wrap" colspan="${cols.head.length - 1}">No market data: ${esc(r.stock.error)}</td></tr>` : `<tr>${stockCell(r)}${cols.row(r, r.stock, r.stock.quote).join('')}</tr>`)).join('')
    : `<tr><td class="wrap" colspan="${cols.head.length}">Nothing here yet. Use the search box at the top to find a stock and add it.</td></tr>`;
  $('#stockTable').innerHTML = `${head}<tbody>${body}</tbody>`;

  const held = v.rows.filter((r) => r.value > 0);
  const key = JSON.stringify([held.map((r) => [r.symbol, Math.round(r.allocationPct * 10)]), document.documentElement.dataset.theme]);
  $('#allocNote').textContent = held.length ? '' : 'Add holdings with a quantity to see how your money is split.';
  if (key !== S.allocKey || !charts.allocChart) {
    S.allocKey = key;
    const palette = ['#f5a524', '#5fb3ff', '#3ddc84', '#c084fc', '#ff6b6b', '#2dd4bf', '#f472b6', '#a3a3a3', '#fde047', '#60a5fa'];
    chart('allocChart', {
      type: 'doughnut',
      data: { labels: held.map((r) => r.symbol), datasets: [{ data: held.map((r) => r.allocationPct), backgroundColor: held.map((_, i) => palette[i % palette.length]), borderColor: css('--panel'), borderWidth: 2 }] },
      options: { plugins: { legend: { position: 'bottom', labels: { boxWidth: 10 } }, tooltip: { callbacks: { label: (c) => ` ${c.label}: ${num(c.parsed, 1)}%` } } } },
    });
  }
}

// ---- stock detail -----------------------------------------------------------
const cond = (c, unit) => `${c.op} ${num(c.value, 2)}${unit === '%' ? '%' : ''}`;
async function openDetail(symbol) {
  const dlg = $('#detailDlg');
  $('#detail').innerHTML = `<p>Loading ${esc(symbol)}…</p>`;
  if (!dlg.open) dlg.showModal();
  try {
    const [stocks, hist] = await Promise.all([api(`/api/stocks?symbols=${encodeURIComponent(symbol)}`), api(`/api/history?symbol=${encodeURIComponent(symbol)}`)]);
    const s = stocks[symbol];
    if (!s || s.error) throw new Error(s?.error || 'No data');
    const q = s.quote, t = s.technical, f = s.fundamental;
    const unit = (x) => (x.unit === '%' ? pct(x.value) : num(x.value));
    const totalWeight = s.signals.filter((x) => x.signal !== 'no data').reduce((a, x) => a + x.weight, 0);
    $('#detail').innerHTML = `
      <div class="dhead">
        <div><h2>${esc(symbol)} · ${esc(q.name)}</h2><span class="muted">${esc(q.exchange || '')} · ${esc(q.currency || '')}</span></div>
        <div><span class="px">${num(q.price)}</span> <span class="${tone(q.change)}">${arrow(q.change)}${signed(q.change)} (${pct(q.changePct)})</span> ${badge(q)} ${chip(s.rating)}</div>
        <button type="button" class="ghost" data-act="closeDetail">Close</button>
      </div>
      <p class="muted">Price time ${stamp(q.time)} · fetched ${stamp(q.fetchedAt)}${q.error ? ` · <span class="error">last refresh failed: ${esc(q.error)}</span>` : ''}</p>
      <div class="row"><div class="seg" role="group" aria-label="Chart range">${[['6M', 126], ['1Y', 252], ['2Y', 504], ['5Y', 1300]].map(([l, n]) => `<button type="button" data-range="${n}">${l}</button>`).join('')}</div></div>
      <div class="chartbox"><canvas id="priceChart" aria-label="Price with 50 and 200 day moving averages"></canvas></div>
      <h3>How this rating was worked out</h3>
      <div class="scroll"><table><thead><tr>${th('Indicator')}${th('Value', 'n')}${th('Bullish when')}${th('Bearish when')}${th('Signal')}${th('Weight', 'n')}${th('Points', 'n')}</tr></thead><tbody>
        ${s.signals.map((x) => `<tr>${td(esc(x.label))}${td(x.value == null ? '—' : unit(x), 'n')}${td(cond(x.bullish, x.unit))}${td(cond(x.bearish, x.unit))}${td(x.signal === 'bullish' ? '▲ bullish' : x.signal === 'bearish' ? '▼ bearish' : x.signal, x.signal === 'bullish' ? 'up' : x.signal === 'bearish' ? 'down' : 'muted')}${td(num(x.weight, 1), 'n')}${td(x.signal === 'no data' ? '—' : signed(x.points * x.weight, 1), 'n')}</tr>`).join('')}
      </tbody></table></div>
      <p class="muted">Score = total points ÷ total weight of indicators with data = ${signed(s.signals.reduce((a, x) => a + x.points * x.weight, 0), 1)} ÷ ${num(totalWeight, 1)} = <b>${signed(s.score)}</b> → <b>${esc(s.rating)}</b>. A loss-making company (zero or negative ratio) always counts as bearish. Change the rules under Settings.</p>
      <div class="grid2">
        <div><h3>Technicals</h3><dl>
          <dt>50 DMA</dt><dd>${num(t.dma50)}</dd><dt>200 DMA</dt><dd>${num(t.dma200)}</dd>
          <dt>Price vs 50 DMA</dt><dd class="${tone(t.dev50)}">${pct(t.dev50)}</dd>
          <dt>Price vs 200 DMA</dt><dd class="${tone(t.dev200)}">${pct(t.dev200)}</dd>
          <dt>50 DMA vs 200 DMA</dt><dd class="${tone(t.spread)}">${pct(t.spread)}</dd>
          <dt>Latest cross</dt><dd>${t.error ? esc(t.error) : crossText(t.cross)}</dd>
          <dt>Daily closes up to</dt><dd>${day(t.asOf)}</dd>
        </dl></div>
        <div><h3>Fundamentals</h3>${f.error ? `<p class="error">Not available: ${esc(f.error)}</p>` : `<dl>
          <dt>P/E${f.peAsOf ? ` (as of ${day(f.peAsOf)})` : ''}</dt><dd>${num(f.pe, 1)}</dd>
          <dt>PEG (P/E ÷ EPS growth %)</dt><dd>${num(f.peg)}</dd>
          <dt>EV/EBITDA (${day(f.evEbitdaAsOf)})</dt><dd>${num(f.evEbitda, 1)}</dd>
          <dt>Market cap (${day(f.marketCapAsOf)})</dt><dd>${bigMoney(f.marketCap, q.currency)}</dd>
          <dt>EPS, trailing (price ÷ P/E)</dt><dd>${num(f.eps)}</dd>
          <dt>EPS growth, last year</dt><dd class="${tone(f.epsGrowth)}">${pct(f.epsGrowth)}</dd>
          <dt>Revenue growth, last year</dt><dd class="${tone(f.revenueGrowth)}">${pct(f.revenueGrowth)}</dd>
          <dt>Profit growth, last year</dt><dd class="${tone(f.profitGrowth)}">${pct(f.profitGrowth)}</dd>
        </dl>${f.stale ? '<p class="error">Fundamentals could not be refreshed. These are the last values fetched.</p>' : ''}`}</div>
      </div>`;
    const draw = (n) => {
      const pts = hist.slice(-n);
      document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', Number(b.dataset.range) === n));
      chart('priceChart', { type: 'line', data: { labels: pts.map((p) => day(p.t)), datasets: [line('Close', pts.map((p) => p.c), css('--text')), line('50 DMA', pts.map((p) => p.dma50), css('--accent')), line('200 DMA', pts.map((p) => p.dma200), css('--info'))] }, options: lineOptions() });
    };
    $('#detail').onclick = (e) => { if (e.target.dataset.range) draw(Number(e.target.dataset.range)); };
    draw(252);
  } catch (err) {
    $('#detail').innerHTML = `<p class="error">Could not load ${esc(symbol)}: ${esc(err.message)}</p><button type="button" data-act="closeDetail">Close</button>`;
  }
}

// ---- portfolios -------------------------------------------------------------
async function renderManage() {
  const el = $('#tab-manage');
  const list = currentList();
  let rows = [];
  if (list) {
    try { rows = (await api(`/api/view?list=${list.id}`)).rows; } catch (err) { return void (el.innerHTML = `<div class="panel error">Could not load holdings: ${esc(err.message)}</div>`); }
  }
  const editable = list?.kind === 'portfolio';
  el.innerHTML = `
    <div class="panel">
      <h2>Portfolios and watchlists</h2>
      <div class="scroll"><table><thead><tr>${th('Name')}${th('Type')}${th('Stocks', 'n')}${th('')}</tr></thead><tbody>
        ${S.lists.map((l) => `<tr>${td(esc(l.name))}${td(l.kind)}${td(l.count, 'n')}<td><button type="button" data-act="openList" data-id="${l.id}">Open</button> <button type="button" data-act="renameList" data-id="${l.id}">Rename</button> <button type="button" class="danger" data-act="deleteList" data-id="${l.id}">Delete</button></td></tr>`).join('')}
      </tbody></table></div>
      <form id="newList" class="row">
        <input name="name" placeholder="New name, e.g. Long term" aria-label="New portfolio or watchlist name" required maxlength="80">
        <select name="kind" aria-label="Type"><option value="portfolio">Portfolio</option><option value="watchlist">Watchlist</option></select>
        <button type="submit" class="primary">Create</button>
      </form>
      <div class="row">
        <a class="btn" href="/api/export.csv?list=${S.list}" download>Export ${list ? esc(list.name) : 'everything'} as CSV</a>
        <label>Import CSV <input id="importFile" type="file" accept=".csv,text/csv"></label>
      </div>
      <p class="muted">CSV opens in Excel. Columns: list, kind, symbol, name, sector, quantity, avg_price. Only symbol is required. Rows without a list go into the portfolio selected under View. Importing a stock that is already in a list overwrites its quantity and price.</p>
      <p id="manageMsg" role="status"></p>
    </div>
    <div class="panel">
      <h2>${list ? `Holdings in ${esc(list.name)}` : 'Holdings'}</h2>
      ${!list ? '<p>Pick one portfolio or watchlist (Open, or the View menu at the top) to edit what is in it.</p>' : `
      <div class="scroll"><table><thead><tr>${th('Stock')}${th('Sector')}${editable ? th('Quantity', 'n') + th('Avg buy price', 'n') + th('Invested', 'n') + th('Value', 'n') + th('Profit / loss', 'n') : th('Price', 'n')}${th('')}</tr></thead><tbody>
        ${rows.length ? rows.map((r) => `<tr>${stockCell(r)}${td(esc(r.sector || '—'))}${editable
          ? `${td(`<input type="number" min="0" step="any" value="${r.qty}" data-item="${r.id}" data-field="qty" aria-label="Quantity of ${esc(r.symbol)}">`, 'n')}${td(`<input type="number" min="0" step="any" value="${r.avgPrice}" data-item="${r.id}" data-field="avgPrice" aria-label="Average buy price of ${esc(r.symbol)}">`, 'n')}${td(num(r.invested), 'n')}${td(num(r.value), 'n')}${td(`${signed(r.pnl)} (${pct(r.pnlPct)})`, `n ${tone(r.pnl)}`)}`
          : td(num(r.stock.quote?.price), 'n')}<td><button type="button" class="danger" data-act="removeItem" data-id="${r.id}" data-name="${esc(r.symbol)}">Remove</button></td></tr>`).join('') : `<tr><td class="wrap" colspan="8">Empty. Use the search box at the top to add a stock.</td></tr>`}
      </tbody></table></div>
      ${editable ? '<p class="muted">Edit a quantity or price and press Tab or Enter to save.</p>' : ''}`}
    </div>`;
}
const manageMsg = (text, bad = false) => { const el = $('#manageMsg'); if (el) { el.textContent = text; el.className = bad ? 'error' : 'up'; } };
async function afterChange(message) {
  await loadLists();
  await refresh();
  if (S.tab === 'manage') await renderManage();
  if (message) manageMsg(message);
}

// ---- add stock --------------------------------------------------------------
let searchTimer;
function onSearch(e) {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  const box = $('#results');
  if (q.length < 2) return void (box.hidden = true);
  searchTimer = setTimeout(async () => {
    try {
      const found = await api(`/api/search?q=${encodeURIComponent(q)}`);
      S.found = found;
      box.innerHTML = found.length ? found.map((r, i) => `<li><button type="button" data-pick="${i}"><span><b>${esc(r.symbol)}</b> ${esc(r.name)}</span><span class="muted">${esc(r.exchange || '')}</span></button></li>`).join('') : '<li class="none">No stocks found. Try the company name, or a symbol like TCS.NS (NSE) or 532540.BO (BSE).</li>';
    } catch (err) {
      box.innerHTML = `<li class="none error">Search failed: ${esc(err.message)}</li>`;
    }
    box.hidden = false;
  }, 300);
}
function openAdd(stock) {
  S.pending = stock;
  $('#results').hidden = true;
  const f = $('#addForm');
  $('#addTitle').textContent = `Add ${stock.symbol} · ${stock.name}`;
  f.list.innerHTML = S.lists.map((l) => `<option value="${l.id}">${esc(l.name)} (${l.kind})</option>`).join('');
  if (currentList()) f.list.value = S.list;
  f.qty.value = 0;
  f.avgPrice.value = 0;
  $('#addError').hidden = true;
  $('#addDlg').showModal();
}
async function submitAdd(e) {
  e.preventDefault();
  const f = e.target;
  try {
    await api(`/api/lists/${f.list.value}/items`, { method: 'POST', body: { symbol: S.pending.symbol, name: S.pending.name, sector: S.pending.sector, qty: f.qty.value, avgPrice: f.avgPrice.value } });
    $('#addDlg').close();
    $('#search').value = '';
    await afterChange(`Added ${S.pending.symbol}.`);
  } catch (err) {
    $('#addError').textContent = err.message;
    $('#addError').hidden = false;
  }
}

// ---- compare ----------------------------------------------------------------
async function renderCompare() {
  const el = $('#tab-compare');
  const known = [...new Set([...S.symbols.map((s) => s.symbol), ...S.compare])];
  let error = '';
  if (S.compare.size) {
    try { S.compareData = await api(`/api/stocks?symbols=${encodeURIComponent([...S.compare].join(','))}`); } catch (err) { error = err.message; }
  }
  const picked = [...S.compare].map((sym) => S.compareData[sym]).filter(Boolean);
  const cell = (s, fn) => (s.error ? td('—', 'n') : fn(s));
  const rowsDef = [
    ['Price', (s) => td(`${num(s.quote.price)} ${badge(s.quote)}`, 'n')],
    ['Change today', (s) => td(pct(s.quote.changePct), `n ${tone(s.quote.changePct)}`)],
    ['50 DMA', (s) => td(num(s.technical.dma50), 'n')],
    ['200 DMA', (s) => td(num(s.technical.dma200), 'n')],
    ['Price vs 50 DMA', (s) => signalCell(s, 'price_vs_dma50', pct(s.technical.dev50))],
    ['Price vs 200 DMA', (s) => signalCell(s, 'price_vs_dma200', pct(s.technical.dev200))],
    ['50 DMA vs 200 DMA', (s) => signalCell(s, 'dma50_vs_dma200', pct(s.technical.spread))],
    ['P/E', (s) => signalCell(s, 'pe', num(s.fundamental.pe, 1))],
    ['PEG', (s) => signalCell(s, 'peg', num(s.fundamental.peg))],
    ['EV/EBITDA', (s) => signalCell(s, 'ev_ebitda', num(s.fundamental.evEbitda, 1))],
    ['Market cap', (s) => td(bigMoney(s.fundamental.marketCap, s.quote.currency), 'n')],
    ['Revenue growth', (s) => td(pct(s.fundamental.revenueGrowth), `n ${tone(s.fundamental.revenueGrowth)}`)],
    ['Profit growth', (s) => td(pct(s.fundamental.profitGrowth), `n ${tone(s.fundamental.profitGrowth)}`)],
    ['Score', (s) => td(signed(s.score), 'n')],
    ['Rating', (s) => td(chip(s.rating), 'n')],
  ];
  el.innerHTML = `
    <div class="panel">
      <h2>Compare stocks side by side</h2>
      <div class="chips">${known.map((sym) => `<label><input type="checkbox" data-compare="${esc(sym)}" ${S.compare.has(sym) ? 'checked' : ''}> ${esc(sym)}</label>`).join('') || '<span class="muted">Add stocks to a portfolio or watchlist, or type a symbol below.</span>'}</div>
      <form id="compareAdd" class="row"><input name="symbol" placeholder="Other symbol, e.g. TCS.NS" aria-label="Another symbol to compare" required maxlength="25"><button type="submit">Add to comparison</button></form>
      ${error ? `<p class="error">${esc(error)}</p>` : ''}
      ${picked.length ? `<div class="scroll"><table><thead><tr>${th('')}${picked.map((s) => th(`${esc(s.symbol)}<small>${esc(s.quote?.name || s.error || '')}</small>`, 'n')).join('')}</tr></thead><tbody>
        ${rowsDef.map(([label, fn]) => `<tr><th scope="row">${label}</th>${picked.map((s) => cell(s, fn)).join('')}</tr>`).join('')}
      </tbody></table></div><p class="muted">▲ and ▼ mark values your rules count as bullish or bearish.</p>` : '<p>Tick two or more stocks to compare them.</p>'}
    </div>`;
}

// ---- backtest ---------------------------------------------------------------
function renderBacktest() {
  const b = S.cfg.backtest;
  $('#tab-backtest').innerHTML = `
    <div class="panel">
      <h2>Backtest your signals on past prices</h2>
      <form id="btForm" class="row">
        <label>Stock <input name="symbol" list="btSymbols" placeholder="e.g. RELIANCE.NS" required maxlength="25" value="${esc(S.btSymbol || S.symbols[0]?.symbol || '')}"></label>
        <datalist id="btSymbols">${S.symbols.map((s) => `<option value="${esc(s.symbol)}">${esc(s.name || '')}</option>`).join('')}</datalist>
        <label>Buy when score reaches <input name="entry" type="number" step="any" min="-1" max="1" value="${b.entryScore}"></label>
        <label>Sell when score drops below <input name="exit" type="number" step="any" min="-1" max="1" value="${b.exitScore}"></label>
        <button type="submit" class="primary">Run backtest</button>
      </form>
      <p class="muted">Uses the indicators, thresholds and weights from Settings. The score is worked out at each day's close and acted on from the next day. Compared with simply buying and holding over the same period.</p>
      <div id="btOut"></div>
    </div>`;
}
async function runBacktest(e) {
  e.preventDefault();
  const f = e.target, out = $('#btOut');
  S.btSymbol = f.symbol.value.trim().toUpperCase();
  out.innerHTML = '<p>Running…</p>';
  try {
    const r = await api(`/api/backtest?symbol=${encodeURIComponent(S.btSymbol)}&entry=${encodeURIComponent(f.entry.value)}&exit=${encodeURIComponent(f.exit.value)}`);
    const kpi = (label, a, b, good) => `<div class="kpi"><span>${label}</span><b class="${good ?? ''}">${a}</b><i class="muted">Buy and hold: ${b}</i></div>`;
    out.innerHTML = `
      <p>${esc(r.symbol)} · ${day(r.from)} to ${day(r.to)}</p>
      <div class="kpis">
        ${kpi('Total return', pct(r.strategy.returnPct), pct(r.buyHold.returnPct), tone(r.strategy.returnPct))}
        ${kpi('Yearly return (CAGR)', pct(r.strategy.cagrPct), pct(r.buyHold.cagrPct), tone(r.strategy.cagrPct))}
        ${kpi('Worst drop from a peak', `-${num(r.strategy.maxDrawdownPct)}%`, `-${num(r.buyHold.maxDrawdownPct)}%`)}
        <div class="kpi"><span>Trades</span><b>${r.trades.length}</b><i class="muted">Winning: ${r.winRatePct == null ? '—' : `${num(r.winRatePct, 0)}% of closed trades`}</i></div>
        <div class="kpi"><span>Time invested</span><b>${num(r.timeInMarketPct, 0)}%</b><i class="muted">of trading days</i></div>
      </div>
      <div class="chartbox"><canvas id="btChart" aria-label="Strategy versus buy and hold"></canvas></div>
      <h3>Trades</h3>
      <div class="scroll"><table><thead><tr>${th('Bought')}${th('Price', 'n')}${th('Sold')}${th('Price', 'n')}${th('Return', 'n')}</tr></thead><tbody>
        ${r.trades.length ? r.trades.map((t) => `<tr>${td(day(t.entryAt))}${td(num(t.entryPrice), 'n')}${td(t.open ? 'still held' : day(t.exitAt))}${td(num(t.exitPrice), 'n')}${td(pct(t.returnPct), `n ${tone(t.returnPct)}`)}</tr>`).join('') : '<tr><td colspan="5">The score never reached your buy level in this period.</td></tr>'}
      </tbody></table></div>
      <p class="muted">Limits: no brokerage, taxes, slippage or dividends. Past valuation data is thin: P/E and EV/EBITDA are known for only about the last two years, and PEG needs P/E. On days with no data for an indicator, it is left out of the score. Past results do not predict future returns.</p>`;
    chart('btChart', { type: 'line', data: { labels: r.curve.map((p) => day(p.t)), datasets: [line('Your signals', r.curve.map((p) => (p.strategy - 1) * 100), css('--accent')), line('Buy and hold', r.curve.map((p) => (p.buyHold - 1) * 100), css('--info'))] }, options: lineOptions('Return %') });
  } catch (err) {
    out.innerHTML = `<p class="error">${esc(err.message)}</p>`;
  }
}

// ---- risk -------------------------------------------------------------------
async function renderRisk() {
  const el = $('#tab-risk');
  el.innerHTML = '<div class="panel">Working out risk…</div>';
  try {
    const r = await api(`/api/risk?list=${S.list}`);
    if (r.empty) return void (el.innerHTML = '<div class="panel"><h2>Risk</h2><p>No holdings with a quantity in this view. Risk needs positions.</p></div>');
    const lim = S.cfg.risk;
    const bars = (items, label, limit) => `<div class="bars">${items.map((x) => `<span>${esc(x[label])}</span><div class="bar ${x.weightPct > limit ? 'over' : ''}"><i style="width:${Math.min(100, x.weightPct)}%"></i></div><span>${num(x.weightPct, 1)}%</span>`).join('')}</div>`;
    el.innerHTML = `
      <div class="kpis">
        <div class="kpi"><span>Volatility (yearly)</span><b>${ok(r.volatilityPct) ? `${num(r.volatilityPct, 1)}%` : '—'}</b><i class="muted">from ${r.days} trading days</i></div>
        <div class="kpi"><span>Worst drop from a peak</span><b>${ok(r.maxDrawdownPct) ? `-${num(r.maxDrawdownPct, 1)}%` : '—'}</b><i class="muted">today's mix, past year</i></div>
        <div class="kpi"><span>Effective holdings</span><b>${num(r.effectiveHoldings, 1)}</b><i class="muted">of ${r.stocks.length} stocks</i></div>
        <div class="kpi"><span>Largest stock</span><b>${num(r.stocks[0].weightPct, 1)}%</b><i class="muted">${esc(r.stocks[0].symbol)}</i></div>
        <div class="kpi"><span>Largest sector</span><b>${num(r.sectors[0].weightPct, 1)}%</b><i class="muted">${esc(r.sectors[0].sector)}</i></div>
      </div>
      <div class="panel"><h2>Concentration warnings</h2>${r.flags.length ? `<ul class="flags">${r.flags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : `<p class="up">Nothing above your limits (${lim.maxStockPct}% per stock, ${lim.maxSectorPct}% per sector).</p>`}<p class="muted">Limits are set under Settings.</p></div>
      <div class="grid2">
        <div class="panel"><h2>Sector exposure</h2>${bars(r.sectors, 'sector', lim.maxSectorPct)}</div>
        <div class="panel"><h2>Stock exposure</h2>${bars(r.stocks, 'symbol', lim.maxStockPct)}</div>
      </div>
      <div class="panel"><h2>Each stock, past year</h2><div class="scroll"><table><thead><tr>${th('Stock')}${th('Sector')}${th('Weight', 'n')}${th('Volatility (yearly)', 'n')}${th('Worst drop', 'n')}</tr></thead><tbody>
        ${r.stocks.map((s) => `<tr>${td(esc(s.symbol))}${td(esc(s.sector))}${td(`${num(s.weightPct, 1)}%`, 'n')}${td(ok(s.volatilityPct) ? `${num(s.volatilityPct, 1)}%` : '—', 'n')}${td(ok(s.maxDrawdownPct) ? `-${num(s.maxDrawdownPct, 1)}%` : '—', 'n')}</tr>`).join('')}
      </tbody></table></div>
      <p class="muted">Effective holdings counts how many equal-sized positions your portfolio behaves like. Portfolio volatility and drawdown apply today's weights to the past year of daily prices.${r.missingHistory.length ? ` No price history for ${esc(r.missingHistory.join(', '))}, so they are left out of those two numbers.` : ''}</p></div>`;
  } catch (err) {
    el.innerHTML = `<div class="panel error">Could not work out risk: ${esc(err.message)}</div>`;
  }
}

// ---- strategy ---------------------------------------------------------------
async function renderStrategy() {
  const el = $('#tab-strategy');
  el.innerHTML = '<div class="panel">Checking each holding against your rules…</div>';
  try {
    const { rows, limits } = await api(`/api/strategy?list=${S.list}`);
    if (!rows.length) return void (el.innerHTML = '<div class="panel"><h2>Strategy</h2><p>No holdings with a quantity in this view.</p></div>');
    const lenses = rows[0].checks.map((c) => c.lens);
    const exitRules = [...new Set(rows.flatMap((r) => r.exits.map((e) => e.rule)))];
    const mark = { met: ['up', '✓ '], broken: ['down', '✗ '], na: ['muted', '— '] };
    const cell = (c) => td(`<span class="${mark[c.status][0]}">${mark[c.status][1]}${esc(c.text)}</span>`, 'wrap');
    const tally = lenses.map((l, i) => { const cs = rows.map((r) => r.checks[i]); return `<div class="kpi"><span>${esc(l)}</span><b>${cs.filter((c) => c.status === 'met').length} of ${cs.filter((c) => c.status !== 'na').length}</b><i class="muted">holdings meet it</i></div>`; }).join('');
    el.innerHTML = `
      <div class="kpis">${tally}</div>
      <div class="panel">
        <div class="panelhead"><h2>Each holding against each strategy</h2><span class="muted">most broken rules first</span></div>
        <div class="scroll"><table><thead><tr>${th('Stock')}${th('Rules met', 'n')}${lenses.map((l) => th(esc(l))).join('')}</tr></thead><tbody>
          ${rows.map((r) => `<tr>${stockCell(r)}${td(`${r.met} of ${r.met + r.broken}`, `n ${r.broken > r.met ? 'down' : r.broken ? '' : 'up'}`)}${r.checks.map(cell).join('')}</tr>`).join('')}
        </tbody></table></div>
        <p class="muted">Trend = price above its 200 DMA and 50 DMA above 200 DMA. Momentum = the Scanner finds a setup. Signal rating = Hold or better by your signal rules. Loss limit = not down more than ${limits.stopLossPct}% from your average cost. Position size = between ${limits.minWeightPct}% and ${limits.maxStockPct}% of this view. Rules backtest = buying and selling this stock by your signal rules did better than holding it, over the price history available. Limits are set under Settings. These are your own rules applied to past prices, not predictions or advice.</p>
      </div>
      <div class="panel">
        <div class="panelhead"><h2>Exit levels</h2><span class="muted">a close below a level ends that rule</span></div>
        <div class="scroll"><table><thead><tr>${th('Stock')}${th('Price', 'n')}${th('Your return now', 'n')}${exitRules.map((x) => th(esc(x), 'n')).join('')}</tr></thead><tbody>
          ${rows.map((r) => `<tr>${stockCell(r)}${td(num(r.price), 'n')}${td(pct(r.pnlPct), `n ${tone(r.pnlPct)}`)}${exitRules.map((x) => { const e = r.exits.find((y) => y.rule === x); return e ? td(`${e.hit ? '<b class="down">BELOW</b> ' : ''}${num(e.level)}<small>${pct(e.awayPct)} from price · ${pct(e.pnlPct)} on your cost</small>`, 'n') : td('—', 'n'); }).join('')}</tr>`).join('')}
        </tbody></table></div>
        <p class="muted">Tightest to loosest: lowest close of the past 20 days, the 50 DMA, the 200 DMA, and your loss limit. Under each level: how far it is from today's price, and the return on your average cost if you sold exactly there. BELOW means the price is already under that level. Levels move every day with the price. They are rules applied to past prices; nothing here predicts future returns, and it is not advice.</p>
      </div>`;
  } catch (err) {
    el.innerHTML = `<div class="panel error">Could not check strategy: ${esc(err.message)}</div>`;
  }
}

// ---- research ---------------------------------------------------------------
async function renderResearch() {
  const el = $('#tab-research');
  el.innerHTML = '<div class="panel">Loading research…</div>';
  try {
    const { rows } = await api(`/api/research?list=${S.list}`);
    if (!rows.length) return void (el.innerHTML = '<div class="panel"><h2>Research</h2><p>No stocks in this view.</p></div>');
    const list = (items) => `<ul>${items.map((x) => `<li>${x}</li>`).join('')}</ul>`;
    const scen = (r) => {
      const s = r.note.scenario;
      if (!r.table) return '<p class="muted">No scenario table for this stock; see “Not verified” below for why.</p>';
      return `<div class="scroll"><table><thead><tr>${th(`${esc(s.year || '')} net profit`)}${r.table[0].cells.map((c) => th(`P/E ${num(c.pe, 0)}`, 'n')).join('')}</tr></thead><tbody>
        ${r.table.map((row) => `<tr>${td(`₹${num(row.profitCr, 0)} cr`)}${row.cells.map((c) => td(`${num(c.price, 0)} <small class="${tone(c.changePct)}">${pct(c.changePct)}${c.belowCost ? ' · below your cost' : ''}</small>`, 'n')).join('')}</tr>`).join('')}
      </tbody></table></div>
      <p class="muted">Implied price = net profit × P/E ÷ ${num(s.sharesCr)} crore shares; the % is the change from today's ${num(r.price)}. ${esc(s.basis || '')} These are assumptions, not forecasts.</p>`;
    };
    const card = (r) => {
      const n = r.note;
      if (!n) return `<details class="panel"><summary><b>${esc(r.symbol)}</b> ${esc(r.name || '')} <span class="muted">· no research note yet</span></summary></details>`;
      return `<details class="panel"><summary><b>${esc(r.symbol)}</b> ${esc(n.name || r.name || '')} <span class="muted">· ${num(r.price)}${ok(r.pnlPct) ? ` · your return ${pct(r.pnlPct)}` : ''} · researched ${esc(n.asOf || '')}</span></summary>
        <p>${esc(n.business || '')}</p>
        ${n.results?.rows?.length ? `<h3>${esc(n.results.period || 'Latest results')}</h3><div class="scroll"><table><thead><tr>${th('Item')}${th('Value', 'n')}${th('vs last year', 'n')}</tr></thead><tbody>${n.results.rows.map((x) => `<tr>${td(esc(x.item))}${td(esc(x.value), 'n')}${td(esc(x.change || '—'), 'n')}</tr>`).join('')}</tbody></table></div>` : ''}
        <h3>What stands out</h3>${list((n.points || []).map((p) => `<b>${esc(p.title)}:</b> ${esc(p.text)}`))}
        <h3>Scenario table</h3>${scen(r)}
        <h3>Not verified</h3>${list((n.unverified || []).map(esc))}
        <h3>Sources</h3>${list(n.sources.map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title || s.url)}</a>`))}
      </details>`;
    };
    el.innerHTML = `<div class="panel"><h2>Company research</h2><p class="muted">Notes gathered from public news and data sites on the date shown, with a scenario table that recalculates from today's price. Click a stock to open it. Figures were not checked against exchange filings, and sources sometimes disagree. This is information, not advice or a forecast.</p></div>${rows.map(card).join('')}`;
  } catch (err) {
    el.innerHTML = `<div class="panel error">Could not load research: ${esc(err.message)}</div>`;
  }
}

// ---- trends -----------------------------------------------------------------
async function renderTrends() {
  const el = $('#tab-trends');
  el.innerHTML = '<div class="panel">Ranking the market… the first load fetches about 80 price histories and can take half a minute.</div>';
  try {
    const t = await api(`/api/trends?horizon=${S.horizon}`);
    const span = t.months === 6 ? '6 months' : '1 year';
    const s = t.summary;
    const seg = `<div class="seg" role="group" aria-label="Horizon">${[[6, '6 months'], [12, '1 year']].map(([m, label]) => `<button type="button" data-horizon="${m}" aria-pressed="${t.months === m}">${label}</button>`).join('')}</div>`;
    const kpis = s ? `
      <div class="kpis">
        <div class="kpi"><span>Top ${t.top}, next ${span}</span><b class="${tone(s.avgTopPct)}">${pct(s.avgTopPct)}</b><i class="muted">average of ${s.count} past periods</i></div>
        <div class="kpi"><span>All ranked stocks</span><b class="${tone(s.avgAllPct)}">${pct(s.avgAllPct)}</b><i class="muted">same periods</i></div>
        <div class="kpi"><span>Top ${t.top} did better</span><b>${s.beat} of ${s.count}</b><i class="muted">periods</i></div>
        <div class="kpi"><span>Top ${t.top} lost money</span><b>${s.lost} of ${s.count}</b><i class="muted">periods</i></div>
        <div class="kpi"><span>Worst period</span><b class="${tone(s.worstTopPct)}">${pct(s.worstTopPct)}</b><i class="muted">top ${t.top}</i></div>
      </div>` : '<div class="panel">Not enough price history to test this rule on past periods.</div>';
    const row = (r, i) => `<tr>${td(i + 1, 'n')}${td(`<button type="button" class="link" data-detail="${esc(r.symbol)}">${esc(r.symbol)}</button><small>${esc(r.name || '')}${r.held ? ' · you hold this' : r.tracked ? ' · on your watchlist' : ''}</small>`)}${td(pct(r.retPct), `n ${tone(r.retPct)}`)}${td(num(r.price), 'n')}${td(esc(r.setup || '—'))}${td(pct(r.fromHighPct), 'n')}</tr>`;
    el.innerHTML = `
      <div class="panel"><div class="panelhead"><h2>Market trends</h2>${seg}</div>
        <p class="muted">The rule: rank the Nifty 50 and every stock you track by return over the past ${span}; the top ${t.top} are the strongest trends right now. Nobody can know which stocks will be profitable over the next ${span}, so below is how this same rule did when replayed on back-to-back past periods.</p></div>
      ${kpis}
      <div class="grid2">
        <div class="panel"><h2>Strongest trends now</h2><div class="scroll"><table><thead><tr>${th('#', 'n')}${th('Stock')}${th(`Past ${span}`, 'n')}${th('Last close', 'n')}${th('Setup')}${th('From 52-wk high', 'n')}</tr></thead><tbody>${t.rows.map(row).join('')}</tbody></table></div></div>
        <div class="panel"><h2>How the rule did before</h2><div class="scroll"><table><thead><tr>${th('Picked on')}${th(`Top ${t.top}, next ${span}`, 'n')}${th('All stocks', 'n')}${th('Stocks ranked', 'n')}</tr></thead><tbody>${t.periods.map((p) => `<tr>${td(day(p.at))}${td(pct(p.topPct), `n ${tone(p.topPct)}`)}${td(pct(p.allPct), `n ${tone(p.allPct)}`)}${td(p.stocks, 'n')}</tr>`).join('') || '<tr><td colspan="4" class="wrap">No past periods to test.</td></tr>'}</tbody></table></div>
        <p class="muted">Read this with care. It covers only ${s ? s.count : 0} periods from 5 years of prices, which is too few to prove anything. The stock list is today's index members plus your own picks, which leaves out companies that did badly and dropped out, so past results look better than they really were. Costs and taxes are ignored. A stock high on the left has already risen; that is not a forecast and not advice.</p></div>
      </div>`;
  } catch (err) {
    el.innerHTML = `<div class="panel error">Could not rank the market: ${esc(err.message)}</div>`;
  }
}

// ---- options practice -------------------------------------------------------
async function renderOptions(message = '', isError = false) {
  const el = $('#tab-options');
  if (!el.innerHTML) el.innerHTML = '<div class="panel">Loading Nifty…</div>';
  try {
    const o = await api(`/api/options?expiry=${encodeURIComponent(S.expiry)}`);
    S.expiry = o.expiry;
    const a = o.account, sg = o.signal, k = o.candles;
    const lots = Math.max(1, Math.min(100, Number($('#optLots')?.value) || 1));
    const sideChip = sg.side === 'CE' ? '<span class="chip strong-buy">CALL SIDE (CE)</span>' : sg.side === 'PE' ? '<span class="chip avoid">PUT SIDE (PE)</span>' : '<span class="chip hold">NO SIGNAL</span>';
    const chipFor = (side) => side === 'CE' ? '<span class="chip strong-buy">CALL SIDE (CE)</span>' : side === 'PE' ? '<span class="chip avoid">PUT SIDE (PE)</span>' : '<span class="chip hold">NO SIGNAL</span>';
    const bk = o.bank;
    const btPanel = (name, bt) => bt ? `<div class="panel">
        <div class="panelhead"><h2>${name} rule backtest, last ${bt.days} sessions</h2><span class="muted">${esc(bt.from)} to ${esc(bt.to)} · ${name} ${num(bt.startLevel, 0)} → ${num(bt.endLevel, 0)}</span></div>
        <div class="scroll"><table><thead><tr>${th('Rule')}${th('Trades', 'n')}${th('Winning trades', 'n')}${th('Points before costs', 'n')}${th(`After ${bt.cost} points a trade`, 'n')}${th('Per trade', 'n')}${th('Days up / down', 'n')}${th('Best day', 'n')}${th('Worst day', 'n')}${th('First half', 'n')}${th('Second half', 'n')}</tr></thead><tbody>
          ${bt.rows.map((r) => `<tr>${td(esc(r.name))}${td(r.trades, 'n')}${td(r.winPct == null ? '—' : `${num(r.winPct, 0)}%`, 'n')}${td(signed(Math.round(r.points) || 0, 0), `n ${tone(r.points)}`)}${td(signed(Math.round(r.afterCost) || 0, 0), `n ${tone(r.afterCost)}`)}${td(r.avgPerTrade == null ? '—' : num(r.avgPerTrade, 1), 'n')}${td(`${r.daysUp} / ${r.daysDown}`, 'n')}${td(signed(Math.round(r.bestDay) || 0, 0), 'n')}${td(signed(Math.round(r.worstDay) || 0, 0), 'n')}${td(signed(Math.round(r.firstHalf) || 0, 0), `n ${tone(r.firstHalf)}`)}${td(signed(Math.round(r.secondHalf) || 0, 0), `n ${tone(r.secondHalf)}`)}</tr>`).join('')}
        </tbody></table></div>
        <p class="muted">Each rule is replayed on past 5-minute candles: it acts at a candle's close, is flat by 15:15 and takes at most 3 entries a day. Results are ${name} points per unit, not option profit: an option buyer also pays time decay, the spread and charges. "Always long" simply holds from the first candle to 15:15, to show what the market gave anyway. About 60 sessions is a small sample from one kind of market; a rule that gained here can lose in the next 60. Past results do not predict future ones.</p>
      </div>` : '';
    const hhmm = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
    const buyBtn = (type, s) => `<button type="button" data-act="paperBuy" data-type="${type}" data-strike="${s.strike}">Buy ${type}</button>`;
    const contract = (p) => `NIFTY ${esc(p.expiry)} ${p.strike} ${p.type}${p.auto ? ' · auto' : ''}`;
    const days = {};
    for (const t of a.closed) { const k = new Date(t.exitAt).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); days[k] ??= { n: 0, pnl: 0 }; days[k].n++; days[k].pnl += t.pnl; }
    el.innerHTML = `
      <div class="kpis">
        <div class="kpi"><span>Nifty 50</span><b>${num(o.spot)}</b><i class="${tone(o.quote.change)}">${arrow(o.quote.change)}${signed(o.quote.change)} (${pct(o.quote.changePct)}) ${badge(o.quote)}</i></div>
        <div class="kpi"><span>India VIX</span><b>${num(o.vix)}</b><i class="muted">volatility used for pricing</i></div>
        <div class="kpi"><span>Practice account</span><b>${money(a.equity)}</b><i class="${tone(a.pnl)}">${signed(Math.round(a.pnl) || 0, 0)} since start of ${money(a.start)}</i></div>
        <div class="kpi"><span>Practice cash free</span><b>${money(a.cash)}</b><i class="muted">${a.open.length} open position(s)</i></div>
        <div class="kpi"><span>Practice trades closed</span><b>${a.trades}</b><i class="muted">${a.trades ? `${a.wins} made money` : 'none yet'}</i></div>
        ${o.log ? `<div class="kpi"><span>Daily record balance</span><b>${money(o.log.cash)}</b><i class="${tone(o.log.cash - o.log.start)}">${signed(Math.round(o.log.cash - o.log.start) || 0, 0)} over ${o.log.days.length} recorded day(s)</i></div>` : ''}
      </div>
      <div class="panel">
        <div class="panelhead"><h2>Nifty today, 5-minute candles</h2><span>${sideChip}</span></div>
        <p>${esc(sg.reason)}.${sg.stop == null ? '' : ` <b>Rule's stop level: Nifty ${sg.side === 'CE' ? 'below' : 'above'} ${num(sg.stop)}</b> (the other side of the opening range).`} Each switch is also posted in the Alerts tab while the app is running.</p>
        <div class="chartbox"><canvas id="niftyChart" aria-label="Nifty 5-minute candlestick chart with 9 and 21 EMA and rule switch points"></canvas></div>
        <p class="muted">Rule switches this session: ${sg.marks.length ? sg.marks.map((m) => `${hhmm(m.t)} ${m.side ? `${m.side} side on` : 'signal off'} at ${num(m.price)}`).join(' · ') : 'none'}. The rule: call side when price is above the first 15 minutes' high and the 9 EMA is above the 21 EMA; put side when both are the other way; otherwise no signal. It is a fixed rule drawn on the chart, not a prediction, and it is often wrong on sideways days.</p>
      </div>
      <div class="panel">
        <div class="panelhead"><h2>Candle read</h2><span class="muted">${k.green} rising · ${k.red} falling candles</span></div>
        <p>Last three candles against the three before: <b>${k.structure === 'up' ? 'higher highs and higher lows (stepping up)' : k.structure === 'down' ? 'lower highs and lower lows (stepping down)' : k.structure === 'sideways' ? 'no clear step either way (sideways)' : 'too few candles yet'}</b>. Day's range ${num(k.dayLow)} to ${num(k.dayHigh)}; the last close sits ${k.positionPct == null ? '—' : `${num(k.positionPct, 0)}%`} of the way up it.</p>
        <div class="scroll"><table><thead><tr>${th('Time')}${th('Pattern')}${th('Nifty', 'n')}${th('What the candle shows')}</tr></thead><tbody>
          ${k.patterns.length ? k.patterns.slice(-12).reverse().map((p) => `<tr>${td(hhmm(p.t))}${td(esc(p.name), p.bias === 'bullish' ? 'up' : p.bias === 'bearish' ? 'down' : '')}${td(num(p.price), 'n')}${td(esc(p.meaning), 'wrap')}</tr>`).join('') : '<tr><td colspan="4" class="wrap">No candle patterns found in this session yet.</td></tr>'}
        </tbody></table></div>
        <p class="muted">Patterns checked: bullish and bearish engulfing, hammer, shooting star and doji, on candles at least as tall as the session's average. A pattern describes one or two candles that already happened; on 5-minute bars many of them lead nowhere. The auto-trading rule does not use them. Volume is not checked because the index has none.</p>
      </div>
      ${bk ? `<div class="panel">
        <div class="panelhead"><h2>Bank Nifty, same rule${bk.price == null ? '' : ` · ${num(bk.price)}`}</h2><span>${chipFor(bk.side)}</span></div>
        <p>${esc(bk.reason)}.${bk.stop == null ? '' : ` <b>Rule's stop level: Bank Nifty ${bk.side === 'CE' ? 'below' : 'above'} ${num(bk.stop)}</b> (the other side of the opening range).`}</p>
        <p class="muted">Rule switches this session: ${bk.marks.length ? bk.marks.map((m) => `${hhmm(m.t)} ${m.side ? `${m.side} side on` : 'signal off'} at ${num(m.price)}`).join(' · ') : 'none'}. Each switch is posted in the Alerts tab and sent to your phone if phone alerts are on. The chart, option prices and practice account on this page are for Nifty only.</p>
      </div>` : ''}
      ${btPanel('Nifty', o.backtest)}
      ${btPanel('Bank Nifty', o.bankBacktest)}
      ${o.log ? `<div class="panel">
        <div class="panelhead"><h2>Daily record (virtual money)</h2><span class="muted">Balance ${money(o.log.cash)} · started at ${money(o.log.start)}</span></div>
        <div class="scroll"><table><thead><tr>${th('Day')}${th('Nifty open → close', 'n')}${th('Trades')}${th('Profit / loss', 'n')}</tr></thead><tbody>
          ${o.log.days.length ? o.log.days.slice(-30).reverse().map((d) => `<tr>${td(esc(d.date))}${td(`${num(d.open, 0)} → ${num(d.close, 0)}`, 'n')}${td(d.trades.length ? d.trades.map((t) => esc(`${t.strike} ${t.type} ${t.in}–${t.out} ${num(t.entry)} → ${num(t.exit)}`)).join('<br>') : 'No trade', 'wrap')}${td(signed(Math.round(d.pnl) || 0, 0), `n ${tone(d.pnl)}`)}</tr>`).join('') : '<tr><td colspan="4" class="wrap">Nothing recorded yet.</td></tr>'}
        </tbody></table></div>
        <p class="muted">Recorded once a day after the market closes by a scheduled job on GitHub, which replays that day's 5-minute candles through the chart rule: 1 lot, at most 3 entries, flat by 15:15, model premiums, no charges. It is a record of what the rule did, kept in the repository so it survives restarts. No real order is sent.</p>
      </div>` : ''}
      <div class="panel">
        <div class="panelhead"><h2>Daily auto-trading (virtual money)</h2><button type="button" data-act="paperAuto" data-on="${o.auto ? '' : '1'}" aria-pressed="${o.auto}">${o.auto ? 'On · turn off' : 'Off · turn on'}</button></div>
        <p class="muted">When on, the app trades the chart rule above by itself on market days: it buys 1 lot of the at-the-money call or put when the rule switches to that side, sells when the rule switches off or at 15:15, and makes at most 3 entries a day. Its trades are marked "auto". It runs only while this app is running, uses model premiums, and sends no real order.</p>
        <div class="scroll"><table><thead><tr>${th('Day')}${th('Trades closed', 'n')}${th('Profit / loss', 'n')}</tr></thead><tbody>
          ${Object.keys(days).length ? Object.entries(days).map(([k, v]) => `<tr>${td(esc(k))}${td(v.n, 'n')}${td(signed(Math.round(v.pnl) || 0, 0), `n ${tone(v.pnl)}`)}</tr>`).join('') : '<tr><td colspan="3" class="wrap">No closed trades yet. Daily results appear here.</td></tr>'}
        </tbody></table></div>
      </div>
      <div class="grid2">
        <div class="panel">
          <div class="panelhead"><h2>Practice order</h2><span role="status" class="${isError ? 'error' : 'up'}">${esc(message)}</span></div>
          <div class="row">
            <label>Expiry <select id="optExpiry">${o.expiries.map((d) => `<option ${d === o.expiry ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select></label>
            <label>Lots <input id="optLots" type="number" min="1" max="100" step="1" value="${lots}" inputmode="numeric"></label>
            <span class="muted">1 lot = ${o.lot} units</span>
          </div>
          <div class="scroll"><table><thead><tr>${th('Call premium', 'n')}${th('')}${th('Strike', 'n')}${th('')}${th('Put premium', 'n')}</tr></thead><tbody>
            ${o.strikes.map((s) => `<tr>${td(num(s.ce), 'n')}${td(buyBtn('CE', s))}${td(`${s.strike === o.atm ? '<b>' : ''}${num(s.strike, 0)}${s.strike === o.atm ? ' · at the money</b>' : ''}`, 'n')}${td(buyBtn('PE', s))}${td(num(s.pe), 'n')}</tr>`).join('')}
          </tbody></table></div>
          <p class="muted">Premiums are model prices worked out from the Nifty level and India VIX, not exchange quotes; real premiums differ, most of all away from the money and near expiry. Cost = premium × lots × ${o.lot}. Brokerage and taxes are ignored.</p>
        </div>
        <div class="panel">
          <div class="panelhead"><h2>Open positions</h2><button type="button" class="danger" data-act="paperReset">Reset account</button></div>
          <div class="scroll"><table><thead><tr>${th('Contract')}${th('Lots', 'n')}${th('Bought at', 'n')}${th('Now', 'n')}${th('Profit / loss', 'n')}${th('')}</tr></thead><tbody>
            ${a.open.length ? a.open.map((p) => `<tr>${td(contract(p))}${td(p.lots, 'n')}${td(num(p.entry), 'n')}${td(num(p.ltp), 'n')}${td(signed(Math.round(p.pnl) || 0, 0), `n ${tone(p.pnl)}`)}${td(`<button type="button" data-act="paperSell" data-id="${p.id}">Sell</button>`)}</tr>`).join('') : '<tr><td colspan="6" class="wrap">No open positions. Buy a call or put on the left to practise.</td></tr>'}
          </tbody></table></div>
          <h3>Closed trades</h3>
          <div class="scroll"><table><thead><tr>${th('Contract')}${th('Lots', 'n')}${th('Bought', 'n')}${th('Sold', 'n')}${th('Profit / loss', 'n')}${th('Closed')}</tr></thead><tbody>
            ${a.closed.length ? a.closed.map((p) => `<tr>${td(contract(p))}${td(p.lots, 'n')}${td(num(p.entry), 'n')}${td(num(p.exit), 'n')}${td(signed(Math.round(p.pnl) || 0, 0), `n ${tone(p.pnl)}`)}${td(stamp(p.exitAt))}</tr>`).join('') : '<tr><td colspan="6" class="wrap">Nothing closed yet.</td></tr>'}
          </tbody></table></div>
          <p class="muted">This is virtual money. No order is sent to any broker or exchange. You can only buy an option and later sell it; writing options is not included.</p>
        </div>
      </div>`;
    const mark = (side) => o.bars.map((b) => (sg.marks.some((m) => m.t === b.t && m.side === side) ? b.c : null));
    const dots = (label, side, color) => ({ type: 'line', label, data: mark(side), borderColor: color, backgroundColor: color, pointRadius: 5, showLine: false });
    // Candles drawn as floating bars: a thin bar for the wick (low to high), a wide one for the body (open to close).
    const colors = o.bars.map((b) => css(b.c >= b.o ? '--up' : '--down'));
    const bar = (label, data, extra) => ({ type: 'bar', label, data, backgroundColor: colors, borderColor: colors, grouped: false, order: 1, ...extra });
    const opts = lineOptions('');
    opts.scales.y.beginAtZero = false;
    opts.plugins.legend.labels.filter = (item) => item.text !== 'Wick' && item.text !== 'Candle';
    opts.plugins.tooltip = { filter: (item) => item.dataset.label !== 'Wick', callbacks: { label: (c) => { const b = o.bars[c.dataIndex]; return c.dataset.label === 'Candle' ? `Open ${num(b.o)}  High ${num(b.h)}  Low ${num(b.l)}  Close ${num(b.c)}` : `${c.dataset.label}: ${num(c.parsed.y)}`; } } };
    chart('niftyChart', { type: 'bar', data: { labels: o.bars.map((b) => hhmm(b.t)), datasets: [bar('Wick', o.bars.map((b) => [b.l, b.h]), { barThickness: 1 }), bar('Candle', o.bars.map((b) => [b.o, b.c]), { barPercentage: 0.9, categoryPercentage: 1, minBarLength: 1 }), line('9 EMA', o.bars.map((b) => b.fast), css('--accent')), line('21 EMA', o.bars.map((b) => b.slow), css('--muted')), dots('Call side on', 'CE', css('--up')), dots('Put side on', 'PE', css('--down')), dots('Signal off', null, css('--warn'))] }, options: opts });
  } catch (err) {
    el.innerHTML = `<div class="panel error">Could not load options practice: ${esc(err.message)}</div>`;
  }
}
async function paperAction(path, body, done) {
  try { await api(path, { method: 'POST', body }); await renderOptions(done); } catch (err) { await renderOptions(err.message, true); }
}

// ---- my plan ----------------------------------------------------------------
const months = (n) => (n == null ? 'never at this payment' : n === 0 ? 'no debt' : n < 12 ? `${n} month(s)` : `${Math.floor(n / 12)} yr ${n % 12} mo`);
const field = (name, label, value, extra = '') => `<label>${label} <input type="number" step="any" min="0" name="${name}" value="${esc(value ?? '')}" ${extra}></label>`;
async function renderPlan(message = '', isBad = false) {
  const el = $('#tab-plan');
  let p;
  try { p = await api('/api/plan'); } catch (err) { el.innerHTML = `<div class="panel error">${esc(err.message)}</div>`; return; }
  const m = p.money || {}, x = p.picture, s = p.stats, g = p.goal || {}, w = p.growth;
  const kpi = (label, value, note, cls = '') => `<div class="kpi"><span>${label}</span><b class="${cls}">${value}</b><i class="muted">${note}</i></div>`;
  el.innerHTML = `
    ${message ? `<p class="${isBad ? 'down' : 'up'}" role="status">${esc(message)}</p>` : ''}
    <div class="panel">
      <div class="panelhead"><h2>1. My money</h2><span class="muted">Saved only in this app</span></div>
      <form id="moneyForm" class="row">
        ${field('income', 'Income / month', m.income, 'required')}${field('expenses', 'Expenses / month, without EMI', m.expenses, 'required')}${field('emi', 'EMI / month', m.emi)}
        ${field('savings', 'Savings I can reach', m.savings)}${field('debt', 'Total debt', m.debt)}${field('debtRate', 'Debt interest % / year', m.debtRate)}
        <button class="primary">Work it out</button>
      </form>
      ${x ? `<div class="kpis">
        ${kpi('Left each month', money(x.left), x.left < 0 ? 'more goes out than comes in' : 'after expenses and EMI', x.left < 0 ? 'down' : 'up')}
        ${kpi('Savings would last', x.monthsCovered == null ? '—' : `${num(x.monthsCovered, 1)} months`, 'if income stopped today')}
        ${kpi('Income going to EMI', x.emiPct == null ? '—' : `${num(x.emiPct, 0)}%`, 'of each month')}
        ${kpi('Debt interest', money(x.interestPerMonth), 'cost each month')}
        ${kpi('Debt clear at EMI only', months(x.clearNow), 'if nothing changes')}
        ${kpi('Debt clear with all that is left', months(x.clearFaster), 'EMI plus everything left each month')}
      </div>` : '<p class="muted">Fill this in once to see what is left each month, how long savings last and when the debt ends.</p>'}
    </div>
    <div class="panel">
      <div class="panelhead"><h2>2. Growing my money</h2></div>
      <form id="goalForm" class="row">
        ${field('now', 'Invested now', g.now ?? Math.round(S.view?.totals?.value ?? 0))}${field('monthly', 'Add each month', g.monthly)}${field('years', 'For how many years', g.years, 'required max="50"')}
        ${field('target', "Goal in today's money (optional)", g.target)}${field('inflation', 'Prices rise % / year', g.inflation ?? 6)}
        <button class="primary">Show growth</button>
      </form>
      ${w ? `<p>You would put in <b>${money(w.putIn)}</b> in total, counting what is invested now.${w.targetThen == null ? '' : ` Your goal of ${money(g.target)} today would cost about <b>${money(w.targetThen)}</b> by then.`}</p>
      <div class="scroll"><table><thead><tr>${th('If it grows each year by')}${th('You would have', 'n')}${th("In today's money", 'n')}${th('If markets fall 30% at the end', 'n')}${g.target == null ? '' : th('Monthly amount to reach the goal', 'n')}</tr></thead><tbody>
        ${w.rows.map((r) => `<tr>${td(`${r.rate}%`)}${td(money(Math.round(r.end)), 'n')}${td(money(Math.round(r.today)), 'n')}${td(money(Math.round(r.afterFall)), 'n')}${g.target == null ? '' : td(money(Math.round(r.needMonthly)), 'n')}</tr>`).join('')}
      </tbody></table></div>` : ''}
      <p class="muted">4%, 8% and 12% are examples, not forecasts. Real returns go up and down and can be negative for years. Tax and charges are not counted.</p>
    </div>
    <div class="panel">
      <div class="panelhead"><h2>3. What if I invest?</h2></div>
      <form id="whatIfForm">
        ${S.whatIf.map((a, i) => `<div class="row"><label>Stock or fund <input name="symbol${i}" value="${esc(a.symbol)}" list="whatIfNames" placeholder="${i ? '' : 'type a name'}" autocomplete="off" maxlength="40"></label>${field(`amount${i}`, 'Amount ₹', a.amount)}</div>`).join('')}
        <datalist id="whatIfNames"></datalist>
        <button class="primary">Compare</button>
      </form>
      <div id="whatIfOut" role="status"></div>
      <p class="muted">Nothing is bought. It adds the amounts to your holdings on paper and works out the past year again with the new mix. Past ups and downs can be smaller than future ones.</p>
    </div>
    <div class="panel">
      <div class="panelhead"><h2>4. Before a trade: how much can I lose?</h2></div>
      <form id="sizeForm" class="row">
        <label>Name <input name="name" placeholder="SETL or NIFTY 25600 PE" maxlength="80"></label>
        ${field('capital', 'Trading money', p.limits.capital, 'required')}${field('riskPct', 'Most I will lose, %', p.limits.riskPct, 'required')}
        ${field('entry', 'Entry price', '', 'required')}${field('stop', 'Stop-loss', '', 'required')}${field('target', 'Target', '')}${field('lot', 'Lot size (1 for shares)', 1)}${field('costs', 'All charges ₹', '')}
        <button class="primary">Work out quantity</button> <button type="button" data-act="journalAdd">Save to journal</button>
      </form>
      <div id="sizeOut" role="status"></div>
      <p class="muted">For a bought option, use the option's price as entry and stop-loss, and its lot size. A stop-loss order can fill at a worse price in a fast market, so the real loss can be bigger. SEBI's study found 87.7% of individual F&amp;O traders lost money in 2025-26, about ₹1.17 lakh net per trader.</p>
    </div>
    <div class="panel">
      <div class="panelhead"><h2>5. My real results</h2><span class="muted">Risk open now: ${money(s.openRisk)}</span></div>
      <div class="kpis">
        ${kpi('Profit / loss', s.closed ? money(s.pnl) : '—', `${s.closed} closed trade(s)`, tone(s.pnl))}
        ${kpi('Trades that won', s.winPct == null ? '—' : `${num(s.winPct, 0)}%`, s.closed < 30 ? 'too few trades to judge yet' : 'of closed trades')}
        ${kpi('Average result', s.avgR == null ? '—' : `${signed(s.avgR)} × risk`, 'below 0 means the method loses', tone(s.avgR))}
        ${kpi('Losses in a row', s.worstStreak, 'longest run')}
        ${kpi('Lost more than planned', s.pastStop, 'stop-loss not kept')}
      </div>
      <div class="scroll"><table><thead><tr>${th('Date')}${th('Trade')}${th('Qty', 'n')}${th('Entry', 'n')}${th('Stop', 'n')}${th('Risk', 'n')}${th('Exit', 'n')}${th('Result', 'n')}${th('× risk', 'n')}${th('')}</tr></thead><tbody>
        ${p.journal.length ? p.journal.map((t) => `<tr>${td(day(t.at))}${td(esc(t.name))}${td(num(t.qty, 0), 'n')}${td(num(t.entry), 'n')}${td(num(t.stop), 'n')}${td(money(t.risk), 'n')}${td(t.exit == null ? `<input type="number" step="any" min="0" id="exit${t.id}" aria-label="Exit price for ${esc(t.name)}"> <button type="button" data-act="journalClose" data-id="${t.id}">Close</button>` : num(t.exit), 'n')}${td(t.exit == null ? 'open' : money(t.pnl), `n ${tone(t.pnl)}`)}${td(t.exit == null ? '—' : signed(t.r), `n ${tone(t.r)}`)}${td(`<button type="button" class="danger" data-act="journalDelete" data-id="${t.id}">Delete</button>`)}</tr>`).join('') : '<tr><td colspan="10" class="wrap">No trades yet. Work out a quantity above, then press Save to journal.</td></tr>'}
      </tbody></table></div>
      <p class="muted">This is a record you keep. The app never places an order.</p>
    </div>`;
}
async function showWhatIf(f) {
  const out = $('#whatIfOut');
  S.whatIf = S.whatIf.map((_, i) => ({ symbol: f.elements[`symbol${i}`].value.trim(), amount: f.elements[`amount${i}`].value }));
  const half = S.whatIf.find((a) => Boolean(a.symbol) !== Number(a.amount) > 0);
  if (half) return void (out.innerHTML = `<p class="down">${half.symbol ? `Type an amount for ${esc(half.symbol)}` : 'Pick a stock or fund for each amount'}.</p>`);
  out.innerHTML = '<p class="muted">Working it out…</p>';
  try {
    const { added, before: b, after: a } = await api('/api/whatif', { method: 'POST', body: { list: S.list, adds: S.whatIf.filter((x) => x.symbol) } });
    const p1 = (v) => (ok(v) ? `${num(v, 1)}%` : '—');
    const drop = (r) => (ok(r.maxDrawdownPct) ? `-${p1(r.maxDrawdownPct)} (${money(Math.round((r.total * r.maxDrawdownPct) / 100))})` : '—');
    const row = (label, get) => `<tr>${td(label)}${td(b.empty ? '—' : get(b), 'n')}${td(get(a), 'n')}</tr>`;
    out.innerHTML = `<div class="scroll"><table><thead><tr>${th('')}${th('Today', 'n')}${th(`After adding ${money(added)}`, 'n')}</tr></thead><tbody>
      ${row('Total value', (r) => money(r.total))}
      ${row('Largest holding', (r) => `${esc(r.stocks[0].symbol)} ${p1(r.stocks[0].weightPct)}`)}
      ${row('Largest sector', (r) => `${esc(r.sectors[0].sector)} ${p1(r.sectors[0].weightPct)}`)}
      ${row('Behaves like this many equal holdings', (r) => num(r.effectiveHoldings, 1))}
      ${row('Yearly ups and downs', (r) => p1(r.volatilityPct))}
      ${row('Worst fall in the past year', drop)}
      ${row('Over your limits', (r) => r.flags.length || 'none')}
    </tbody></table></div>
    ${a.flags.length ? `<ul class="flags">${a.flags.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    ${a.sectors.some((s) => s.sector === 'Funds') ? '<p class="muted">Funds are shown as one group, and each fund counts as one holding here. A broad index fund holds many companies, so being over a limit there means less than for one stock; a gold or single-sector fund does not spread risk the same way.</p>' : ''}
    ${a.missingHistory.length ? `<p class="muted">Left out of the ups-and-downs and fall figures, for lack of price history: ${esc(a.missingHistory.join(', '))}.</p>` : ''}`;
  } catch (err) { out.innerHTML = `<p class="down">${esc(err.message)}</p>`; }
}
let namesTimer;
document.addEventListener('input', (e) => {
  if (e.target.getAttribute('list') !== 'whatIfNames') return;
  clearTimeout(namesTimer);
  const text = e.target.value.trim();
  if (text.length < 2) return;
  namesTimer = setTimeout(async () => {
    const found = await api(`/api/search?q=${encodeURIComponent(text)}`).catch(() => []);
    const box = $('#whatIfNames');
    if (box) box.innerHTML = found.filter((s) => s.type !== 'INDEX').map((s) => `<option value="${esc(s.symbol)}">${esc(s.name)} · ${esc(s.exchange)}</option>`).join('');
  }, 300);
});
const formBody = (f) => Object.fromEntries(new FormData(f));
async function planCall(fn, done) { try { await fn(); await renderPlan(done); } catch (err) { await renderPlan(err.message, true); } }
async function showSize(f) {
  const out = $('#sizeOut');
  try {
    const z = await api('/api/plan/size', { method: 'POST', body: formBody(f) });
    out.innerHTML = z.qty
      ? `<p><b>${esc(z.side)} up to ${num(z.qty, 0)}</b>${Number(f.lot.value) > 1 ? ` (${z.lots} lot(s))` : ''}, using ${money(z.money)}. At the stop-loss you lose <b class="down">${money(z.loss)}</b>; your limit is ${money(z.limit)}.${z.capped ? ' The quantity is held down by your trading money, not by the risk limit.' : ''}${z.gain == null ? '' : z.gain > 0 ? ` At the target you make <b class="up">${money(z.gain)}</b>, ${num(z.rewardRisk, 1)} times the loss. This kind of trade must win more than ${num(z.breakEvenWinPct, 0)}% of the time just to break even.` : ' At this target the charges eat the whole gain.'}</p>`
      : `<p class="down"><b>Too big for your limit.</b> The smallest quantity would risk ${money(z.oneLotRisk)}, your limit is ${money(z.limit)}, or it costs more than your trading money.</p>`;
  } catch (err) { out.innerHTML = `<p class="down">${esc(err.message)}</p>`; }
}

// ---- scanner ----------------------------------------------------------------
async function renderScanner() {
  const el = $('#tab-scanner');
  el.innerHTML = '<div class="panel">Scanning…</div>';
  try {
    const { rows } = await api(`/api/scan?list=${S.list}`);
    const setupChip = (r) => `<span class="chip ${r.setup === 'No setup' ? 'hold' : r.setup.includes('breakout') ? 'strong-buy' : 'buy'}">${esc(r.setup)}</span>`;
    const row = (r) => r.error
      ? `<tr>${stockCell(r)}<td colspan="9" class="wrap muted">${esc(r.error)}</td></tr>`
      : `<tr>${stockCell(r)}${td(setupChip(r))}${td(num(r.price), 'n')}${td(pct(r.ret3m), `n ${tone(r.ret3m)}`)}${td(pct(r.ret6m), `n ${tone(r.ret6m)}`)}${td(pct(r.fromHighPct), 'n')}${td(ok(r.volRatio) ? `${num(r.volRatio, 1)}×${r.volumeConfirmed ? ' ▲' : ''}` : '—', `n ${r.volumeConfirmed ? 'up' : ''}`)}${td(num(r.entry), 'n')}${td(ok(r.stop) ? `${num(r.stop)} <small>-${num(r.riskPct, 1)}%</small>` : '—', 'n')}${td(num(r.exitBelow), 'n')}</tr>`;
    const found = rows.filter((r) => r.setup && r.setup !== 'No setup').length;
    el.innerHTML = `
      <div class="panel">
        <div class="panelhead"><h2>Momentum and breakout scanner</h2><span class="muted">${found} of ${rows.length} stocks have a setup</span></div>
        <div class="scroll"><table><thead><tr>${th('Stock')}${th('Setup')}${th('Last close', 'n')}${th('3 months', 'n')}${th('6 months', 'n')}${th('From 52-wk high', 'n')}${th('Volume vs 20-day', 'n')}${th('Entry above', 'n')}${th('Stop-loss', 'n')}${th('Exit below (50 DMA)', 'n')}</tr></thead><tbody>
          ${rows.length ? rows.map(row).join('') : '<tr><td colspan="10" class="wrap">No stocks in this view. Add some under Portfolios.</td></tr>'}
        </tbody></table></div>
        <p class="muted">Uses daily closing prices, so it changes once a day. Breakout = close above the highest close of the past 20 days (in an uptrend) or of the past year. Uptrend = price above its 50 DMA, and 50 DMA above 200 DMA. ▲ marks volume at least 1.5× its 20-day average. Entry is the level price had to close above; stop-loss is the lowest close of the past 20 days, never more than 8% below entry. These are fixed rules applied to past prices, not predictions or advice.</p>
      </div>`;
  } catch (err) {
    el.innerHTML = `<div class="panel error">Could not scan: ${esc(err.message)}</div>`;
  }
}

// ---- alerts -----------------------------------------------------------------
const ALERT_KIND = { move: 'Big day move', range: '52-week level', low20: '20-day low', dma50: '50 DMA', dma200: '200 DMA', cross: 'DMA cross', valuation: 'Valuation', rating: 'Rating', signal: 'Chart rule' };
function renderAlerts(message = '', isBad = false) {
  const a = S.alerts?.alerts || [];
  const ph = S.alerts?.phone || {};
  $('#tab-alerts').innerHTML = `
    <div class="panel">
      <div class="panelhead"><h2>Phone alerts</h2><span class="muted">${ph.topic ? 'On' : 'Off'}</span></div>
      <form id="phoneForm">
        <label>Topic <input name="topic" value="${esc(ph.topic || '')}" placeholder="Not set on this copy of the app" size="34" ${ph.fixed ? 'readonly' : ''} autocomplete="off" required></label>
        ${ph.fixed ? '' : `<button type="submit">${ph.topic ? 'Save' : 'Turn on'}</button>`}
        ${ph.topic ? '<button type="button" data-act="phoneTest">Send test</button>' : '<button type="button" data-act="phoneSuggest">Make a new name</button>'}
        ${ph.topic && !ph.fixed ? '<button type="button" class="danger" data-act="phoneOff">Turn off</button>' : ''}
      </form>
      ${message ? `<p class="${isBad ? 'down' : 'up'}" role="status">${esc(message)}</p>` : ''}
      <p class="muted">To get alerts on your phone: 1) install the free "ntfy" app, 2) type the topic your phone already uses, or press Make a new name, then press Turn on, 3) in the ntfy app tap + and subscribe to exactly this topic, 4) press Send test. The app on your Mac and the hosted website each keep their own topic, so a topic saved on one does not show on the other. Every alert below is then also sent to your phone through ntfy.sh. Anyone who knows the topic can read those alerts, so keep it private.</p>
    </div>`;
  $('#tab-alerts').innerHTML += `
    <div class="panel">
      <div class="panelhead"><h2>Alerts</h2><div><button type="button" data-act="readAlerts">Mark all read</button> <button type="button" class="danger" data-act="clearAlerts">Clear all</button></div></div>
      <div class="scroll"><table><thead><tr>${th('When')}${th('Stock')}${th('Kind')}${th('What changed')}</tr></thead><tbody>
        ${a.length ? a.map((x) => `<tr>${td(stamp(x.at))}${td(`<button type="button" class="link" data-detail="${esc(x.symbol)}">${esc(x.symbol)}</button>`)}${td(esc(ALERT_KIND[x.type] || x.type))}${td(`${x.read ? '' : '<b class="down">NEW</b> '}${esc(x.message)}`, 'wrap')}</tr>`).join('') : '<tr><td colspan="4" class="wrap">No alerts yet.</td></tr>'}
      </tbody></table></div>
      <p class="muted">Every stock in your portfolios and watchlists is checked once a minute while this app is running. You get an alert when a stock moves 3% or more in a day, makes a new 52-week high or low, falls below its 20-day low, when price crosses its 50 or 200 DMA, on a Golden or Death Cross, when a valuation measure starts meeting your bullish condition, and when the overall rating changes. Click a stock name to open its full details. Alerts report facts for you to study; they are not advice. They show here only; nothing is emailed or pushed.</p>
    </div>`;
}

async function savePhone(topic, done) {
  try { await api('/api/alerts/phone', { method: 'POST', body: { topic } }); await refresh(); renderAlerts(done); } catch (err) { renderAlerts(err.message, true); }
}

// ---- settings ---------------------------------------------------------------
function renderSettings(message = '', bad = false) {
  const c = S.cfg;
  const ops = (name, value) => `<select name="${name}" aria-label="Comparison">${['<', '<=', '>', '>='].map((o) => `<option ${o === value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  const n = (name, value, extra = '') => `<input type="number" step="any" name="${name}" value="${value}" required ${extra}>`;
  const group = (g, title) => `<h3>${title}</h3><div class="scroll"><table><thead><tr>${th('Use')}${th('Indicator')}${th('Weight')}${th('Bullish when value is')}${th('Bearish when value is')}</tr></thead><tbody>
    ${Object.entries(S.meta).filter(([, m]) => m.group === g).map(([k, m]) => `<tr>
      ${td(`<input type="checkbox" name="${k}.enabled" ${c.indicators[k].enabled ? 'checked' : ''} aria-label="Use ${esc(m.label)}">`)}
      ${td(`${esc(m.label)}${m.unit === '%' ? '<small>% above (+) or below (−)</small>' : ''}`)}
      ${td(n(`${k}.weight`, c.indicators[k].weight, 'min="0" max="100"'))}
      ${td(`${ops(`${k}.bullish.op`, c.indicators[k].bullish.op)} ${n(`${k}.bullish.value`, c.indicators[k].bullish.value)}`)}
      ${td(`${ops(`${k}.bearish.op`, c.indicators[k].bearish.op)} ${n(`${k}.bearish.value`, c.indicators[k].bearish.value)}`)}
    </tr>`).join('')}</tbody></table></div>`;
  $('#tab-settings').innerHTML = `
    <form id="cfgForm" class="panel">
      <h2>Signal rules</h2>
      <p class="muted">Each indicator in use gives +1 (bullish), 0 (neutral) or −1 (bearish). The score is the weighted average, from −1 to +1. A higher weight makes an indicator count for more; weight 0 shows it without counting it.</p>
      ${group('technical', 'Technical signals')}
      ${group('fundamental', 'Fundamental signals')}
      <h3>Overall rating: lowest score for each</h3>
      <div class="row">
        <label>Strong Buy ${n('ratings.strongBuy', c.ratings.strongBuy, 'min="-1" max="1"')}</label>
        <label>Buy ${n('ratings.buy', c.ratings.buy, 'min="-1" max="1"')}</label>
        <label>Hold ${n('ratings.hold', c.ratings.hold, 'min="-1" max="1"')}</label>
        <label>Watch ${n('ratings.watch', c.ratings.watch, 'min="-1" max="1"')}</label>
        <span class="muted">Anything lower is Avoid.</span>
      </div>
      <h3>Other</h3>
      <div class="row">
        <label>Show a Golden/Death Cross from the last ${n('crossLookbackDays', c.crossLookbackDays, 'min="1" max="250"')} trading days</label>
      </div>
      <div class="row">
        <label>Risk warning above ${n('risk.maxStockPct', c.risk.maxStockPct, 'min="1" max="100"')} % in one stock</label>
        <label>or ${n('risk.maxSectorPct', c.risk.maxSectorPct, 'min="1" max="100"')} % in one sector</label>
      </div>
      <div class="row">
        <label>Backtest: buy at score ${n('backtest.entryScore', c.backtest.entryScore, 'min="-1" max="1"')}</label>
        <label>sell below ${n('backtest.exitScore', c.backtest.exitScore, 'min="-1" max="1"')}</label>
      </div>
      <div class="row">
        <label>Strategy: loss limit ${n('strategy.stopLossPct', c.strategy.stopLossPct, 'min="1" max="100"')} % below average cost</label>
        <label>smallest position ${n('strategy.minWeightPct', c.strategy.minWeightPct, 'min="0" max="100"')} % of portfolio</label>
      </div>
      <div class="row"><button type="submit" class="primary">Save settings</button> <button type="button" data-act="resetCfg">Reset to defaults</button> <span role="status" class="${bad ? 'error' : 'up'}">${esc(message)}</span></div>
    </form>`;
}
async function saveSettings(e) {
  e.preventDefault();
  const f = e.target;
  const v = (name) => f.elements[name].value;
  const body = {
    indicators: Object.fromEntries(Object.keys(S.meta).map((k) => [k, { enabled: f.elements[`${k}.enabled`].checked, weight: v(`${k}.weight`), bullish: { op: v(`${k}.bullish.op`), value: v(`${k}.bullish.value`) }, bearish: { op: v(`${k}.bearish.op`), value: v(`${k}.bearish.value`) } }])),
    ratings: { strongBuy: v('ratings.strongBuy'), buy: v('ratings.buy'), hold: v('ratings.hold'), watch: v('ratings.watch') },
    crossLookbackDays: v('crossLookbackDays'),
    risk: { maxStockPct: v('risk.maxStockPct'), maxSectorPct: v('risk.maxSectorPct') },
    backtest: { entryScore: v('backtest.entryScore'), exitScore: v('backtest.exitScore') },
    strategy: { stopLossPct: v('strategy.stopLossPct'), minWeightPct: v('strategy.minWeightPct') },
  };
  await putConfig(body, 'Saved. Ratings everywhere now use these rules.');
}
async function putConfig(body, message) {
  try {
    S.cfg = (await api('/api/config', { method: 'PUT', body })).config;
    renderSettings(message);
    refresh();
  } catch (err) {
    renderSettingsError(err.message);
  }
}
const renderSettingsError = (text) => { const el = $('#cfgForm [role="status"]'); el.textContent = `Not saved: ${text}`; el.className = 'error'; };

// ---- navigation and events --------------------------------------------------
const RENDER = { dashboard: renderDashboard, plan: () => renderPlan(), manage: renderManage, strategy: renderStrategy, research: renderResearch, trends: renderTrends, options: () => renderOptions(), scanner: renderScanner, compare: renderCompare, backtest: renderBacktest, risk: renderRisk, alerts: renderAlerts, settings: () => renderSettings() };
function showTab(tab) {
  S.tab = tab;
  document.querySelectorAll('main > section').forEach((s) => (s.hidden = s.id !== `tab-${tab}`));
  document.querySelectorAll('#tabs button').forEach((b) => (b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  RENDER[tab]();
}
function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('theme', theme); } catch { /* private mode: theme just won't be remembered */ }
  $('#themeBtn').textContent = theme === 'dark' ? 'Light theme' : 'Dark theme';
}

const ACTIONS = {
  goTab: (d) => showTab(d.to),
  // Stays on the filled-in form when something is wrong, so nothing has to be typed again.
  journalAdd: async () => {
    const f = $('#sizeForm');
    if (!f.reportValidity()) return;
    try { await api('/api/journal', { method: 'POST', body: formBody(f) }); await renderPlan('Saved to the journal.'); } catch (err) { $('#sizeOut').innerHTML = `<p class="down">${esc(err.message)}</p>`; }
  },
  journalClose: (d) => planCall(() => api(`/api/journal/${d.id}`, { method: 'PATCH', body: { exit: $(`#exit${d.id}`).value } }), 'Trade closed.'),
  journalDelete: (d) => confirm('Delete this trade from the journal?') && planCall(() => api(`/api/journal/${d.id}`, { method: 'DELETE' }), 'Deleted.'),
  paperBuy: (d) => paperAction('/api/paper/buy', { type: d.type, strike: Number(d.strike), expiry: S.expiry, lots: Number($('#optLots').value) }, `Bought ${$('#optLots').value} lot(s) of ${d.strike} ${d.type} with virtual money.`),
  paperSell: (d) => paperAction('/api/paper/sell', { id: Number(d.id) }, 'Sold. Result is under Closed trades.'),
  paperAuto: (d) => paperAction('/api/paper/auto', { on: d.on === '1' }, d.on === '1' ? 'Auto-trading is on. It acts during market hours while the app is running.' : 'Auto-trading is off.'),
  paperReset: () => confirm('Reset the practice account? Open positions and trade history are cleared.') && paperAction('/api/paper/reset', {}, 'Practice account reset.'),
  closeAdd: () => $('#addDlg').close(),
  closeDetail: () => $('#detailDlg').close(),
  openList: async (d) => { S.list = d.id; $('#listSel').value = d.id; await refresh(); renderManage(); },
  renameList: async (d) => {
    const name = prompt('New name:', S.lists.find((l) => String(l.id) === d.id)?.name || '');
    if (!name?.trim()) return;
    await api(`/api/lists/${d.id}`, { method: 'PATCH', body: { name } });
    await afterChange('Renamed.');
  },
  deleteList: async (d) => {
    const l = S.lists.find((x) => String(x.id) === d.id);
    if (!confirm(`Delete "${l.name}" and the ${l.count} stock(s) in it? This cannot be undone.`)) return;
    await api(`/api/lists/${d.id}`, { method: 'DELETE' });
    await afterChange('Deleted.');
  },
  removeItem: async (d) => {
    if (!confirm(`Remove ${d.name} from this list?`)) return;
    await api(`/api/items/${d.id}`, { method: 'DELETE' });
    await afterChange(`Removed ${d.name}.`);
  },
  phoneTest: async () => { try { await api('/api/alerts/phone/test', { method: 'POST', body: {} }); renderAlerts('Test sent. It should reach your phone within a few seconds.'); } catch (err) { renderAlerts(err.message, true); } },
  // A random name nobody can guess; it is only saved once Turn on is pressed.
  phoneSuggest: () => { $('#phoneForm').topic.value = `stocks-${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`; },
  phoneOff: () => savePhone('', 'Phone alerts are off.'),
  readAlerts: async () => { await api('/api/alerts/read', { method: 'POST', body: {} }); await refresh(); },
  clearAlerts: async () => { if (confirm('Delete all alerts?')) { await api('/api/alerts', { method: 'DELETE' }); await refresh(); } },
  resetCfg: async () => { if (confirm('Put every rule back to its default?')) await putConfig({}, 'Reset to defaults.'); },
};

document.addEventListener('click', async (e) => {
  const t = e.target.closest('button, a');
  if (!e.target.closest('.search')) $('#results').hidden = true;
  if (!t) return;
  const d = t.dataset;
  try {
    if (d.tab) showTab(d.tab);
    else if (d.cols) { S.cols = d.cols; renderDashboard(); }
    else if (d.detail) openDetail(d.detail);
    else if (d.pick) openAdd(S.found[d.pick]);
    else if (d.horizon) { S.horizon = Number(d.horizon); await renderTrends(); }
    else if (d.act) await ACTIONS[d.act](d);
  } catch (err) {
    if (S.tab === 'manage' && $('#manageMsg')) manageMsg(err.message, true);
    else alert(err.message);
  }
});
document.addEventListener('submit', async (e) => {
  const id = e.target.id;
  if (id === 'addForm') return submitAdd(e);
  if (id === 'cfgForm') return saveSettings(e);
  if (id === 'btForm') return runBacktest(e);
  e.preventDefault();
  if (id === 'moneyForm') return planCall(() => api('/api/plan/money', { method: 'POST', body: formBody(e.target) }), 'Saved.');
  if (id === 'goalForm') return planCall(() => api('/api/plan/goal', { method: 'POST', body: formBody(e.target) }), 'Saved.');
  if (id === 'whatIfForm') return showWhatIf(e.target);
  if (id === 'sizeForm') return showSize(e.target);
  if (id === 'phoneForm') return savePhone(e.target.topic.value.trim(), 'Phone alerts are on. Subscribe to this topic in the ntfy app, then press Send test.');
  try {
    if (id === 'newList') {
      await api('/api/lists', { method: 'POST', body: { name: e.target.name.value, kind: e.target.kind.value } });
      await afterChange('Created.');
    } else if (id === 'compareAdd') {
      S.compare.add(e.target.symbol.value.trim().toUpperCase());
      renderCompare();
    }
  } catch (err) {
    manageMsg(err.message, true);
  }
});
document.addEventListener('change', async (e) => {
  const t = e.target;
  try {
    if (t.id === 'optExpiry') { S.expiry = t.value; await renderOptions(); }
    else if (t.id === 'listSel') { S.list = t.value; S.view = null; await refresh(); if (S.tab !== 'dashboard') RENDER[S.tab](); }
    else if (t.dataset.compare) { t.checked ? S.compare.add(t.dataset.compare) : S.compare.delete(t.dataset.compare); renderCompare(); }
    else if (t.dataset.item) {
      const row = t.closest('tr');
      await api(`/api/items/${t.dataset.item}`, { method: 'PATCH', body: { qty: $('[data-field="qty"]', row).value, avgPrice: $('[data-field="avgPrice"]', row).value } });
      await afterChange('Saved.');
    } else if (t.id === 'importFile' && t.files[0]) {
      const r = await api(`/api/import?list=${S.list}`, { method: 'POST', csv: true, body: await t.files[0].text() });
      await afterChange(`Imported ${r.imported} row(s).`);
    }
  } catch (err) {
    manageMsg(err.message, true);
    if (!$('#manageMsg')) alert(err.message);
  }
});
$('#search').addEventListener('input', onSearch);
$('#themeBtn').addEventListener('click', () => { setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); RENDER[S.tab](); });

(async function start() {
  let saved = null;
  try { saved = localStorage.getItem('theme'); } catch { /* ignore */ }
  setTheme(saved || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
  try {
    const c = await api('/api/config');
    S.cfg = c.config;
    S.meta = c.indicators;
    await loadLists();
  } catch (err) {
    S.offline = err.message;
  }
  showTab('dashboard');
  await refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
})();
