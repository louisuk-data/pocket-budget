'use strict';
const KEY = 'pocketbudget.v1';
const DEFAULT_CATS = ['Income', 'Rent', 'Bills', 'Groceries', 'Transport', 'Eating out', 'Shopping', 'Savings', 'Other'];
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const gbp = new Intl.NumberFormat('en-GB', {style: 'currency', currency: 'GBP'});
const fmt = p => gbp.format(p / 100);
const toPence = v => { const n = parseFloat(String(v).replace(/[£,\s]/g, '')); return isNaN(n) ? NaN : Math.round(n * 100); };
const uid = () => Math.random().toString(36).slice(2, 10);
const pad = n => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

let S = load();
let ym = today().slice(0, 7);
let tab = 'budget';
let entryType = 'debit';
let msg = '';

function defCalc() { return {salary: '', period: 'year', region: 'rUK', code: '1257L', pension: '', pmethod: 'net', plan: 'none', pgl: false, extras: []}; }
function load() {
  try { const s = JSON.parse(localStorage.getItem(KEY)); if (s && s.tx) { s.calc = Object.assign(defCalc(), s.calc || {}); return s; } } catch (e) {}
  return {tx: [], budgets: {}, bank: [], calc: defCalc()};
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { msg = 'Could not save: storage is full or blocked.'; } }

/* ---------- live bank connection (via your own Cloudflare Worker) ---------- */
// Kept apart from S so the passphrase never ends up in a backup file.
const LKEY = 'pocketbudget.live';
const defLive = () => ({url: '', key: '', lastSync: '', links: [], waiting: false});
let L = loadLive();
let banksList = [], banksTried = false, busy = false, lmsg = '';
function loadLive() { try { return Object.assign(defLive(), JSON.parse(localStorage.getItem(LKEY)) || {}); } catch (e) { return defLive(); } }
function saveLive() { try { localStorage.setItem(LKEY, JSON.stringify(L)); } catch (e) {} }
const liveReady = () => !!(L.url && L.key);
async function api(path, opts = {}) {
  if (!liveReady()) throw new Error('Add your bank bridge address and passphrase in Settings first.');
  let r;
  try {
    r = await fetch(L.url.replace(/\/+$/, '') + path, {method: opts.method || 'GET', headers: opts.body ? {'X-Pocket-Key': L.key, 'Content-Type': 'application/json'} : {'X-Pocket-Key': L.key}, body: opts.body ? JSON.stringify(opts.body) : undefined});
  } catch (e) { throw new Error('Could not reach your bank bridge. Check the address and your internet connection.'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `Bank bridge error ${r.status}`);
  return d;
}
async function run(fn) {
  if (busy) return;
  // Read the form before re-rendering, which replaces the inputs.
  const form = {url: $('#lv-url')?.value, key: $('#lv-key')?.value, bank: $('#lv-bank')?.value};
  busy = true; lmsg = 'Working…'; render();
  try { lmsg = (await fn(form)) || ''; } catch (e) { lmsg = e.message; }
  busy = false; render();
}
async function refreshStatus() {
  const before = JSON.stringify(L.links);
  const d = await api('/status'); L.links = d.links || [];
  const changed = JSON.stringify(L.links) !== before;
  if (changed) L.waiting = false;
  saveLive(); return changed;
}
async function loadBanks() { banksTried = true; const d = await api('/banks?country=GB'); banksList = d.banks || []; }
const dateKey = b => `${b.date}|${b.amount}`;
async function syncBank() {
  const from = L.lastSync ? new Date(new Date(L.lastSync) - 10 * 864e5).toISOString().slice(0, 10) : '';
  const d = await api('/transactions' + (from ? `?from=${from}` : ''));
  const have = new Set(S.bank.map(b => b.id));
  // Lines already imported from a CSV are not added twice.
  const pool = {};
  S.bank.filter(b => b.src !== 'live').forEach(b => { pool[dateKey(b)] = (pool[dateKey(b)] || 0) + 1; });
  let added = 0, dup = 0;
  for (const l of d.lines || []) {
    if (have.has(l.id)) continue;
    if (pool[dateKey(l)]) { pool[dateKey(l)]--; dup++; continue; }
    S.bank.push({id: l.id, date: l.date, desc: l.desc, amount: l.amount, txId: null, src: 'live', account: l.account}); have.add(l.id); added++;
  }
  const matched = autoMatch();
  L.lastSync = new Date().toISOString(); saveLive(); save();
  let m = `Synced: ${added} new line${added === 1 ? '' : 's'}, matched ${matched} automatically.`;
  if (dup) m += ` ${dup} ${dup === 1 ? 'was' : 'were'} already in from a statement file.`;
  if (d.problems && d.problems.length) m += ' ' + d.problems.join(' ');
  return m;
}
const ago = iso => { if (!iso) return 'never'; const m = Math.round((Date.now() - new Date(iso)) / 6e4); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleDateString('en-GB'); };
const ukDate = iso => iso ? new Date(iso).toLocaleDateString('en-GB') : '';

function shiftMonth(n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  ym = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  render();
}
const monthName = s => new Date(s + '-01T12:00:00').toLocaleDateString('en-GB', {month: 'long', year: 'numeric'});
const inMonth = d => d && d.slice(0, 7) === ym;
const cats = () => [...new Set([...DEFAULT_CATS, ...Object.keys(S.budgets), ...S.tx.map(t => t.cat)])].filter(Boolean);
const dayDiff = (a, b) => Math.abs((new Date(a + 'T12:00:00') - new Date(b + 'T12:00:00')) / 864e5);

/* ---------- reconcile ---------- */
function autoMatch() {
  let n = 0;
  const free = S.tx.filter(t => !t.bankId);
  for (const b of S.bank.filter(b => !b.txId)) {
    const type = b.amount < 0 ? 'debit' : 'credit';
    const abs = Math.abs(b.amount);
    let best = null, bd = 99;
    for (const t of free) {
      if (t.bankId || t.type !== type || t.amount !== abs) continue;
      const dd = dayDiff(t.date, b.date);
      if (dd <= 5 && dd < bd) { best = t; bd = dd; }
    }
    if (best) { best.bankId = b.id; b.txId = best.id; n++; }
  }
  return n;
}
function link(bankId, txId) {
  const b = S.bank.find(x => x.id === bankId), t = S.tx.find(x => x.id === txId);
  if (b && t) { b.txId = t.id; t.bankId = b.id; }
}

function parseCSV(text) {
  const rows = []; let row = [], cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}
function parseDate(s) {
  s = String(s).trim();
  let m = s.match(/(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${pad(m[2])}-${pad(m[1])}`; }
  return null;
}
function importCSV(text) {
  const rows = parseCSV(text);
  if (rows.length < 2) return 'That file has no rows.';
  const h = rows[0].map(x => x.trim().toLowerCase());
  const find = re => h.findIndex(x => re.test(x));
  const iDate = find(/date/), iDesc = find(/desc|detail|reference|payee|name|narrative/);
  const iAmt = find(/^amount|value/), iOut = find(/paid out|money out|debit|withdraw/), iIn = find(/paid in|money in|credit|deposit/);
  if (iDate < 0 || (iAmt < 0 && iOut < 0 && iIn < 0)) return 'Could not find Date and Amount columns. Check the first row has headings.';
  let added = 0, skipped = 0;
  // Lines already pulled in by the live bank connection are not added twice.
  const pool = {};
  S.bank.filter(b => b.src === 'live').forEach(b => { pool[dateKey(b)] = (pool[dateKey(b)] || 0) + 1; });
  for (const r of rows.slice(1)) {
    const date = parseDate(r[iDate]); if (!date) { skipped++; continue; }
    let amt;
    if (iAmt >= 0) amt = toPence(r[iAmt]);
    else { const o = toPence(r[iOut] || '0') || 0, i = toPence(r[iIn] || '0') || 0; amt = i - o; }
    if (isNaN(amt) || amt === 0) { skipped++; continue; }
    const desc = (iDesc >= 0 ? r[iDesc] : '').trim();
    const id = `${date}|${amt}|${desc}`;
    if (S.bank.some(b => b.id === id)) { skipped++; continue; }
    const k = `${date}|${amt}`;
    if (pool[k]) { pool[k]--; skipped++; continue; }
    S.bank.push({id, date, desc, amount: amt, txId: null}); added++;
  }
  const matched = autoMatch(); save();
  return `Imported ${added} lines, matched ${matched} automatically, skipped ${skipped}.`;
}

/* ---------- views ---------- */
function budgetView() {
  const tx = S.tx.filter(t => inMonth(t.date));
  const inc = tx.filter(t => t.type === 'credit').reduce((a, t) => a + t.amount, 0);
  const out = tx.filter(t => t.type === 'debit').reduce((a, t) => a + t.amount, 0);
  const net = inc - out;
  let h = `<div class="hero"><small>Left this month</small><div class="big">${fmt(net)}</div><div class="trio"><div><b>${fmt(inc)}</b><span>Money in</span></div><div><b>${fmt(out)}</b><span>Money out</span></div><div><b>${inc ? Math.max(0, Math.round(net / inc * 100)) : 0}%</b><span>Kept</span></div></div></div>`;
  h += '<div class="card"><h2>Spending by category</h2>';
  const spend = {};
  tx.filter(t => t.type === 'debit').forEach(t => spend[t.cat] = (spend[t.cat] || 0) + t.amount);
  const list = cats().filter(c => c !== 'Income');
  for (const c of list) {
    const b = S.budgets[c] || 0, s = spend[c] || 0;
    const pct = b ? Math.min(100, Math.round(s / b * 100)) : (s ? 100 : 0);
    h += `<div class="row" style="display:block"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><div>${esc(c)}<small>${fmt(s)} spent${b ? ' of ' + fmt(b) : ''}</small></div><input class="budin" data-bud="${esc(c)}" inputmode="decimal" placeholder="Budget" value="${b ? (b / 100).toFixed(2) : ''}" aria-label="Monthly budget for ${esc(c)}"></div><div class="bar"><i class="${b && s > b ? 'over' : ''}" style="width:${pct}%"></i></div></div>`;
  }
  h += '</div>';
  const prev = new Date(ym.split('-')[0], ym.split('-')[1] - 2, 1);
  const pym = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`;
  const nRec = S.tx.filter(t => t.recurring && t.date.slice(0, 7) === pym).length;
  h += `<div class="card"><h2>Monthly routine</h2><p style="margin:0 0 10px;color:var(--muted)">Copy last month's repeating items (rent, bills, pay) into this month.</p><button class="btn" id="copy">Copy ${nRec} repeating item${nRec === 1 ? '' : 's'} from last month</button></div>`;
  return h;
}

function txView() {
  const catOpts = cats().map(c => `<option>${esc(c)}</option>`).join('');
  let h = `<div class="card"><h2>Add entry</h2>
  <div class="seg"><button data-type="debit" class="${entryType === 'debit' ? 'on' : ''}">Debit (out)</button><button data-type="credit" class="${entryType === 'credit' ? 'on' : ''}">Credit (in)</button></div>
  <div class="grid2"><label>Amount (£)<input id="f-amt" inputmode="decimal" placeholder="0.00"></label><label>Date<input id="f-date" type="date" value="${inMonth(today()) ? today() : ym + '-01'}"></label></div>
  <label>Description<input id="f-desc" placeholder="e.g. Rent, Tesco, Salary"></label>
  <label>Category<select id="f-cat">${catOpts}</select></label>
  <label style="display:flex;gap:8px;align-items:center"><input id="f-rec" type="checkbox" style="width:auto"> Repeats every month</label>
  <button class="btn" id="add">Add</button></div>`;
  const tx = S.tx.filter(t => inMonth(t.date)).sort((a, b) => a.date < b.date ? 1 : -1);
  h += '<div class="card"><h2>This month</h2>';
  if (!tx.length) h += '<div class="empty">Nothing yet. Add your first entry above.</div>';
  for (const t of tx) {
    h += `<div class="row"><div class="l"><div>${esc(t.desc || t.cat)}${t.bankId ? '<span class="chip ok">Matched</span>' : '<span class="chip">Planned</span>'}${t.recurring ? '<span class="chip">Monthly</span>' : ''}</div><small>${t.date.slice(8)}/${t.date.slice(5, 7)} · ${esc(t.cat)}</small></div><div style="text-align:right"><div class="amt ${t.type === 'credit' ? 'good' : ''}">${t.type === 'credit' ? '+' : '−'}${fmt(t.amount)}</div><button class="btn alt sm" data-del="${t.id}">Delete</button></div></div>`;
  }
  return h + '</div>';
}

function recView() {
  const bank = S.bank.filter(b => inMonth(b.date)).sort((a, b) => a.date < b.date ? 1 : -1);
  const un = bank.filter(b => !b.txId);
  const planned = S.tx.filter(t => inMonth(t.date) && !t.bankId);
  let h = '';
  if (L.links.length) h += `<div class="card"><h2>Live bank feed</h2><p style="margin:0 0 10px;color:var(--muted)">${esc(L.links.map(l => l.bank).join(', '))} · last synced ${ago(L.lastSync)}</p><button class="btn" data-lv="sync" ${busy ? 'disabled' : ''}>${busy ? 'Syncing…' : 'Sync from bank'}</button>${lmsg ? `<p class="warn">${esc(lmsg)}</p>` : ''}</div>`;
  h += `<div class="card"><h2>Import bank statement</h2><p style="margin:0 0 10px;color:var(--muted)">Download a CSV from your bank's app or website and pick it here. Nothing leaves your phone.</p><input type="file" id="csv" accept=".csv,text/csv"><div class="acts"><button class="btn alt sm" id="rematch">Re-run matching</button></div>${msg ? `<p class="warn">${esc(msg)}</p>` : ''}</div>`;
  h += `<div class="card"><div class="sum"><div><b>${bank.length - un.length}</b><span>Matched</span></div><div><b class="${un.length ? 'warn' : ''}">${un.length}</b><span>Not in budget</span></div><div><b class="${planned.length ? 'warn' : ''}">${planned.length}</b><span>Not yet seen</span></div></div></div>`;
  h += '<div class="card"><h2>On your statement, not in your budget</h2>';
  if (!un.length) h += '<div class="empty">All clear.</div>';
  for (const b of un) {
    const type = b.amount < 0 ? 'debit' : 'credit';
    const opts = planned.filter(t => t.type === type).map(t => `<option value="${t.id}">${esc(t.desc || t.cat)} ${fmt(t.amount)} (${t.date.slice(8)}/${t.date.slice(5, 7)})</option>`).join('');
    h += `<div class="row" style="display:block"><div style="display:flex;justify-content:space-between;gap:10px"><div class="l"><div>${esc(b.desc || 'Bank line')}</div><small>${b.date.slice(8)}/${b.date.slice(5, 7)}${b.account ? ' · ' + esc(b.account) : ''}</small></div><div class="amt ${b.amount > 0 ? 'good' : ''}">${b.amount > 0 ? '+' : '−'}${fmt(Math.abs(b.amount))}</div></div><div class="acts"><button class="btn sm" data-addbank="${esc(b.id)}">Add to budget</button>${opts ? `<select data-pick="${esc(b.id)}" style="width:auto;max-width:55%"><option value="">Match to…</option>${opts}</select>` : ''}</div></div>`;
  }
  h += '</div><div class="card"><h2>In your budget, not on the statement yet</h2>';
  if (!planned.length) h += '<div class="empty">All clear.</div>';
  for (const t of planned) h += `<div class="row"><div class="l"><div>${esc(t.desc || t.cat)}</div><small>${t.date.slice(8)}/${t.date.slice(5, 7)}</small></div><div class="amt">${t.type === 'credit' ? '+' : '−'}${fmt(t.amount)}</div></div>`;
  return h + '</div>';
}

function setView() {
  return `<div class="card"><h2>Backup</h2><p style="margin:0 0 10px;color:var(--muted)">Your data lives only on this phone. Save a backup now and then.</p><div class="acts"><button class="btn" id="export">Save backup</button></div><div class="acts"><button class="btn alt sm" id="copybk">Copy backup text</button></div><label style="margin-top:12px">Restore from backup file<input type="file" id="restore" accept=".json,application/json"></label><label>Or paste backup text<textarea id="pastebk" rows="3" placeholder="Paste backup text here"></textarea></label><button class="btn alt sm" id="pasterestore">Restore from text</button>${msg ? `<p class="warn">${esc(msg)}</p>` : ''}</div>
  ${liveView()}
  <div class="card"><h2>Danger zone</h2><button class="btn alt" id="wipe">Delete all data</button></div>`;
}

function liveView() {
  let h = `<div class="card"><h2>Live bank connection</h2><p style="margin:0 0 10px;color:var(--muted)">Pulls your bank transactions into Reconcile through your own bank bridge (a free Cloudflare Worker using Enable Banking). The passphrase stays on this device and is not saved in backups.</p>
  <label>Bridge address<input id="lv-url" inputmode="url" autocapitalize="off" spellcheck="false" placeholder="https://pocket-bank.yourname.workers.dev" value="${esc(L.url)}"></label>
  <label>Passphrase<input id="lv-key" type="password" autocomplete="off" value="${esc(L.key)}"></label>
  <button class="btn alt sm" data-lv="save" ${busy ? 'disabled' : ''}>Save and check</button>`;
  if (liveReady()) {
    for (const l of L.links) {
      h += `<div class="row"><div class="l"><div>${esc(l.bank)}<span class="chip ok">Connected</span></div><small>${l.accounts.map(a => esc(a.name + (a.last4 ? ' ••' + a.last4 : ''))).join(', ') || 'No accounts shared'}${l.valid_until ? ' · access until ' + ukDate(l.valid_until) : ''}</small></div></div>`;
    }
    if (L.waiting) h += `<p class="warn">Finished logging in to your bank? <button class="btn alt sm" data-lv="status">Check connection</button></p>`;
    const opts = banksList.map(b => `<option>${esc(b.name)}</option>`).join('');
    h += `<h2 style="margin-top:16px">${L.links.length ? 'Add or renew a bank' : 'Connect a bank'}</h2>`;
    h += banksList.length
      ? `<label>Bank<select id="lv-bank"><option value="">Choose your bank…</option>${opts}</select></label><button class="btn" data-lv="connect" ${busy ? 'disabled' : ''}>Connect</button>`
      : `<button class="btn alt sm" data-lv="banks" ${busy ? 'disabled' : ''}>Load bank list</button>`;
    if (L.links.length) h += `<div class="acts"><button class="btn sm" data-lv="sync" ${busy ? 'disabled' : ''}>Sync now</button><button class="btn alt sm" data-lv="disconnect" ${busy ? 'disabled' : ''}>Disconnect all</button></div><p class="note">Last synced ${ago(L.lastSync)}.</p>`;
  }
  if (lmsg) h += `<p class="warn">${esc(lmsg)}</p>`;
  return h + '</div>';
}


/* ---------- take-home calculator (UK 2026/27) ---------- */
const OPT = (list, cur) => list.map(([v, l]) => `<option value="${v}" ${String(cur) === v ? 'selected' : ''}>${esc(l)}</option>`).join('');
const num = v => { const x = parseFloat(String(v).replace(/[£,\s]/g, '')); return isNaN(x) ? 0 : x; };
const EVERY = {month: 12, week: 52, year: 1};
const SL_THRESH = {'1': 26900, '2': 29385, '4': 33795, '5': 25000};

function takeHome(c) {
  let G = num(c.salary) * (EVERY[c.period] || 1);
  if (G <= 0) return null;
  const pen = G * num(c.pension) / 100;
  let sac = 0, netpay = 0, ras = 0;
  if (c.pmethod === 'sacrifice') sac = pen; else if (c.pmethod === 'net') netpay = pen; else ras = pen;
  let preX = 0, postX = 0;
  for (const e of c.extras) { const a = num(e.amount) * (EVERY[e.every] || 1); if (e.pre) preX += a; else postX += a; }
  const niBase = Math.max(0, G - sac - preX);
  const income = Math.max(0, G - sac - netpay - preX);
  let PA = 12570, flat = null, taper = true, note = '';
  const code = String(c.code || '').trim().toUpperCase();
  let m;
  if (!code || code === '1257L') { /* standard */ }
  else if ((m = code.match(/^(\d{1,4})L$/))) { PA = +m[1] * 10; taper = false; }
  else if (code === '0T') { PA = 0; taper = false; }
  else if (code === 'BR') { flat = 0.20; taper = false; }
  else if (code === 'D0') { flat = 0.40; taper = false; }
  else if (code === 'D1') { flat = 0.45; taper = false; }
  else note = 'Tax code not recognised, so the standard allowance is used.';
  if (taper && income > 100000) PA = Math.max(0, 12570 - (income - 100000) / 2);
  const taxable = Math.max(0, income - PA);
  const bands = c.region === 'scot'
    ? [[3967, .19], [16956, .20], [31092, .21], [62430, .42], [125140, .45], [Infinity, .48]]
    : [[37700, .20], [125140, .40], [Infinity, .45]];
  let tax = 0;
  if (flat !== null) tax = income * flat;
  else { let lo = 0; for (const [hi, r] of bands) { if (taxable > lo) tax += (Math.min(taxable, hi) - lo) * r; lo = hi; } }
  const ni = Math.max(0, Math.min(niBase, 50270) - 12570) * .08 + Math.max(0, niBase - 50270) * .02;
  let sl = 0;
  if (SL_THRESH[c.plan]) sl += Math.max(0, niBase - SL_THRESH[c.plan]) * .09;
  if (c.pgl) sl += Math.max(0, niBase - 21000) * .06;
  const penCost = sac + netpay + ras * 0.8;
  const net = G - tax - ni - sl - penCost - preX - postX;
  return {G, tax, ni, sl, penCost, other: preX + postX, net, note, rate: (tax + ni) / G};
}

function calcView() {
  const c = S.calc;
  const ex = c.extras.map(e => `<div class="row"><div class="l"><div>${esc(e.name || 'Deduction')}</div><small>${fmt(Math.round(num(e.amount) * 100))} ${e.every}${e.pre ? ' · before tax' : ' · after tax'}</small></div><button class="btn alt sm" data-xdel="${e.id}">Remove</button></div>`).join('');
  return `<div class="card"><h2>Your pay</h2>
  <div class="grid2"><label>Gross pay (£)<input data-c="salary" inputmode="decimal" placeholder="e.g. 45000" value="${esc(c.salary)}"></label>
  <label>Per<select data-c="period">${OPT([['year', 'Year'], ['month', 'Month'], ['week', 'Week']], c.period)}</select></label></div>
  <div class="grid2"><label>Where you pay tax<select data-c="region">${OPT([['rUK', 'England, Wales, N. Ireland'], ['scot', 'Scotland']], c.region)}</select></label>
  <label>Tax code<input data-c="code" value="${esc(c.code)}" autocapitalize="characters"></label></div></div>
  <div class="card"><h2>Deductions</h2>
  <div class="grid2"><label>Pension (% of pay)<input data-c="pension" inputmode="decimal" placeholder="e.g. 5" value="${esc(c.pension)}"></label>
  <label>Pension type<select data-c="pmethod">${OPT([['net', 'Before tax (net pay)'], ['sacrifice', 'Salary sacrifice'], ['ras', 'After tax (relief at source)']], c.pmethod)}</select></label></div>
  <label>Student loan<select data-c="plan">${OPT([['none', 'None'], ['1', 'Plan 1'], ['2', 'Plan 2'], ['4', 'Plan 4'], ['5', 'Plan 5']], c.plan)}</select></label>
  <label class="check"><input type="checkbox" data-c="pgl" ${c.pgl ? 'checked' : ''}> Postgraduate loan</label>
  <h2 style="margin-top:16px">Other deductions</h2>${ex || '<div class="empty" style="padding:8px 0">None added. Add things like cycle to work, union fees or health cover.</div>'}
  <div class="grid2" style="margin-top:10px"><label>Name<input id="x-name" placeholder="e.g. Cycle to work"></label><label>Amount (£)<input id="x-amt" inputmode="decimal" placeholder="0.00"></label></div>
  <div class="grid2"><label>Taken<select id="x-every">${OPT([['month', 'Monthly'], ['week', 'Weekly'], ['year', 'Yearly']], 'month')}</select></label>
  <label class="check" style="margin-top:22px"><input type="checkbox" id="x-pre"> Before tax</label></div>
  <button class="btn alt" id="x-add" style="width:100%">Add deduction</button></div>
  <div id="calcOut"></div>`;
}

function calcOut() {
  const el = $('#calcOut'); if (!el) return;
  const r = takeHome(S.calc);
  if (!r) { el.innerHTML = '<div class="card"><div class="empty">Enter your gross pay to see your take-home.</div></div>'; return; }
  const p = x => fmt(Math.round(x * 100));
  const parts = [['Take-home', r.net, 'var(--c1)'], ['Income tax', r.tax, 'var(--c2)'], ['National Insurance', r.ni, 'var(--c3)'], ['Student loan', r.sl, 'var(--c4)'], ['Pension', r.penCost, 'var(--c5)'], ['Other deductions', r.other, 'var(--c6)']].filter(x => x[1] > 0.005 || x[0] === 'Take-home');
  const C = 2 * Math.PI * 54; let acc = 0;
  const segs = parts.map(([n, v, col]) => { const len = Math.max(0, v) / r.G * C; const s = `<circle cx="70" cy="70" r="54" fill="none" stroke="${col}" stroke-width="18" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-acc}" transform="rotate(-90 70 70)"/>`; acc += len; return s; }).join('');
  el.innerHTML = `<div class="hero"><small>Take-home pay</small><div class="big">${p(r.net / 12)}<span style="font-size:16px;font-weight:500"> / month</span></div>
  <div class="trio"><div><b>${p(r.net)}</b><span>Per year</span></div><div><b>${p(r.net / 52)}</b><span>Per week</span></div><div><b>${Math.round(r.rate * 100)}%</b><span>Tax and NI</span></div></div></div>
  <div class="card"><h2>Where your pay goes</h2><div class="donut"><svg viewBox="0 0 140 140" role="img" aria-label="Pay breakdown"><circle cx="70" cy="70" r="54" fill="none" stroke="var(--field)" stroke-width="18"/>${segs}</svg>
  <div class="legend">${parts.map(([n, v, col]) => `<div><i style="background:${col}"></i>${n}<b>${p(v)}</b></div>`).join('')}</div></div>
  ${r.note ? `<p class="note warn">${esc(r.note)}</p>` : ''}
  <p class="note">Yearly figures. Based on 2026/27 UK rates. An estimate, not payroll advice. Check your payslip.</p></div>
  <button class="btn" id="to-budget">Add ${p(r.net / 12)} a month to my budget</button>`;
  $('#to-budget').onclick = () => {
    const amount = Math.round(r.net / 12 * 100);
    S.tx.push({id: uid(), date: `${ym}-28`, desc: 'Salary (take-home)', amount, type: 'credit', cat: 'Income', recurring: true, bankId: null});
    autoMatch(); save(); tab = 'tx'; render();
  };
}

function render() {
  $('#month').textContent = monthName(ym);
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $('#view').innerHTML = {budget: budgetView, tx: txView, calc: calcView, rec: recView, set: setView}[tab]();
  wire();
  calcOut();
}

function wire() {
  document.querySelectorAll('[data-c]').forEach(el => {
    const h = () => { S.calc[el.dataset.c] = el.type === 'checkbox' ? el.checked : el.value; save(); calcOut(); };
    el.addEventListener('input', h); el.addEventListener('change', h);
  });
  const xa = $('#x-add');
  if (xa) xa.onclick = () => {
    const amt = num($('#x-amt').value);
    if (amt <= 0) { alert('Enter an amount.'); return; }
    S.calc.extras.push({id: uid(), name: $('#x-name').value.trim(), amount: amt, every: $('#x-every').value, pre: $('#x-pre').checked});
    save(); render();
  };
  document.querySelectorAll('[data-xdel]').forEach(b => b.onclick = () => { S.calc.extras = S.calc.extras.filter(e => e.id !== b.dataset.xdel); save(); render(); });
  document.querySelectorAll('[data-bud]').forEach(i => i.onchange = () => {
    const p = toPence(i.value); if (isNaN(p) || p <= 0) delete S.budgets[i.dataset.bud]; else S.budgets[i.dataset.bud] = p;
    save(); render();
  });
  document.querySelectorAll('[data-type]').forEach(b => b.onclick = () => { entryType = b.dataset.type; render(); });
  const add = $('#add');
  if (add) add.onclick = () => {
    const amount = toPence($('#f-amt').value), date = $('#f-date').value;
    if (isNaN(amount) || amount <= 0 || !date) { alert('Enter an amount and a date.'); return; }
    S.tx.push({id: uid(), date, desc: $('#f-desc').value.trim(), amount, type: entryType, cat: entryType === 'credit' && $('#f-cat').value === 'Other' ? 'Income' : $('#f-cat').value, recurring: $('#f-rec').checked, bankId: null});
    autoMatch(); save(); render();
  };
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
    const t = S.tx.find(x => x.id === b.dataset.del);
    if (t && t.bankId) { const bk = S.bank.find(x => x.id === t.bankId); if (bk) bk.txId = null; }
    S.tx = S.tx.filter(x => x.id !== b.dataset.del); save(); render();
  });
  const copy = $('#copy');
  if (copy) copy.onclick = () => {
    const [y, m] = ym.split('-').map(Number);
    const prev = new Date(y, m - 2, 1), pym = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`;
    const last = new Date(y, m, 0).getDate();
    let n = 0;
    S.tx.filter(t => t.recurring && t.date.slice(0, 7) === pym).forEach(t => {
      const day = Math.min(Number(t.date.slice(8)), last);
      const date = `${ym}-${pad(day)}`;
      if (S.tx.some(x => x.date === date && x.desc === t.desc && x.amount === t.amount && x.type === t.type)) return;
      S.tx.push({...t, id: uid(), date, bankId: null}); n++;
    });
    autoMatch(); save(); render();
  };
  const csv = $('#csv');
  if (csv) csv.onchange = async () => { if (csv.files[0]) { msg = importCSV(await csv.files[0].text()); render(); } };
  const rm = $('#rematch'); if (rm) rm.onclick = () => { msg = `Matched ${autoMatch()} more.`; save(); render(); };
  document.querySelectorAll('[data-addbank]').forEach(b => b.onclick = () => {
    const bk = S.bank.find(x => x.id === b.dataset.addbank); if (!bk) return;
    const t = {id: uid(), date: bk.date, desc: bk.desc, amount: Math.abs(bk.amount), type: bk.amount < 0 ? 'debit' : 'credit', cat: bk.amount < 0 ? 'Other' : 'Income', recurring: false, bankId: bk.id};
    bk.txId = t.id; S.tx.push(t); save(); render();
  });
  document.querySelectorAll('[data-pick]').forEach(s => s.onchange = () => { if (s.value) { link(s.dataset.pick, s.value); save(); render(); } });
  const ex = $('#export');
  if (ex) ex.onclick = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(S)], {type: 'application/json'}));
    a.download = `pocket-budget-${today()}.json`; a.click();
  };
  const cb = $('#copybk');
  if (cb) cb.onclick = async () => { try { await navigator.clipboard.writeText(JSON.stringify(S)); msg = 'Backup copied. Paste it somewhere safe.'; } catch (e) { msg = 'Could not copy. Use Save backup instead.'; } render(); };
  const pr = $('#pasterestore');
  if (pr) pr.onclick = () => { try { const d = JSON.parse($('#pastebk').value); if (!d.tx) throw 0; S = {tx: d.tx, budgets: d.budgets || {}, bank: d.bank || [], calc: Object.assign(defCalc(), d.calc || {})}; save(); L.lastSync = ''; saveLive(); msg = 'Backup restored.'; } catch (e) { msg = 'That text is not a Pocket Budget backup.'; } render(); };
  const rs = $('#restore');
  if (rs) rs.onchange = async () => {
    try { const d = JSON.parse(await rs.files[0].text()); if (!d.tx) throw 0; S = {tx: d.tx, budgets: d.budgets || {}, bank: d.bank || [], calc: Object.assign(defCalc(), d.calc || {})}; save(); L.lastSync = ''; saveLive(); msg = 'Backup restored.'; }
    catch (e) { msg = 'That file is not a Pocket Budget backup.'; }
    render();
  };
  const lv = {
    save: async f => {
      L.url = (f.url || '').trim(); L.key = f.key || ''; banksList = []; saveLive();
      if (!/^(https:\/\/|http:\/\/localhost)/.test(L.url)) throw new Error('The bridge address should start with https://');
      await refreshStatus(); await loadBanks();
      return `Bridge is working. ${L.links.length ? L.links.length + ' bank connection' + (L.links.length === 1 ? '' : 's') + ' found.' : 'Now connect a bank below.'}`;
    },
    banks: async () => { await loadBanks(); return banksList.length ? '' : 'No banks came back. Check your Enable Banking application is active.'; },
    connect: async f => {
      const bank = f.bank; if (!bank) throw new Error('Choose your bank first.');
      const d = await api('/connect', {method: 'POST', body: {bank, country: 'GB'}});
      L.waiting = true; saveLive();
      location.href = d.url;
      return 'Opening your bank…';
    },
    status: async () => (await refreshStatus()) ? await syncBank() : 'The bank login has not finished yet. Finish it, or tap Connect to start again.',
    sync: () => syncBank(),
    disconnect: async () => {
      if (!confirm('Disconnect all banks from your bridge? Lines already pulled in stay.')) return '';
      await api('/disconnect', {method: 'POST'}); L.links = []; saveLive(); return 'Disconnected.';
    },
  };
  document.querySelectorAll('[data-lv]').forEach(b => b.onclick = () => run(lv[b.dataset.lv]));
  const wipe = $('#wipe');
  if (wipe) wipe.onclick = () => { if (confirm('Delete everything on this phone? This cannot be undone.')) { S = {tx: [], budgets: {}, bank: [], calc: defCalc()}; save(); L.lastSync = ''; saveLive(); render(); } };
}

$('#prev').onclick = () => { msg = ''; shiftMonth(-1); };
$('#next').onclick = () => { msg = ''; shiftMonth(1); };
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { tab = b.dataset.tab; msg = ''; if (!busy) lmsg = ''; render(); });
render();
// Coming back from the bank login: check the connection; otherwise top up the feed if it is over 6 hours old.
function wake() {
  if (!liveReady() || busy) return;
  if (L.waiting) run(async () => (await refreshStatus()) ? await syncBank() : '');
  else if (L.links.length && (!L.lastSync || Date.now() - new Date(L.lastSync) > 6 * 36e5)) run(syncBank);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
wake();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
