/* Wealth tracker: a static page that keeps its data as CSV files in a GitHub repo.
 *
 *   data/transactions.csv  id,date,account,ticker,shares,price,note   (sells have negative shares)
 *   data/valuations.csv    id,date,ticker,price,note                  (custom tickers' values)
 *   data/prices/<T>.csv    date,close        written daily by .github/workflows/prices.yml
 *   data/splits.csv        ticker,date,ratio written by the same workflow
 *
 * Every value that comes from the repo is escaped before it touches the DOM.
 */
{
const $ = id => document.getElementById(id);
const CFG_KEY = 'wt.cfg';
const PATHS = { txns: 'data/transactions.csv', vals: 'data/valuations.csv', splits: 'data/splits.csv', accts: 'data/accounts.csv', tax: 'data/tax.json' };
const HEAD = { txns: ['id','date','account','ticker','shares','price','note'], vals: ['id','date','ticker','price','note'], accts: ['account','tax'] };
const PRESET_ACCOUNTS = ['Traditional 401k','Roth 401k','Traditional IRA','Roth IRA','HSA','Brokerage','529','Cash'];
const COLORS = ['#1240e0','#12a37f','#e08a12','#b0249b','#0fa3d6','#6b4ce0','#c2261b','#5f7a12','#8a5a2b','#d14f8a'];

let cfg = loadCfg();
const S = { txns: [], vals: [], accts: [], taxCfg: {}, shas: {}, prices: {}, splits: {}, status: null, model: null };
const TAX_DEFAULT = { filing: 'single', otherIncome: 0, stateRate: 0, under59: true };
const TYPE_LABEL = { pretax: 'Pre-tax (Traditional)', roth: 'Roth', taxable: 'Taxable' };
let range = 'ALL', mode = 'total', side = 'buy', chart = null;

/* ---------- small helpers ---------- */
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money = (v, d = 0) => (v < 0 ? '−' : '') + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const num = v => (+v).toLocaleString('en-US', { maximumFractionDigits: 6 });
const pad = n => String(n).padStart(2, '0');
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; };
const dayMs = s => Date.UTC(+s.slice(0,4), +s.slice(5,7) - 1, +s.slice(8,10));
const msDay = ms => new Date(ms).toISOString().slice(0, 10); // UTC-based, matches dayMs
const newId = () => Math.random().toString(36).slice(2, 10);
const T = s => String(s || '').trim().toUpperCase();
const fileKey = t => T(t).replace(/[^A-Z0-9.\-]/g, '_'); // must match scripts/fetch_prices.py
const isCash = t => T(t) === '$CASH';
let toastTimer;
function toast(msg, ms = 3500) {
  const el = $('toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, ms);
}
function setStatus(msg) { $('status').textContent = msg; }

function loadCfg() { try { return JSON.parse(localStorage.getItem(CFG_KEY)) || null; } catch { return null; } }
function saveCfg(c) { cfg = c; try { localStorage.setItem(CFG_KEY, JSON.stringify(c)); } catch {} }

/* ---------- CSV ---------- */
function parseCSV(text, delim = ',') {
  const rows = []; let row = [], f = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i+1] === '"') { f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"' && f === '') q = true;
    else if (c === delim) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i+1] === '\n') i++;
      row.push(f); f = ''; if (row.some(x => x.trim() !== '')) rows.push(row); row = [];
    } else f += c;
  }
  row.push(f); if (row.some(x => x.trim() !== '')) rows.push(row);
  return rows;
}
function csvObjects(text) {
  const [h, ...rest] = parseCSV(text);
  if (!h) return [];
  const keys = h.map(x => x.trim());
  return rest.map(r => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}
const cell = v => { v = String(v ?? ''); return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const toCSV = (cols, rows) => [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\n') + '\n';

/* ---------- GitHub API ---------- */
const b64enc = str => { const b = new TextEncoder().encode(str); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const b64dec = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), c => c.charCodeAt(0)));

async function gh(path, opts = {}, accept = 'application/vnd.github+json') {
  const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}${path}`, {
    ...opts, cache: 'no-store',
    headers: { Accept: accept, Authorization: `Bearer ${cfg.token}`, 'X-GitHub-Api-Version': '2022-11-28', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!res.ok) { const e = new Error(`GitHub ${res.status}`); e.status = res.status; try { e.detail = (await res.json()).message; } catch {} throw e; }
  return res;
}
const ref = () => `ref=${encodeURIComponent(cfg.branch || 'main')}`;
async function getFile(path) {
  try {
    const j = await (await gh(`/contents/${path}?${ref()}`)).json();
    const text = j.content ? b64dec(j.content) : await (await gh(`/contents/${path}?${ref()}`, {}, 'application/vnd.github.raw+json')).text();
    return { text, sha: j.sha };
  } catch (e) { if (e.status === 404) return { text: '', sha: null }; throw e; }
}
async function putFile(path, text, sha, message) {
  const body = { message, content: b64enc(text), branch: cfg.branch || 'main' };
  if (sha) body.sha = sha;
  const j = await (await gh(`/contents/${path}`, { method: 'PUT', body: JSON.stringify(body) })).json();
  return j.content.sha;
}
/* Read-modify-write one CSV with a retry if someone else committed in between. */
async function updateCsv(kind, mutate, message) {
  for (let attempt = 0; ; attempt++) {
    const { text, sha } = attempt === 0 && S.shas[kind] !== undefined ? { text: null, sha: S.shas[kind] } : await getFile(PATHS[kind]);
    if (text !== null) S[kind] = csvObjects(text);
    const rows = mutate(S[kind].slice());
    try {
      S.shas[kind] = await putFile(PATHS[kind], toCSV(HEAD[kind], rows), sha, message);
      S[kind] = rows; return;
    } catch (e) {
      if ((e.status === 409 || e.status === 422) && attempt < 2) continue;
      throw e;
    }
  }
}

/* ---------- load ---------- */
async function load() {
  if (!cfg) { openSettings(); setStatus('Not connected'); return; }
  setStatus('Loading…');
  try {
    const [tx, va, sp, dir, st, ac, tc] = await Promise.all([
      getFile(PATHS.txns), getFile(PATHS.vals), getFile(PATHS.splits),
      gh(`/contents/data/prices?${ref()}`).then(r => r.json()).catch(e => { if (e.status === 404) return []; throw e; }),
      getFile('data/prices/_status.json'), getFile(PATHS.accts), getFile(PATHS.tax),
    ]);
    S.accts = csvObjects(ac.text); S.shas.accts = ac.sha;
    try { S.taxCfg = tc.text ? JSON.parse(tc.text) : {}; } catch { S.taxCfg = {}; }
    S.shas.tax = tc.sha; taxDirty = false;
    S.txns = csvObjects(tx.text); S.shas.txns = tx.sha;
    S.vals = csvObjects(va.text); S.shas.vals = va.sha;
    S.splits = {};
    for (const r of csvObjects(sp.text)) (S.splits[T(r.ticker)] ||= []).push([r.date, +r.ratio]);
    try { S.status = st.text ? JSON.parse(st.text) : null; } catch { S.status = null; }
    await loadPrices(Array.isArray(dir) ? dir : []);
    render();
  } catch (e) {
    console.error(e);
    if (e.status === 401) { setStatus('Token rejected'); toast('GitHub rejected the token. Check it in Settings.'); openSettings(); }
    else if (e.status === 404) { setStatus('Repo not found'); toast('Repository not found, or the token cannot see it.'); openSettings(); }
    else setStatus('Could not load: ' + (e.detail || e.message));
  }
}
async function loadPrices(listing) {
  const files = new Map(listing.filter(f => f.name.endsWith('.csv')).map(f => [f.name.slice(0, -4), f]));
  const wanted = [...new Set(S.txns.map(r => T(r.ticker)))].filter(t => files.has(fileKey(t)));
  S.prices = {};
  await Promise.all(wanted.map(async t => {
    const res = await gh(`/contents/${files.get(fileKey(t)).path}?${ref()}`, {}, 'application/vnd.github.raw+json');
    S.prices[t] = csvObjects(await res.text()).filter(r => r.date && r.close !== '' && isFinite(+r.close)).map(r => [r.date, +r.close]);
  }));
}

/* ---------- model: value of every account on every day ---------- */
function customSet() { return new Set(S.vals.map(v => T(v.ticker))); }

function buildModel() {
  const txns = S.txns.filter(r => /^\d{4}-\d\d-\d\d$/.test(r.date) && r.ticker && isFinite(+r.shares) && r.shares !== '')
    .map(r => ({ ...r, ticker: T(r.ticker), shares: +r.shares, price: r.price === '' ? NaN : +r.price }))
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  if (!txns.length) return null;
  const custom = customSet();
  const start = txns[0].date, end = todayISO() > txns[txns.length - 1].date ? todayISO() : txns[txns.length - 1].date;
  const days = []; for (let m = dayMs(start), e = dayMs(end); m <= e; m += 86400000) days.push(msDay(m));
  const N = days.length;

  // Split factor: shares entered on date d are worth splitFactor(t,d) "today-shares".
  const splitFactor = (t, d) => (S.splits[t] || []).reduce((f, [sd, r]) => sd > d ? f * r : f, 1);

  // Price series per ticker, forward-filled onto `days`.
  const tickers = [...new Set(txns.map(r => r.ticker))];
  const priceOf = {}, kind = {}, last = {};
  for (const t of tickers) {
    let pts;
    if (isCash(t)) { kind[t] = 'cash'; pts = [[start, 1]]; }
    else if (custom.has(t)) {
      kind[t] = 'custom';
      pts = S.vals.filter(v => T(v.ticker) === t && isFinite(+v.price) && v.price !== '').map(v => [v.date, +v.price]);
    } else if (S.prices[t]?.length) { kind[t] = 'market'; pts = S.prices[t]; }
    else { kind[t] = 'pending'; pts = []; }
    if (!pts.length) pts = txns.filter(r => r.ticker === t && isFinite(r.price)).map(r => [r.date, r.price]);
    pts = pts.slice().sort((a, b) => a[0] < b[0] ? -1 : 1);
    const arr = new Float64Array(N);
    let j = 0, cur = pts.length ? pts[0][1] : 0;
    for (let i = 0; i < N; i++) {
      while (j < pts.length && pts[j][0] <= days[i]) cur = pts[j++][1];
      arr[i] = cur;
    }
    priceOf[t] = arr;
    last[t] = pts.length ? pts[pts.length - 1] : null;
  }

  // Walk the days, applying transactions as they happen.
  const accounts = [...new Set(txns.map(r => r.account || 'Unassigned'))];
  const byAcct = Object.fromEntries(accounts.map(a => [a, new Float64Array(N)]));
  const pos = new Map(); // "acct\u0000ticker" -> shares (today basis)
  let k = 0;
  for (let i = 0; i < N; i++) {
    while (k < txns.length && txns[k].date <= days[i]) {
      const r = txns[k++], key = (r.account || 'Unassigned') + '\u0000' + r.ticker;
      const f = kind[r.ticker] === 'market' ? splitFactor(r.ticker, r.date) : 1;
      pos.set(key, (pos.get(key) || 0) + r.shares * f);
    }
    for (const [key, sh] of pos) {
      if (!sh) continue;
      const [a, t] = key.split('\u0000');
      byAcct[a][i] += sh * priceOf[t][i];
    }
  }
  const total = new Float64Array(N);
  for (const a of accounts) for (let i = 0; i < N; i++) total[i] += byAcct[a][i];

  const holdings = [...pos].filter(([, sh]) => Math.abs(sh) > 1e-9).map(([key, sh]) => {
    const [account, ticker] = key.split('\u0000');
    return { account, ticker, shares: sh, price: priceOf[ticker][N - 1], value: sh * priceOf[ticker][N - 1], kind: kind[ticker], asOf: last[ticker]?.[0] };
  });
  // Purchase lots (FIFO) and net money invested per account, for the tax estimate.
  const lots = new Map(), invested = {}, noBasis = new Set();
  for (const r of txns) {
    const a = r.account || 'Unassigned', key = a + '\u0000' + r.ticker;
    const f = kind[r.ticker] === 'market' ? splitFactor(r.ticker, r.date) : 1;
    if (isFinite(r.price)) invested[a] = (invested[a] || 0) + r.shares * r.price; else noBasis.add(r.ticker);
    if (!lots.has(key)) lots.set(key, []);
    const L = lots.get(key);
    if (r.shares > 0) L.push({ date: r.date, shares: r.shares * f, basis: isFinite(r.price) ? r.shares * r.price : 0 });
    else for (let rem = -r.shares * f; rem > 1e-9 && L.length;) {
      const l = L[0], take = Math.min(rem, l.shares);
      l.basis -= l.basis * take / l.shares; l.shares -= take; rem -= take;
      if (l.shares <= 1e-9) L.shift();
    }
  }
  const lotsByAcct = {};
  for (const [key, L] of lots) {
    const [a, t] = key.split('\u0000'), px = priceOf[t][N - 1];
    for (const l of L) (lotsByAcct[a] ||= []).push({ date: l.date, ticker: t, value: l.shares * px, basis: l.basis });
  }
  return { days, byAcct, total, accounts, holdings, kind, invested, lotsByAcct, noBasis };
}

/* ---------- render ---------- */
function render() {
  S.model = buildModel();
  fillLists(); renderChart(); renderHoldings(); renderTxns(); renderVals(); renderTaxes();
  const st = S.status;
  let msg = st?.updated ? 'Prices updated ' + new Date(st.updated).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'No prices fetched yet';
  if (st?.failed?.length) msg += ' · could not fetch ' + st.failed.join(', ');
  setStatus(msg);
}

function rangeStart(days) {
  const end = new Date(dayMs(days[days.length - 1])), d = new Date(end);
  if (range === 'ALL') return 0;
  if (range === 'YTD') d.setUTCMonth(0, 1);
  else if (range === '1M') d.setUTCMonth(d.getUTCMonth() - 1);
  else if (range === '6M') d.setUTCMonth(d.getUTCMonth() - 6);
  else d.setUTCFullYear(d.getUTCFullYear() - (range === '1Y' ? 1 : 5));
  const s = msDay(d.getTime()), i = days.findIndex(x => x >= s);
  return Math.max(0, i);
}

function renderChart() {
  const M = S.model;
  $('emptyMsg').hidden = !!M;
  if (!M) { $('total').textContent = '$0'; $('chg').textContent = '—'; if (chart) { chart.destroy(); chart = null; } return; }
  const i0 = rangeStart(M.days), N = M.days.length;
  const end = M.total[N - 1], begin = M.total[i0], diff = end - begin;
  $('total').textContent = money(end);
  $('chgLabel').textContent = range === 'ALL' ? 'Change since ' + fmtDate(M.days[i0], true) : 'Change, ' + range;
  $('chg').textContent = (diff >= 0 ? '+' : '') + money(diff) + (begin > 0 && range !== 'ALL' ? ` (${diff >= 0 ? '+' : ''}${(diff / begin * 100).toFixed(1)}%)` : '');
  $('chg').className = 'mid ' + (diff >= 0 ? 'up' : 'down');

  // Thin out long ranges to ~1000 points so phones stay smooth.
  const idx = []; const step = Math.max(1, Math.ceil((N - i0) / 1000));
  for (let i = i0; i < N; i += step) idx.push(i);
  if (idx[idx.length - 1] !== N - 1) idx.push(N - 1);
  const labels = idx.map(i => M.days[i]);
  const ink = getComputedStyle(document.body).color;
  const datasets = mode === 'total'
    ? [{ label: 'Total', data: idx.map(i => M.total[i]), borderColor: '#1240e0', backgroundColor: '#1240e033', fill: 'origin' }]
    : M.accounts.map((a, n) => ({ label: a, data: idx.map(i => M.byAcct[a][i]), borderColor: COLORS[n % COLORS.length], backgroundColor: COLORS[n % COLORS.length] + 'aa', fill: n ? '-1' : 'origin' }));
  datasets.forEach(d => Object.assign(d, { pointRadius: 0, borderWidth: 2, tension: 0 }));
  const short = labels.length && dayMs(labels[labels.length - 1]) - dayMs(labels[0]) < 200 * 86400000;
  const opts = {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    scales: {
      x: { ticks: { color: ink, maxTicksLimit: innerWidth < 600 ? 4 : 7, maxRotation: 0, callback(v) { return fmtDate(this.getLabelForValue(v), !short); } }, grid: { display: false } },
      y: { stacked: mode !== 'total', beginAtZero: true, ticks: { color: ink, callback: v => compact(v) }, grid: { color: '#8882' } },
    },
    plugins: {
      legend: { display: mode !== 'total', labels: { color: ink, boxWidth: 12 } },
      tooltip: { callbacks: { title: it => fmtDate(it[0].label, false, true), label: it => `${it.dataset.label}: ${money(it.parsed.y)}`,
        footer: it => mode === 'total' ? '' : 'Total: ' + money(it.reduce((s, x) => s + x.parsed.y, 0)) } },
    },
  };
  if (!window.Chart) return;
  if (chart) chart.destroy();
  chart = new Chart($('chart'), { type: 'line', data: { labels, datasets }, options: opts });
}
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function fmtDate(s, monthYear, full) {
  if (!s) return '';
  const y = s.slice(0, 4), m = MON[+s.slice(5, 7) - 1], d = +s.slice(8, 10);
  return full ? `${m} ${d}, ${y}` : monthYear ? `${m} ${y}` : `${m} ${d}`;
}
const compact = v => '$' + Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(v);

function renderHoldings() {
  const M = S.model, el = $('holdTable');
  if (!M || !M.holdings.length) { el.innerHTML = '<tr><td>No holdings yet.</td></tr>'; return; }
  const total = M.holdings.reduce((s, h) => s + h.value, 0);
  const groups = {};
  for (const h of M.holdings) (groups[h.account] ||= []).push(h);
  const tag = h => h.kind === 'custom' ? `<span class="tag">custom · ${esc(fmtDate(h.asOf, false, true))}</span>` : h.kind === 'pending' ? '<span class="tag">awaiting prices</span>' : '';
  let html = '<thead><tr><th>Ticker</th><th class="n">Shares</th><th class="n">Price</th><th class="n">Value</th><th class="n">Share</th></tr></thead><tbody>';
  for (const [a, hs] of Object.entries(groups).sort((x, y) => sum(y[1]) - sum(x[1]))) {
    html += `<tr class="sub"><td>${esc(a)}</td><td></td><td></td><td class="n">${money(sum(hs))}</td><td class="n">${pct(sum(hs), total)}</td></tr>`;
    for (const h of hs.sort((x, y) => y.value - x.value))
      html += `<tr><td>${esc(h.ticker)}${tag(h)}</td><td class="n">${num(h.shares)}</td><td class="n">${money(h.price, 2)}</td><td class="n">${money(h.value)}</td><td class="n">${pct(h.value, total)}</td></tr>`;
  }
  el.innerHTML = html + `<tr class="sub"><td>Total</td><td></td><td></td><td class="n">${money(total)}</td><td class="n">100%</td></tr></tbody>`;
}
const sum = hs => hs.reduce((s, h) => s + h.value, 0);
const pct = (v, t) => t ? (v / t * 100).toFixed(1) + '%' : '';

function renderTxns() {
  const q = $('txSearch').value.trim().toLowerCase();
  const rows = S.txns.filter(r => !q || [r.ticker, r.account, r.note, r.date].join(' ').toLowerCase().includes(q))
    .sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  const shown = rows.slice(0, 300);
  $('txTable').innerHTML = rows.length ? '<thead><tr><th>Date</th><th>Account</th><th>Ticker</th><th class="n">Shares</th><th class="n">Price</th><th>Note</th><th></th></tr></thead><tbody>' +
    shown.map(r => `<tr><td>${esc(r.date)}</td><td>${esc(r.account)}</td><td>${esc(r.ticker)}</td><td class="n ${+r.shares < 0 ? 'down' : ''}">${esc(num(r.shares))}</td><td class="n">${r.price === '' ? '' : esc(money(+r.price, 2))}</td><td>${esc(r.note)}</td><td><button class="x" data-del-tx="${esc(r.id)}">Delete</button></td></tr>`).join('') +
    (rows.length > shown.length ? `<tr><td colspan="7">${rows.length - shown.length} older rows not shown; filter to find them.</td></tr>` : '') + '</tbody>'
    : '<tr><td>No transactions.</td></tr>';
}
function renderVals() {
  const rows = S.vals.slice().sort((a, b) => a.date < b.date ? 1 : -1);
  $('valTable').innerHTML = rows.length ? '<thead><tr><th>Date</th><th>Ticker</th><th class="n">Value / share</th><th>Note</th><th></th></tr></thead><tbody>' +
    rows.map(r => `<tr><td>${esc(r.date)}</td><td>${esc(r.ticker)}</td><td class="n">${esc(money(+r.price, 2))}</td><td>${esc(r.note)}</td><td><button class="x" data-del-val="${esc(r.id)}">Delete</button></td></tr>`).join('') + '</tbody>'
    : '<tr><td>No valuations yet.</td></tr>';
}
function fillLists() {
  const opt = v => `<option value="${esc(v)}"></option>`;
  const accts = [...new Set([...S.txns.map(r => r.account).filter(Boolean), ...PRESET_ACCOUNTS])];
  $('accountList').innerHTML = accts.map(opt).join('');
  $('tickerList').innerHTML = [...new Set(S.txns.map(r => T(r.ticker)))].sort().map(opt).join('');
  $('customList').innerHTML = [...customSet()].sort().map(opt).join('');
}

/* ---------- writes ---------- */
async function guarded(btn, label, fn) {
  if (!cfg) { openSettings(); return; }
  const old = btn.textContent; btn.disabled = true; btn.textContent = label;
  try { await fn(); return true; }
  catch (e) { console.error(e); toast('Save failed: ' + (e.detail || e.message)); return false; }
  finally { btn.disabled = false; btn.textContent = old; }
}

// The price field takes a price per share or the transaction's total; we always store per share.
let priceMode = 'each';
try { if (localStorage.getItem('wt.priceMode') === 'total') priceMode = 'total'; } catch {}
function perSharePrice() {
  const v = Math.abs(parseNum($('txPrice').value)), sh = +$('txShares').value;
  if (!isFinite(v)) return NaN;
  return priceMode === 'total' ? (sh > 0 ? v / sh : NaN) : v;
}
const fmtPrice = v => '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
function showPriceCalc() {
  const p = perSharePrice(), sh = +$('txShares').value;
  $('txCalc').textContent = !isFinite(p) || !(sh > 0) ? '' :
    priceMode === 'total' ? `= ${fmtPrice(p)} per share` : `= ${money(p * sh, 2)} total`;
}
function setPriceMode(m) {
  priceMode = m;
  for (const b of $('priceMode').children) b.classList.toggle('on', b.dataset.p === m);
  $('txPriceLabel').textContent = m === 'total' ? 'Total amount' : 'Price per share';
  $('txPrice').placeholder = m === 'total' ? '2,500.00' : '250.00';
  try { localStorage.setItem('wt.priceMode', m); } catch {}
  showPriceCalc();
}
$('priceMode').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setPriceMode(b.dataset.p); });
for (const id of ['txPrice', 'txShares']) $(id).addEventListener('input', showPriceCalc);

$('txForm').addEventListener('submit', async e => {
  e.preventDefault();
  const ticker = T($('txTicker').value), shares = +$('txShares').value, raw = $('txPrice').value.trim();
  const custom = $('txCustom').checked;
  if (!ticker || !(shares > 0)) return toast('Enter a ticker and a positive number of shares.');
  let priceStr = '';
  if (raw) {
    const p = perSharePrice();
    if (!isFinite(p)) return toast('Price not understood: enter a number such as 1,234.56.');
    priceStr = String(+p.toFixed(6));
  }
  if (custom && priceStr === '') return toast('A custom ticker needs a price: it becomes its first valuation.');
  const row = { id: newId(), date: $('txDate').value, account: $('txAccount').value.trim(), ticker,
    shares: String(side === 'sell' ? -shares : shares), price: priceStr, note: $('txNote').value.trim() };
  const ok = await guarded($('txSubmit'), 'Saving…', async () => {
    if (custom && !S.vals.some(v => T(v.ticker) === ticker && v.date === row.date))
      await updateCsv('vals', rows => [...rows, { id: newId(), date: row.date, ticker, price: priceStr, note: 'from transaction' }], `Valuation ${ticker} ${row.date}`);
    await updateCsv('txns', rows => [...rows, row], `${side === 'sell' ? 'Sell' : 'Buy'} ${num(shares)} ${ticker} (${row.account})`);
  });
  if (!ok) return;
  ['txShares', 'txPrice', 'txNote'].forEach(id => $(id).value = ''); showPriceCalc();
  render(); toast(`Saved: ${side} ${num(shares)} ${ticker}`);
  if (!custom && !isCash(ticker) && !S.prices[ticker]) watchPrices('Fetching prices for ' + ticker + '…');
});
$('txTicker').addEventListener('input', () => { if (customSet().has(T($('txTicker').value))) $('txCustom').checked = true; });
$('side').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  side = b.dataset.s; for (const x of $('side').children) x.classList.toggle('on', x === b);
  $('txSubmit').textContent = side === 'sell' ? 'Save sale' : 'Save transaction';
});

$('valForm').addEventListener('submit', async e => {
  e.preventDefault();
  const row = { id: newId(), date: $('valDate').value, ticker: T($('valTicker').value), price: $('valPrice').value.trim(), note: $('valNote').value.trim() };
  if (S.prices[row.ticker]?.length && !confirmInline($('valSubmit'), `${row.ticker} has market prices. Save anyway? It will become a custom ticker.`)) return;
  const ok = await guarded($('valSubmit'), 'Saving…', () => updateCsv('vals', rows => [...rows, row], `Valuation ${row.ticker} ${row.date}`));
  if (!ok) return;
  ['valPrice', 'valNote'].forEach(id => $(id).value = '');
  render(); toast(`Saved valuation for ${row.ticker}`);
});
// The page may run where confirm() is blocked; ask by changing the button and needing a second tap.
function confirmInline(btn, msg) {
  if (btn.dataset.armed) { delete btn.dataset.armed; return true; }
  btn.dataset.armed = 1; toast(msg + ' Tap again to confirm.', 5000);
  setTimeout(() => delete btn.dataset.armed, 5000); return false;
}

document.addEventListener('click', async e => {
  const b = e.target.closest('[data-del-tx],[data-del-val]'); if (!b) return;
  if (!confirmInline(b, 'Delete this row?')) { b.textContent = 'Confirm'; setTimeout(() => b.textContent = 'Delete', 5000); return; }
  const kind = b.dataset.delTx ? 'txns' : 'vals', id = b.dataset.delTx || b.dataset.delVal;
  const ok = await guarded(b, '…', () => updateCsv(kind, rows => rows.filter(r => r.id !== id), `Delete ${kind === 'txns' ? 'transaction' : 'valuation'} ${id}`));
  if (ok) { render(); toast('Deleted'); }
});
$('txSearch').addEventListener('input', renderTxns);

/* ---------- price refresh via GitHub Actions ---------- */
let watching = false;
async function watchPrices(msg) {
  if (watching) return; watching = true;
  const since = Date.now() - 60000;
  setStatus(msg);
  try {
    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, i ? 8000 : 4000));
      const j = await (await gh('/actions/workflows/prices.yml/runs?per_page=3')).json();
      const run = (j.workflow_runs || []).find(r => Date.parse(r.created_at) >= since);
      if (run?.status === 'completed') {
        if (run.conclusion !== 'success') { toast('Price update failed on GitHub. Open the Actions tab of your repo for details.'); break; }
        await load(); toast('Prices updated'); return;
      }
    }
  } catch (e) { console.error(e); }
  finally { watching = false; }
  render();
}
$('refreshBtn').addEventListener('click', async () => {
  if (!cfg) return openSettings();
  const ok = await guarded($('refreshBtn'), 'Starting…', () => gh('/actions/workflows/prices.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: cfg.branch || 'main' }) }));
  if (ok) watchPrices('Fetching latest prices…');
});

/* ---------- import ---------- */
const FIELDS = {
  txns: [['date', 'Date', 1, /date|trade|settle|time/i], ['account', 'Account', 0, /account|acct|portfolio/i], ['ticker', 'Ticker', 1, /ticker|symbol|security|fund|holding|asset|stock/i],
    ['shares', 'Shares', 1, /share|quantity|qty|units/i], ['price', 'Price per share', 0, /price|nav|cost.?per/i], ['amount', 'Total amount (if no price)', 0, /amount|total|value|cost/i],
    ['type', 'Buy/sell column', 0, /type|action|side|activity/i], ['note', 'Note', 0, /note|memo|desc|comment/i]],
  vals: [['date', 'Date', 1, /date|as.?of/i], ['ticker', 'Ticker', 1, /ticker|symbol|security|fund|holding|asset|stock/i], ['price', 'Value per share', 1, /price|value|nav|valuation/i], ['note', 'Note', 0, /note|memo|desc|comment/i]],
};
const imp = { kind: 'txns', head: [], body: [], map: {}, out: [], bad: 0 };

function parseNum(s) {
  s = String(s ?? '').trim(); if (!s) return NaN;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s);
  const n = parseFloat(s.replace(/[^0-9.]/g, ''));
  return isFinite(n) ? (neg ? -n : n) : NaN;
}
function parseDate(s) {
  s = String(s ?? '').trim(); let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/))) {
    let y = +m[3]; if (y < 100) y += y < 70 ? 2000 : 1900;
    return `${y}-${pad(m[1])}-${pad(m[2])}`; // US month/day order
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) return msDay(Date.UTC(1899, 11, 30) + Math.floor(+s) * 86400000); // Excel serial
  const t = Date.parse(s);
  if (!isNaN(t)) { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`; }
  return null;
}
const validDate = d => d && /^\d{4}-\d\d-\d\d$/.test(d) && !isNaN(dayMs(d)) && msDay(dayMs(d)) === d;

function impParse() {
  const text = $('impText').value;
  const first = text.split(/\r?\n/, 1)[0] || '';
  const delim = first.includes('\t') ? '\t' : (first.split(';').length > first.split(',').length ? ';' : ',');
  const rows = parseCSV(text, delim);
  imp.head = (rows[0] || []).map(h => h.trim()); imp.body = rows.slice(1);
  const used = new Set(); imp.map = {};
  for (const [f, , , re] of FIELDS[imp.kind]) {
    const i = imp.head.findIndex((h, n) => !used.has(n) && re.test(h));
    if (i >= 0) { imp.map[f] = i; used.add(i); }
  }
  renderMap(); impNormalize();
}
function renderMap() {
  if (!imp.head.length) { $('impMap').innerHTML = ''; return; }
  const opts = sel => '<option value="">— none —</option>' + imp.head.map((h, i) => `<option value="${i}" ${sel === i ? 'selected' : ''}>${esc(h || 'Column ' + (i + 1))}</option>`).join('');
  $('impMap').innerHTML = FIELDS[imp.kind].map(([f, label, req]) => `<label>${esc(label)}${req ? ' *' : ''}<select data-f="${f}">${opts(imp.map[f])}</select></label>`).join('') +
    (imp.kind === 'txns' ? `<label>Account for rows without one<input id="impAcct" list="accountList" value="${esc($('impAcct')?.value || '')}" placeholder="Brokerage"></label>` : '') +
    `<label class="check wide"><input type="checkbox" id="impDedupe" checked> Skip rows that are already in the repo</label>`;
}
$('impMap').addEventListener('change', e => {
  if (e.target.dataset.f) { const v = e.target.value; if (v === '') delete imp.map[e.target.dataset.f]; else imp.map[e.target.dataset.f] = +v; }
  impNormalize();
});
$('impMap').addEventListener('input', e => { if (e.target.id === 'impAcct') impNormalize(); });

function impNormalize() {
  const g = (r, f) => imp.map[f] !== undefined ? (r[imp.map[f]] ?? '').trim() : '';
  const dedupe = $('impDedupe')?.checked ?? true;
  const exist = new Set(imp.kind === 'txns' ? S.txns.map(r => [r.date, T(r.ticker), r.account, +r.shares].join('|')) : S.vals.map(r => [r.date, T(r.ticker)].join('|')));
  imp.out = []; imp.bad = 0; let dup = 0; const preview = [];
  for (const r of imp.body) {
    const o = { date: parseDate(g(r, 'date')), ticker: T(g(r, 'ticker')), note: g(r, 'note') };
    let err = '';
    if (imp.kind === 'txns') {
      let sh = parseNum(g(r, 'shares')); const type = g(r, 'type');
      if (/sell|sold|redeem|withdraw|transfer.?out/i.test(type)) sh = -Math.abs(sh);
      else if (/buy|bought|purchase|reinvest|contribut|deposit|transfer.?in|vest|grant/i.test(type)) sh = Math.abs(sh);
      let price = parseNum(g(r, 'price'));
      const amt = parseNum(g(r, 'amount'));
      if (!isFinite(price) && isFinite(amt) && sh) price = Math.abs(amt / sh);
      Object.assign(o, { account: g(r, 'account') || $('impAcct')?.value.trim() || '', shares: sh, price });
      if (!isFinite(sh) || !sh) err = 'shares';
      if (!o.account) err = err || 'account';
    } else {
      o.price = parseNum(g(r, 'price'));
      if (!isFinite(o.price)) err = 'value';
    }
    if (!o.ticker) err = 'ticker';
    if (!validDate(o.date)) err = 'date';
    if (err) { imp.bad++; preview.push({ ...o, err, raw: r }); continue; }
    const key = imp.kind === 'txns' ? [o.date, o.ticker, o.account, o.shares].join('|') : [o.date, o.ticker].join('|');
    if (dedupe && exist.has(key)) { dup++; continue; }
    imp.out.push(o); preview.push(o);
  }
  // Tickers: let the user mark which ones are custom.
  if (imp.kind === 'txns') {
    const prev = new Set([...document.querySelectorAll('#impTickers input:checked')].map(x => x.value));
    const cs = customSet();
    const ts = [...new Set(imp.out.map(o => o.ticker))].filter(t => !isCash(t)).sort();
    $('impTickers').innerHTML = ts.length ? '<p class="hint">Tick tickers that have no market price (private stock, unlisted funds). Their transaction prices become valuations.</p>' +
      ts.map(t => `<label class="check"><input type="checkbox" value="${esc(t)}" ${cs.has(t) || prev.has(t) ? 'checked' : ''} ${cs.has(t) ? 'disabled' : ''}> ${esc(t)}${cs.has(t) ? ' (already custom)' : ''}</label>`).join('') : '';
  } else $('impTickers').innerHTML = '';
  const cols = imp.kind === 'txns' ? ['date', 'account', 'ticker', 'shares', 'price', 'note'] : ['date', 'ticker', 'price', 'note'];
  const show = preview.slice(0, 12);
  $('impPreview').innerHTML = imp.body.length ? `<p class="hint">${imp.out.length} rows ready${dup ? `, ${dup} already in the repo` : ''}${imp.bad ? `, <b class="down">${imp.bad} with problems</b> (skipped)` : ''}. First rows:</p>` +
    `<table><thead><tr>${cols.map(c => `<th>${c}</th>`).join('')}<th></th></tr></thead><tbody>` +
    show.map(o => `<tr class="${o.err ? 'bad' : ''}">${cols.map(c => `<td>${esc(typeof o[c] === 'number' ? (isFinite(o[c]) ? num(o[c]) : '') : o[c] ?? '')}</td>`).join('')}<td>${o.err ? 'bad ' + esc(o.err) : ''}</td></tr>`).join('') + '</tbody></table>' : '';
  $('impGo').disabled = !imp.out.length;
  $('impGo').textContent = imp.out.length ? `Import ${imp.out.length} rows` : 'Import';
}
$('impText').addEventListener('input', impParse);
$('impFile').addEventListener('change', async () => { const f = $('impFile').files[0]; if (f) { $('impText').value = await f.text(); impParse(); } });
$('impKind').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  imp.kind = b.dataset.k; for (const x of $('impKind').children) x.classList.toggle('on', x === b);
  impParse();
});
$('impGo').addEventListener('click', async () => {
  const out = imp.out.slice(), kind = imp.kind;
  const custom = new Set([...document.querySelectorAll('#impTickers input:checked:not(:disabled)')].map(x => x.value));
  const ok = await guarded($('impGo'), 'Importing…', async () => {
    if (kind === 'vals') {
      await updateCsv('vals', rows => [...rows, ...out.map(o => ({ id: newId(), date: o.date, ticker: o.ticker, price: String(o.price), note: o.note }))], `Import ${out.length} valuations`);
      return;
    }
    if (custom.size) {
      const have = new Set(S.vals.map(v => T(v.ticker) + '|' + v.date)), byKey = new Map();
      for (const o of out) if (custom.has(o.ticker) && isFinite(o.price) && !have.has(o.ticker + '|' + o.date)) byKey.set(o.ticker + '|' + o.date, o);
      const vals = [...byKey.values()].map(o => ({ id: newId(), date: o.date, ticker: o.ticker, price: String(+o.price.toFixed(6)), note: 'from import' }));
      if (vals.length) await updateCsv('vals', rows => [...rows, ...vals], `Import ${vals.length} valuations`);
    }
    await updateCsv('txns', rows => [...rows, ...out.map(o => ({ id: newId(), date: o.date, account: o.account, ticker: o.ticker,
      shares: String(+o.shares.toFixed(8)), price: isFinite(o.price) ? String(+o.price.toFixed(6)) : '', note: o.note }))], `Import ${out.length} transactions`);
  });
  if (!ok) return;
  $('impText').value = ''; $('impFile').value = ''; impParse();
  render(); toast(`Imported ${out.length} rows`);
  if (kind === 'txns') watchPrices('Fetching price history for imported tickers…');
});

/* ---------- taxes: "if I withdrew everything today" ---------- */
let taxDirty = false; // the tax form has unsaved edits

function acctType(a) { const r = S.accts.find(x => x.account === a); return r && TYPE_LABEL[r.tax] ? r.tax : Tax.guessType(a); }
function taxSettings() {
  return { filing: $('tFiling').value, otherIncome: Math.max(0, parseNum($('tOther').value) || 0),
    stateRate: Math.max(0, parseNum($('tState').value) || 0), under59: $('tUnder59').checked };
}
function fillTaxForm() {
  const c = { ...TAX_DEFAULT, ...S.taxCfg };
  $('tFiling').value = c.filing === 'mfj' ? 'mfj' : 'single';
  $('tOther').value = c.otherIncome || ''; $('tState').value = c.stateRate || ''; $('tUnder59').checked = !!c.under59;
}
function taxResult() {
  const M = S.model; if (!M || !window.Tax) return null;
  const types = {};
  for (const sel of document.querySelectorAll('#acctTypes select')) types[sel.dataset.a] = sel.value;
  const accts = M.accounts.map(a => ({ name: a, type: types[a] || acctType(a), value: M.byAcct[a][M.days.length - 1],
    invested: M.invested[a] || 0, lots: M.lotsByAcct[a] || [] })).filter(a => Math.abs(a.value) > 0.005);
  return Tax.estimate(accts, taxSettings(), todayISO());
}
function renderTaxes() {
  if (!taxDirty) fillTaxForm();
  const cur = {};
  if (taxDirty) for (const sel of document.querySelectorAll('#acctTypes select')) cur[sel.dataset.a] = sel.value;
  $('acctTypes').innerHTML = (S.model ? S.model.accounts : []).map(a => {
    const v = cur[a] || acctType(a), saved = S.accts.some(x => x.account === a);
    return `<label>${esc(a)}${saved ? '' : ' <span class="tag">guessed</span>'}<select data-a="${esc(a)}">` +
      Object.entries(TYPE_LABEL).map(([k, l]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${l}</option>`).join('') + '</select></label>';
  }).join('');
  drawTax();
}
function drawTax() {
  const r = taxResult();
  if (!r) { for (const id of ['keep', 'afterTax']) $(id).textContent = '—'; for (const id of ['taxBar', 'taxTable', 'taxAccts']) $(id).innerHTML = ''; return; }
  const st = taxSettings();
  $('afterTax').textContent = money(r.keep);
  $('keep').textContent = money(r.keep);
  $('keepSub').textContent = `of ${money(r.value)}, after about ${money(r.total)} in taxes and penalties (${pct(r.total, r.value)}).`;
  const parts = [['Kept', r.keep, 'k'], ['Federal income tax', r.incomeTax, 'i'], ['Federal capital gains tax', r.gainsTax, 'g'],
    ['Net investment income tax', r.niit, 'n'], ['State income tax', r.state, 's'], ['Early withdrawal penalty', r.penalty, 'p']];
  const why = {
    k: 'what would land in your bank account',
    i: [`${money(r.pre)} of pre-tax money`, st.under59 && r.rothEarnings > 0 ? `${money(r.rothEarnings)} of Roth earnings` : '',
        r.shortTerm > 0 ? `${money(r.shortTerm)} of short-term gains` : ''].filter(Boolean).join(', ') + ', taxed as income on top of your other income',
    g: `${money(Math.max(0, r.longTerm))} of long-term gains (held over a year), at 0, 15 or 20%`,
    n: '3.8% of investment gains above the income threshold',
    s: `${st.stateRate}% of the withdrawn income and gains`,
    p: st.under59 ? `10% of pre-tax money${r.rothEarnings > 0 ? ' and Roth earnings' : ''}, before age 59½` : 'none at 59½ or older',
  };
  $('taxBar').innerHTML = parts.filter(p => p[1] > 0.5).map(([l, v, c]) =>
    `<span class="c-${c}" style="width:${(v / r.value * 100).toFixed(2)}%" title="${esc(l)}: ${esc(money(v))}"></span>`).join('');
  $('taxTable').innerHTML = '<tbody>' + parts.map(([l, v, c]) =>
    `<tr><td><span class="dot c-${c}"></span>${esc(l)}<div class="hint">${esc(why[c])}</div></td><td class="n">${money(v)}</td></tr>`).join('') +
    `<tr class="sub"><td>Total value today</td><td class="n">${money(r.value)}</td></tr></tbody>`;
  $('taxAccts').innerHTML = '<thead><tr><th>Account</th><th>Type</th><th class="n">Value</th><th class="n">Gain or earnings</th></tr></thead><tbody>' +
    r.rows.map(a => `<tr><td>${esc(a.name)}</td><td>${esc(TYPE_LABEL[a.type])}</td><td class="n">${money(a.value)}</td><td class="n">` +
      (a.gain === null ? '—' : money(a.gain)) + (a.type === 'taxable' && Math.abs(a.shortTerm) > 0.5 ? ` <span class="hint">(${money(a.shortTerm)} short-term)</span>` : '') +
      '</td></tr>').join('') + '</tbody>';
  const nb = [...(S.model?.noBasis || [])].filter(t => !isCash(t));
  $('taxWarn').textContent = nb.length ? `No purchase price recorded for ${nb.join(', ')}: counted as cost $0, so the tax on them is overstated.` : '';
}
$('p-taxes').addEventListener('input', () => { taxDirty = true; drawTax(); });
$('p-taxes').addEventListener('change', () => { taxDirty = true; drawTax(); });
$('taxForm').addEventListener('submit', async e => {
  e.preventDefault();
  const out = taxSettings();
  const rows = [...document.querySelectorAll('#acctTypes select')].map(sel => ({ account: sel.dataset.a, tax: sel.value }));
  const ok = await guarded($('taxSave'), 'Saving…', async () => {
    await updateCsv('accts', old => [...old.filter(o => !rows.some(r => r.account === o.account)), ...rows], 'Set account tax types');
    await putJson(PATHS.tax, out, 'Update tax settings');
  });
  if (ok) { S.taxCfg = out; taxDirty = false; render(); toast('Saved for all your devices'); }
});
async function putJson(path, obj, message) {
  const text = JSON.stringify(obj, null, 1) + '\n';
  try { S.shas.tax = await putFile(path, text, S.shas.tax, message); }
  catch (e) {
    if (e.status !== 409 && e.status !== 422) throw e;
    S.shas.tax = (await getFile(path)).sha; S.shas.tax = await putFile(path, text, S.shas.tax, message);
  }
}

/* ---------- tabs, ranges, settings ---------- */
function bindSeg(id, attr, fn) {
  $(id).addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    for (const x of $(id).children) x.classList.toggle('on', x === b);
    fn(b.dataset[attr]);
  });
}
bindSeg('ranges', 'r', v => { range = v; renderChart(); });
bindSeg('modes', 'm', v => { mode = v; renderChart(); });
bindSeg('tabs', 't', v => { for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== 'p-' + v; });

function openSettings() {
  // On <name>.github.io, guess the owner; the data repo defaults to "wealth-tracker".
  const ghOwner = location.hostname.endsWith('.github.io') ? location.hostname.split('.')[0] : '';
  $('sOwner').value = cfg?.owner || ghOwner; $('sRepo').value = cfg?.repo || 'wealth-tracker'; $('sBranch').value = cfg?.branch || 'main'; $('sToken').value = cfg?.token || '';
  if (!$('settings').open) $('settings').showModal();
}
$('settingsBtn').addEventListener('click', openSettings);
$('setForm').addEventListener('submit', e => {
  if (e.submitter?.value !== 'save') return;
  saveCfg({ owner: $('sOwner').value.trim(), repo: $('sRepo').value.trim(), branch: $('sBranch').value.trim() || 'main', token: $('sToken').value.trim() });
  S.shas = {}; load();
});
$('sForget').addEventListener('click', () => {
  try { localStorage.removeItem(CFG_KEY); } catch {}
  cfg = null; $('settings').close(); toast('Token removed from this device'); setStatus('Not connected');
});

setPriceMode(priceMode);
const t0 = todayISO(); $('txDate').value = t0; $('valDate').value = t0;
let rz; addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(renderChart, 250); });
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', renderChart);
load();
}
