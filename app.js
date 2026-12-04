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
let pkind = 'month', bucketId = '', range = {from: '', to: ''}, periodOpen = false; // what the header is showing
let routineOpen = false, rEdit = '', quick = '', quickCat = '';
let editId = '', openCat = '', catEdit = false, lastAdded = '', lastSpend = '', ed = null;
let draft = null, ocr = null; // purchase waiting to be confirmed; receipt being read

function defCalc() { return {salary: '', period: 'year', region: 'rUK', code: '1257L', pension: '', pmethod: 'net', plan: 'none', pgl: false, extras: []}; }
function normalize(d) {
  d = d || {};
  const lists = Array.isArray(d.lists) && d.lists.length ? d.lists : [{id: uid(), name: 'Shopping list', items: []}];
  return {tx: d.tx || [], budgets: d.budgets || {}, bank: d.bank || [], calc: Object.assign(defCalc(), d.calc || {}),
    buckets: d.buckets || [], lists, listId: lists.some(l => l.id === d.listId) ? d.listId : lists[0].id,
    cats: Array.isArray(d.cats) && d.cats.length ? d.cats : [...DEFAULT_CATS], hidden: d.hidden || [], listCat: d.listCat || 'Groceries'};
}
function load() {
  try { const s = JSON.parse(localStorage.getItem(KEY)); if (s && s.tx) return normalize(s); } catch (e) {}
  return normalize({});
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

const monthName = s => new Date(s + '-01T12:00:00').toLocaleDateString('en-GB', {month: 'long', year: 'numeric'});
const shortMonth = s => new Date(s + '-01T12:00:00').toLocaleDateString('en-GB', {month: 'short', year: 'numeric'});
const ukd = d => d ? `${d.slice(8)}/${d.slice(5, 7)}/${d.slice(2, 4)}` : '';
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`; };
const addMonths = (d, n) => { // same day next month, clamped to month end
  const [y, m, dd] = d.split('-').map(Number); const last = new Date(y, m - 1 + n + 1, 0).getDate();
  const x = new Date(y, m - 1 + n, Math.min(dd, last)); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`;
};
const sortedBuckets = () => [...S.buckets].sort((a, b) => a.from < b.from ? -1 : 1);
// The span of dates every tab is showing: a calendar month, one of your buckets, or a free date range.
function period() {
  if (pkind === 'bucket') { const b = S.buckets.find(x => x.id === bucketId); if (b) return {kind: 'bucket', from: b.from, to: b.to, label: b.name, sub: `${ukd(b.from)} – ${ukd(b.to)}`}; }
  if (pkind === 'range' && range.from && range.to) return {kind: 'range', from: range.from, to: range.to, label: `${ukd(range.from)} – ${ukd(range.to)}`, sub: 'Date range'};
  const [y, m] = ym.split('-').map(Number);
  return {kind: 'month', from: `${ym}-01`, to: `${ym}-${pad(new Date(y, m, 0).getDate())}`, label: monthName(ym), sub: ''};
}
const inMonth = d => { const p = period(); return !!d && d >= p.from && d <= p.to; }; // "in the period being shown"
function shiftPeriod(n) {
  const p = period();
  if (p.kind === 'bucket') { const bs = sortedBuckets(); const i = bs.findIndex(b => b.id === bucketId) + n; if (bs[i]) bucketId = bs[i].id; }
  else if (p.kind === 'range') { const len = dayDiff(p.from, p.to) + 1; range = {from: addDays(p.from, n * len), to: addDays(p.to, n * len)}; }
  else { const [y, m] = ym.split('-').map(Number); const d = new Date(y, m - 1 + n, 1); ym = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; }
  editId = ''; render();
}
const cats = () => [...new Set([...S.cats, ...Object.keys(S.budgets), ...S.tx.map(t => t.cat)])].filter(Boolean);
const shown = () => cats().filter(c => !S.hidden.includes(c));
function addCat(c) { c = String(c || '').trim(); if (!c) return ''; const have = cats().find(x => x.toLowerCase() === c.toLowerCase()); if (have) { S.hidden = S.hidden.filter(x => x !== have); return have; } S.cats.push(c); return c; }

/* ---------- category suggestions from what you type ---------- */
const KEYWORDS = {
  Groceries: ['tesco', 'aldi', 'lidl', 'sainsbury', 'asda', 'morrisons', 'waitrose', 'co-op', 'coop', 'iceland', 'ocado', 'm&s food', 'farmfoods', 'spar', 'grocer', 'supermarket', 'food shop', 'big shop', 'milk', 'bread'],
  Transport: ['uber', 'bolt', 'tfl', 'oyster', 'train', 'trainline', 'rail', 'bus', 'petrol', 'diesel', 'fuel', 'shell', 'esso', ' bp', 'parking', 'taxi', 'car wash', 'mot', 'dvla'],
  'Eating out': ['restaurant', 'cafe', 'café', 'coffee', 'costa', 'starbucks', 'pret', 'greggs', 'mcdonald', 'kfc', 'nando', 'deliveroo', 'just eat', 'uber eats', 'pizza', 'pub', 'takeaway', 'lunch', 'dinner', 'wagamama', 'subway'],
  Bills: ['council tax', 'electric', 'gas', 'water', 'octopus', 'british gas', 'edf', 'e.on', 'eon', 'ovo', 'bt ', 'virgin', 'sky', ' ee', 'vodafone', 'o2', 'three', 'giffgaff', 'insurance', 'tv licence', 'broadband', 'phone', 'netflix', 'spotify', 'disney', 'prime', 'gym', 'subscription'],
  Rent: ['rent', 'landlord', 'mortgage', 'letting'],
  Shopping: ['amazon', 'argos', 'ebay', 'primark', 'next', 'zara', 'h&m', 'asos', 'ikea', 'boots', 'superdrug', 'b&q', 'currys', 'john lewis', 'tk maxx', 'clothes', 'shoes'],
  Savings: ['savings', 'saver', 'isa', 'invest', 'vanguard', 'pot'],
  Income: ['salary', 'wages', 'payroll', 'pay day', 'refund', 'dividend', 'interest', 'bonus', 'cashback'],
};
// Short words must stand alone ("isa" should not match "disaster"); longer ones can sit inside others.
const hasWord = (text, w) => w.length > 4 ? text.includes(w) : new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(text);
// Up to 3 categories: first ones you used before for similar descriptions, then common shop and bill names.
function suggestCats(desc, type) {
  const d = ' ' + String(desc || '').toLowerCase().trim();
  if (d.trim().length < 2) return [];
  const score = {}, first = (d.trim().match(/[a-z0-9&']+/) || [''])[0];
  for (const t of S.tx) {
    const td = String(t.desc || '').toLowerCase();
    if (!td || (type && t.type !== type)) continue;
    if (td === d.trim()) score[t.cat] = (score[t.cat] || 0) + 5;
    else if (first.length >= 3 && td.includes(first)) score[t.cat] = (score[t.cat] || 0) + 2;
  }
  for (const [c, words] of Object.entries(KEYWORDS)) {
    if (type === 'debit' && c === 'Income') continue;
    if (type === 'credit' && c !== 'Income') continue;
    if (words.some(w => hasWord(d, w.trim()))) score[c] = (score[c] || 0) + 1;
  }
  return Object.entries(score).sort((a, b) => b[1] - a[1]).map(x => x[0]).filter(c => !S.hidden.includes(c) || score[c] >= 5).slice(0, 3);
}
const tagsHTML = (id, list, cur) => list.length ? `<small>Suggested:</small>${list.map(c => `<button type="button" class="tag ${c === cur ? 'on' : ''}" data-tagfor="${id}" data-tag="${esc(c)}">${esc(c)}</button>`).join('')}` : '';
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
function catField(id, cur) {
  const list = shown(); if (cur && !list.includes(cur)) list.push(cur);
  return `<select id="${id}" data-catsel>${list.map(c => `<option ${c === cur ? 'selected' : ''}>${esc(c)}</option>`).join('')}<option value="__new">+ New category…</option></select><input id="${id}-new" placeholder="New category name" hidden style="margin-top:6px">`;
}
const catVal = id => { const v = $('#' + id).value; return v === '__new' ? (addCat($('#' + id + '-new').value) || 'Other') : v; };
const signed = t => t.type === 'credit' ? t.amount : -t.amount;
const byDateDesc = (a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0;

function budgetView() {
  const p = period(), free = p.kind === 'range';
  const tx = S.tx.filter(t => inMonth(t.date));
  const inc = tx.filter(t => t.type === 'credit' && t.cat === 'Income').reduce((a, t) => a + t.amount, 0);
  const spend = {};
  tx.filter(t => t.cat !== 'Income').forEach(t => spend[t.cat] = (spend[t.cat] || 0) - signed(t)); // refunds reduce spend
  const out = Object.values(spend).reduce((a, v) => a + v, 0);
  const net = inc - out;
  let h = `<div class="hero compact"><small>Left ${p.kind === 'month' ? 'this month' : 'this period'}</small><div class="big">${fmt(net)}</div><div class="trio"><div><b class="inh">${fmt(inc)}</b><span>Money in</span></div><div><b class="outh">${fmt(out)}</b><span>Money out</span></div><div><b>${inc ? Math.max(0, Math.round(net / inc * 100)) : 0}%</b><span>Kept</span></div></div>${tx.length ? '' : `<p class="emptyhint">Nothing added for ${p.kind === 'month' ? monthName(ym).split(' ')[0] : 'these dates'} yet. Add your first entry below.</p>`}</div>`;
  const tip = !ls.get('pocketbudget.tip.add');
  h += `<h2 class="addhead">Add an entry</h2><div class="quickbtns ${tx.length ? '' : 'pulse'}"><button class="btn outbtn" data-quick="debit">Add spending<small>Bills, shopping, food</small></button><button class="btn inbtn" data-quick="credit">Add income<small>Pay, refunds, gifts</small></button></div>
  ${tip ? '<div class="tip" role="status"><span>Tap here to add what you spend or earn.</span><button id="tip-ok">Got it</button></div>' : ''}`;
  if (msg && tab === 'budget' && !quick) h += `<p class="warn" style="margin:-4px 2px 12px">${esc(msg)}</p>`;
  if (catEdit) h += catEditView();
  h += `<div class="card"><div class="h2row"><h2>Spending by category</h2>${catEdit ? '' : '<button class="btn alt sm" id="catedit">Edit categories</button>'}</div><p class="note" style="margin:0 0 8px">Tap a category to see what went into it.</p>`;
  const list = shown().filter(c => c !== 'Income' && (!free || spend[c]));
  const hidSpend = Object.entries(spend).filter(([c]) => S.hidden.includes(c)).reduce((a, [, v]) => a + v, 0);
  if (!list.length) h += '<div class="empty">No spending in these dates.</div>';
  for (const c of list) {
    const bud = free ? 0 : S.budgets[c] || 0, sp = spend[c] || 0, open = openCat === c;
    const pct = bud ? Math.min(100, Math.max(0, Math.round(sp / bud * 100))) : (sp > 0 ? 100 : 0);
    h += `<div class="row" style="display:block"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
      <button class="catbtn" data-opencat="${esc(c)}" aria-expanded="${open}"><span>${esc(c)}<i class="caret ${open ? 'up' : ''}"></i></span><small>${fmt(sp)} spent${bud ? ' of ' + fmt(bud) : ''}</small></button>
      ${free ? '' : `<input class="budin" data-bud="${esc(c)}" inputmode="decimal" placeholder="Budget" value="${bud ? (bud / 100).toFixed(2) : ''}" aria-label="Budget for ${esc(c)}">`}</div>
      <div class="bar"><i class="${bud && sp > bud ? 'over' : ''}" style="width:${pct}%"></i></div>${open ? drill(c, tx) : ''}</div>`;
  }
  if (hidSpend) h += `<p class="note">${fmt(hidSpend)} is in hidden categories. It still counts in Money out.</p>`;
  h += '</div>';
  h += `<div class="card"><h2>Export</h2><p class="note" style="margin:0 0 8px">Download ${esc(p.label)} as an Excel spreadsheet or a PDF.</p>
  <div class="exprow"><span>All entries</span><button class="btn alt sm" data-exp="all#xlsx">Excel</button><button class="btn alt sm" data-exp="all#pdf">PDF</button></div>
  <div class="exprow"><span>Totals by month and category</span><button class="btn alt sm" data-exp="summary#xlsx">Excel</button><button class="btn alt sm" data-exp="summary#pdf">PDF</button></div>
  ${appNeedsUpdate() ? updateNote() : ''}</div>`;
  if (p.kind === 'month') {
    const prev = new Date(ym.split('-')[0], ym.split('-')[1] - 2, 1);
    const pym = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`;
    h += routineOpen ? routineView() : `<div class="card"><h2>Monthly routine</h2><p style="margin:0 0 10px;color:var(--muted)">Add repeating items like rent, bills and pay to this month, or pick from past entries.</p><button class="btn" id="routine-open">Copy repeating items</button></div>`;
  }
  return h;
}

const addToCat = c => `<button class="btn outbtn addcat" data-quickcat="${esc(c)}">Add spending to ${esc(c)}</button>`;
// Entries in one category, grouped by calendar month.
function drill(c, tx) {
  const items = tx.filter(t => t.cat === c).sort(byDateDesc);
  if (!items.length) return `<div class="drill">${addToCat(c)}<div class="empty" style="padding:6px 0 10px">Nothing in ${esc(c)} yet.</div></div>`;
  const months = {};
  items.forEach(t => (months[t.date.slice(0, 7)] = months[t.date.slice(0, 7)] || []).push(t));
  let h = `<div class="drill">${addToCat(c)}`;
  for (const [m, ts] of Object.entries(months)) {
    const tot = -ts.reduce((a, t) => a + signed(t), 0);
    h += `<div class="mh"><span>${monthName(m)}</span><b>${fmt(tot)}</b></div>`;
    for (const t of ts) h += `<div class="row"><div class="l"><div>${esc(t.desc || t.cat)}</div><small>${ukd(t.date)}${t.items && t.items.length ? ' · ' + t.items.length + ' items' : ''}</small></div><div style="display:flex;align-items:center;gap:8px"><span class="amt ${t.type === 'credit' ? 'in' : 'out'}">${t.type === 'credit' ? '+' : '−'}${fmt(t.amount)}</span><button class="btn alt sm" data-edit="${t.id}">Edit</button></div></div>`;
  }
  return h + `<div class="acts"><button class="btn alt sm" data-exp="cat:${esc(c)}#xlsx">Export ${esc(c)} to Excel</button><button class="btn alt sm" data-exp="cat:${esc(c)}#pdf">PDF</button></div></div>`;
}


function catEditView() {
  const used = new Set(S.tx.map(t => t.cat));
  let h = `<div class="card" id="catcard"><div class="h2row"><h2>Edit categories</h2><button class="btn sm" id="catdone">Done</button></div><p class="note" style="margin:0 0 10px">Rename, hide or add categories. Hidden ones leave your lists and menus, but anything already in them still counts. You can only delete a category with no entries.</p>`;
  for (const c of cats()) {
    const hid = S.hidden.includes(c);
    h += `<div class="catrow ${hid ? 'hid' : ''}"><input data-cren="${esc(c)}" value="${esc(c)}" aria-label="Rename ${esc(c)}"><button class="btn alt sm" data-chide="${esc(c)}">${hid ? 'Show' : 'Hide'}</button>${!used.has(c) && c !== 'Income' ? `<button class="x" data-cdel="${esc(c)}" aria-label="Delete ${esc(c)}">✕</button>` : '<span style="width:30px;flex:none"></span>'}</div>`;
  }
  return h + `<div class="quickadd" style="margin-top:12px"><input id="c-new" placeholder="New category, e.g. Pets" enterkeyhint="done"><button class="btn" id="c-add" aria-label="Add category">+</button></div></div>`;
}
function renameCat(from, to) {
  to = to.trim(); if (!to || to === from) return;
  const clash = cats().find(c => c !== from && c.toLowerCase() === to.toLowerCase());
  if (clash && !confirm(`"${clash}" already exists. Move everything from "${from}" into it?`)) return;
  const target = clash || to;
  S.tx.forEach(t => { if (t.cat === from) t.cat = target; });
  if (S.budgets[from] != null) { if (S.budgets[target] == null) S.budgets[target] = S.budgets[from]; delete S.budgets[from]; }
  S.cats = S.cats.includes(target) ? S.cats.filter(c => c !== from) : S.cats.map(c => c === from ? target : c);
  if (!S.cats.includes(target)) S.cats.push(target);
  S.hidden = S.hidden.filter(c => c !== from);
  if (openCat === from) openCat = target;
}
function wireCats() {
  const ce = $('#catedit'); if (ce) ce.onclick = () => { catEdit = true; render(); $('#catcard').scrollIntoView({block: 'start', behavior: 'smooth'}); };
  const cd = $('#catdone'); if (cd) cd.onclick = () => { catEdit = false; render(); };
  document.querySelectorAll('[data-cren]').forEach(i => i.onchange = () => { renameCat(i.dataset.cren, i.value); save(); render(); });
  document.querySelectorAll('[data-chide]').forEach(b => b.onclick = () => {
    const c = b.dataset.chide; S.hidden = S.hidden.includes(c) ? S.hidden.filter(x => x !== c) : [...S.hidden, c]; save(); render();
  });
  document.querySelectorAll('[data-cdel]').forEach(b => b.onclick = () => {
    const c = b.dataset.cdel; S.cats = S.cats.filter(x => x !== c); delete S.budgets[c]; S.hidden = S.hidden.filter(x => x !== c); save(); render();
  });
  const add = () => { const v = $('#c-new').value; if (!v.trim()) return; addCat(v); save(); render(); $('#c-new').focus(); };
  const ca = $('#c-add'); if (ca) ca.onclick = add;
  const cn = $('#c-new'); if (cn) cn.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); add(); } };
  // suggestion tags under a description box
  const hook = (descId, catId, tagsId, typeFn) => {
    const d = $('#' + descId), sel = $('#' + catId), box = $('#' + tagsId); if (!d || !sel || !box) return;
    let touched = descId === 'f-desc' && !!quickCat; sel.addEventListener('change', () => { touched = true; });
    const show = () => {
      const list = suggestCats(d.value, typeFn());
      if (list.length && !touched && descId !== 'e-desc') { if (![...sel.options].some(o => o.value === list[0])) sel.add(new Option(list[0], list[0]), sel.options.length - 1); sel.value = list[0]; }
      box.innerHTML = tagsHTML(catId, list, sel.value);
      box.querySelectorAll('[data-tag]').forEach(b => b.onclick = () => {
        const c = b.dataset.tag; if (![...sel.options].some(o => o.value === c)) sel.add(new Option(c, c), sel.options.length - 1);
        sel.value = c; touched = true; $('#' + catId + '-new').hidden = true; show();
      });
    };
    d.addEventListener('input', show); show();
  };
  hook('f-desc', 'f-cat', 'f-tags', () => entryType);
  hook('e-desc', 'e-cat', 'e-tags', () => editType);
  hook('d-desc', 'd-cat', 'd-tags', () => 'debit');
}

/* ---------- monthly routine: repeating items first, then past entries to pick from ---------- */
const rKey = t => `${(t.desc || t.cat || '').toLowerCase().trim()}|${t.type}`;
let rsel = {}, rSearch = '';
// One line per item (latest time it was used) from before the month being shown.
function routineSource() {
  const start = `${ym}-01`, latest = {};
  for (const t of S.tx) if (t.date < start) { const k = rKey(t), cur = latest[k]; if (!cur || t.date > cur.date) latest[k] = t; }
  const here = new Set(S.tx.filter(t => t.date.slice(0, 7) === ym).map(rKey));
  const all = Object.values(latest).sort((a, b) => a.date < b.date ? 1 : -1);
  const everRec = new Set(S.tx.filter(t => t.recurring && t.date < start).map(rKey));
  return {rep: all.filter(t => everRec.has(rKey(t))), other: all.filter(t => !everRec.has(rKey(t))), here};
}
function routineSel(t, here, isRep) {
  const k = rKey(t);
  if (!rsel[k]) rsel[k] = {on: isRep && !here.has(k), amt: (t.amount / 100).toFixed(2), rep: isRep};
  return rsel[k];
}
function routineView() {
  const {rep, other, here} = routineSource();
  const mShort = shortMonth(ym).split(' ')[0];
  const row = (t, isRep) => {
    const k = rKey(t), sel = routineSel(t, here, isRep), done = here.has(k);
    return `<div class="li rrow ${sel.on ? 'on' : ''}" data-rname="${esc((t.desc || t.cat).toLowerCase())}"><button class="tick" data-rpick="${esc(k)}" aria-pressed="${sel.on}" aria-label="Add ${esc(t.desc || t.cat)} to ${monthName(ym)}">✓</button>
      <div class="l"><div>${esc(t.desc || t.cat)}${done ? `<span class="chip ok">In ${mShort}</span>` : ''}</div><small>${t.type === 'credit' ? 'In' : 'Out'} · ${esc(t.cat)} · day ${Number(t.date.slice(8))}${isRep ? '' : ` · last ${ukd(t.date)}`}</small>
      <button class="mini ${sel.rep ? 'on' : ''}" data-rrep="${esc(k)}">${sel.rep ? '↻ Repeats monthly' : '↻ Make monthly'}</button></div>
      <input class="pr ${t.type === 'credit' ? 'in' : 'out'}" data-ramt="${esc(k)}" inputmode="decimal" value="${esc(sel.amt)}" aria-label="Amount for ${esc(t.desc || t.cat)}"></div>`;
  };
  let h = `<div class="card" id="routine"><div class="h2row"><h2>Copy into ${monthName(ym)}</h2><button class="btn sm" id="routine-close">Done</button></div>
  <p class="note" style="margin:0 0 6px">Tick what to add to ${monthName(ym)} and change any amount first. Repeating items are ticked for you.</p>`;
  h += `<div class="sect"><span>Repeating · ${rep.length}</span><span></span></div>`;
  h += rep.length ? rep.map(t => row(t, true)).join('') : '<p class="note" style="margin:4px 0">Nothing is marked as repeating yet. Tap ↻ Make monthly on anything below.</p>';
  if (other.length) {
    h += `<div class="sect"><span>Other past entries · ${other.length}</span><span></span></div>
    <input id="r-search" placeholder="Search past entries" value="${esc(rSearch)}" autocomplete="off" style="margin:6px 0 4px">`;
    h += other.map(t => row(t, false)).join('');
  }
  if (!rep.length && !other.length) h += `<div class="empty">No earlier entries yet.</div>`;
  h += `<div class="checkout" style="margin-top:12px;padding:12px;border-radius:16px;background:var(--card)"><p class="note" id="r-sum" style="margin:0 0 8px"></p><button class="btn" id="copy">Add to ${monthName(ym)}</button></div>`;
  return h + '</div>';
}
function wireRoutine() {
  const op = $('#routine-open'); if (op) op.onclick = () => { routineOpen = true; rsel = {}; rSearch = ''; render(); $('#routine').scrollIntoView({block: 'start', behavior: 'smooth'}); };
  const cl = $('#routine-close'); if (cl) cl.onclick = () => { routineOpen = false; render(); };
  if (!$('#routine')) return;
  const src = routineSource(), byKey = {};
  [...src.rep, ...src.other].forEach(t => byKey[rKey(t)] = t);
  const summary = () => {
    let n = 0, out = 0, inn = 0;
    for (const [k, v] of Object.entries(rsel)) if (v.on && byKey[k]) { const p = toPence(v.amt); if (!isNaN(p) && p > 0) { n++; if (byKey[k].type === 'credit') inn += p; else out += p; } }
    $('#r-sum').innerHTML = n ? `${n} item${n === 1 ? '' : 's'}: <span class="out">${fmt(out)} out</span>${inn ? ` · <span class="in">${fmt(inn)} in</span>` : ''}` : 'Nothing ticked yet.';
    const c = $('#copy'); c.disabled = !n; c.textContent = n ? `Add ${n} to ${monthName(ym)}` : `Add to ${monthName(ym)}`;
  };
  document.querySelectorAll('[data-rpick]').forEach(b => b.onclick = () => { const v = rsel[b.dataset.rpick]; v.on = !v.on; b.closest('.rrow').classList.toggle('on', v.on); b.setAttribute('aria-pressed', v.on); summary(); });
  document.querySelectorAll('[data-rrep]').forEach(b => b.onclick = () => { const v = rsel[b.dataset.rrep]; v.rep = !v.rep; if (v.rep) v.on = true; render(); });
  document.querySelectorAll('[data-ramt]').forEach(i => i.oninput = () => { const v = rsel[i.dataset.ramt]; v.amt = i.value; if (i.value.trim() && !v.on) { v.on = true; i.closest('.rrow').classList.add('on'); } summary(); });
  const sr = $('#r-search');
  if (sr) sr.oninput = () => { rSearch = sr.value; const q = sr.value.toLowerCase().trim(); document.querySelectorAll('.rrow').forEach(r => { if (!src.rep.some(t => rKey(t) === r.querySelector('[data-rpick]').dataset.rpick)) r.hidden = !!q && !r.dataset.rname.includes(q); }); };
  if (sr && rSearch) sr.oninput();
  summary();
  $('#copy').onclick = () => {
    const [y, m] = ym.split('-').map(Number), lastDay = new Date(y, m, 0).getDate();
    let n = 0;
    for (const [k, v] of Object.entries(rsel)) {
      const t = byKey[k], amount = toPence(v.amt);
      if (!v.on || !t || isNaN(amount) || amount <= 0) continue;
      S.tx.push({id: uid(), date: `${ym}-${pad(Math.min(Number(t.date.slice(8)), lastDay))}`, desc: t.desc, amount, type: t.type, cat: t.cat, recurring: !!v.rep, bankId: null});
      if (v.rep) S.tx.filter(x => rKey(x) === k).forEach(x => x.recurring = true); // keep it repeating next time
      else S.tx.filter(x => rKey(x) === k && x.date < `${ym}-01`).forEach(x => x.recurring = false);
      n++;
    }
    autoMatch(); save(); routineOpen = false; rsel = {};
    msg = `Added ${n} item${n === 1 ? '' : 's'} to ${monthName(ym)}.`; render();
  };
}
let editType = 'debit';
function syncEd() { // copy what is typed in the edit form into ed
  if (!ed || !$('#edit-row')) return;
  ed.amt = $('#e-amt').value; ed.date = $('#e-date').value; ed.desc = $('#e-desc').value; ed.rec = $('#e-rec').checked;
  const c = $('#e-cat').value; if (c !== '__new') ed.cat = c;
}
// ed holds the form while editing, so adding or removing an item line keeps what was typed.
function editRow(t) {
  const e = ed;
  const items = e.items.map((i, n) => `<div class="li"><input class="nm" data-einame="${n}" value="${esc(i.name)}" placeholder="Item" aria-label="Item name"><input class="iqty" data-eiqty="${n}" inputmode="numeric" value="${qOf(i)}" aria-label="Quantity"><input class="pr" data-eiprice="${n}" inputmode="decimal" placeholder="£" value="${i.price != null ? (i.price / 100).toFixed(2) : ''}" aria-label="Price"><button class="x" data-eidel="${n}" aria-label="Remove item">✕</button></div>`).join('');
  return `<div class="row editing" style="display:block" id="edit-row"><h2 style="margin:4px 0 10px">Edit entry</h2>
  <div class="seg"><button data-etype="debit" class="debit ${editType === 'debit' ? 'on' : ''}">Debit (out)</button><button data-etype="credit" class="credit ${editType === 'credit' ? 'on' : ''}">Credit (in)</button></div>
  <div class="grid2"><label>Amount (£)<input id="e-amt" inputmode="decimal" value="${esc(e.amt)}"></label><label>Date<input id="e-date" type="date" value="${e.date}"></label></div>
  <label>Description<input id="e-desc" value="${esc(e.desc)}" autocomplete="off"></label>
  <div class="tags" id="e-tags"></div>
  <label>Category${catField('e-cat', e.cat)}</label>
  <label class="check"><input id="e-rec" type="checkbox" ${e.rec ? 'checked' : ''}> Repeats every month</label>
  ${e.items.length || t.estimate ? `<div class="sect"><span>Items${t.estimate ? ' (estimates: put in the actual prices)' : ''}</span></div>${items}<div class="acts"><button class="btn alt sm" id="e-additem">+ Add item</button></div><p class="note">Prices are totals for each line. Changing a price or quantity updates the amount.</p>` : `<div class="acts"><button class="btn alt sm" id="e-additem">+ Add item breakdown</button></div>`}
  <div class="acts"><button class="btn sm" data-esave="${t.id}">Save</button><button class="btn alt sm" data-ecancel>Cancel</button><button class="btn del sm" data-del="${t.id}" style="margin-left:auto">Delete</button></div></div>`;
}

const updateNote = () => `<div class="premium" style="margin-top:12px"><b>Update the Android app</b><p class="note" style="margin:4px 0 10px">Your Android app is an older version, so it cannot save files or open the camera for receipts. Install the latest one over the top; your data stays.</p><button class="btn sm" id="apk-update">Download the latest app</button></div>`;
function entryForm() {
  const p = period();
  return `<div class="seg"><button data-type="debit" class="debit ${entryType === 'debit' ? 'on' : ''}">Debit (out)</button><button data-type="credit" class="credit ${entryType === 'credit' ? 'on' : ''}">Credit (in)</button></div>
  <div class="grid2"><label>Amount (£)<input id="f-amt" inputmode="decimal" placeholder="0.00"></label><label>Date<input id="f-date" type="date" value="${inMonth(today()) ? today() : p.from}"></label></div>
  <label>Description<input id="f-desc" placeholder="e.g. Rent, Tesco, Salary" autocomplete="off"></label>
  <div class="tags" id="f-tags"></div>
  <label>Category${catField('f-cat', quickCat || (entryType === 'credit' ? 'Income' : 'Groceries'))}</label>
  <label style="display:flex;gap:8px;align-items:center"><input id="f-rec" type="checkbox" style="width:auto"> Repeats every month</label>
  <button class="btn ${entryType === 'debit' ? 'outbtn' : 'inbtn'}" id="add">${entryType === 'debit' ? 'Add spending' : 'Add income'}</button>`;
}
// Pop-up over the Budget page for adding money out or in; X or tapping outside closes it.
function quickView() {
  return `<div class="modal" id="qmodal" role="dialog" aria-modal="true" aria-labelledby="qtitle"><div class="sheet ${entryType}"><div class="h2row"><h2 id="qtitle">${entryType === 'debit' ? 'Add spending' : 'Add income'}${quickCat ? ' to ' + esc(quickCat) : ''}</h2><button class="close" id="qclose" aria-label="Close">✕</button></div>${entryForm()}</div></div>`;
}
function txView() {
  const p = period();
  let h = quick ? '' : `<div class="card"><h2>Add entry</h2>${entryForm()}</div>`;
  const tx = S.tx.filter(t => inMonth(t.date)).sort(byDateDesc);
  h += `<div class="card"><h2>${p.kind === 'month' ? 'This month' : esc(p.label)}</h2>${msg && tab === 'tx' ? `<p class="warn" style="margin-top:0">${esc(msg)}</p>` : ''}`;
  if (!tx.length) h += '<div class="empty">Nothing yet. Add your first entry above.</div>';
  for (const t of tx) {
    if (t.id === editId) { h += editRow(t); continue; }
    h += `<div class="row"><div class="l"><div>${esc(t.desc || t.cat)}${t.bankId ? '<span class="chip ok">Matched</span>' : '<span class="chip">Planned</span>'}${t.recurring ? '<span class="chip">Monthly</span>' : ''}${t.estimate ? '<span class="chip est">Estimate</span>' : ''}</div><small>${ukd(t.date)} · ${esc(t.cat)}${t.items && t.items.length ? ' · ' + esc(t.items.map(i => qtyLabel(i) + i.name).join(', ')) : ''}</small></div><div style="text-align:right"><div class="amt ${t.type === 'credit' ? 'in' : 'out'}">${t.type === 'credit' ? '+' : '−'}${fmt(t.amount)}</div><div class="acts" style="justify-content:flex-end;margin-top:4px;flex-wrap:nowrap"><button class="btn alt sm" data-edit="${t.id}">Edit</button><button class="btn del sm" data-del="${t.id}">Delete</button></div></div></div>`;
  }
  return h + '</div>';
}

function wireEntries() {
  document.querySelectorAll('[data-catsel]').forEach(sel => sel.onchange = () => {
    const nw = $('#' + sel.id + '-new'); nw.hidden = sel.value !== '__new'; if (!nw.hidden) nw.focus();
  });
  document.querySelectorAll('[data-opencat]').forEach(b => b.onclick = () => { openCat = openCat === b.dataset.opencat ? '' : b.dataset.opencat; render(); });
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const t = S.tx.find(x => x.id === b.dataset.edit); if (!t) return;
    editId = t.id; editType = t.type; tab = 'tx'; msg = '';
    ed = {amt: (t.amount / 100).toFixed(2), date: t.date, desc: t.desc || '', cat: t.cat, rec: !!t.recurring, items: (t.items || []).map(i => ({...i}))};
    if (!inMonth(t.date)) { pkind = 'month'; ym = t.date.slice(0, 7); }
    render();
    const r = $('#edit-row'); if (r) r.scrollIntoView({block: 'center', behavior: 'smooth'});
  });
  document.querySelectorAll('[data-etype]').forEach(b => b.onclick = () => {
    editType = b.dataset.etype; document.querySelectorAll('[data-etype]').forEach(x => x.classList.toggle('on', x === b));
  });
  const ec = document.querySelector('[data-ecancel]'); if (ec) ec.onclick = () => { editId = ''; ed = null; render(); };
  if (editId && ed && $('#edit-row')) {
    const itemSum = () => ed.items.reduce((a, i) => a + (i.price || 0), 0);
    document.querySelectorAll('[data-einame]').forEach(i => i.oninput = () => { ed.items[+i.dataset.einame].name = i.value; });
    document.querySelectorAll('[data-eiprice]').forEach(i => i.oninput = () => {
      const p = toPence(i.value); delete ed.items[+i.dataset.eiprice].unit; ed.items[+i.dataset.eiprice].price = i.value.trim() === '' || isNaN(p) ? null : p;
      if (itemSum() > 0) { ed.amt = (itemSum() / 100).toFixed(2); $('#e-amt').value = ed.amt; }
    });
    document.querySelectorAll('[data-eiqty]').forEach(i => i.onchange = () => {
      syncEd(); const it = ed.items[+i.dataset.eiqty], q = Math.max(1, Math.round(Number(i.value) || 1));
      if (it.unit == null && it.price != null) it.unit = Math.round(it.price / qOf(it));
      it.qty = q; if (it.unit != null) it.price = it.unit * q;
      if (itemSum() > 0) ed.amt = (itemSum() / 100).toFixed(2); render();
    });
    document.querySelectorAll('[data-eidel]').forEach(b => b.onclick = () => { syncEd(); ed.items.splice(+b.dataset.eidel, 1); if (itemSum() > 0) ed.amt = (itemSum() / 100).toFixed(2); render(); });
    const ai = $('#e-additem'); if (ai) ai.onclick = () => { syncEd(); ed.items.push({name: '', price: null}); render(); const n = document.querySelectorAll('[data-einame]'); n[n.length - 1].focus(); };
  }
  const es = document.querySelector('[data-esave]');
  if (es) es.onclick = () => {
    const t = S.tx.find(x => x.id === es.dataset.esave); if (!t) return;
    const amount = toPence($('#e-amt').value), date = $('#e-date').value;
    if (isNaN(amount) || amount <= 0 || !date) { alert('Enter an amount and a date.'); return; }
    syncEd();
    Object.assign(t, {amount, date, type: editType, desc: $('#e-desc').value.trim(), cat: catVal('e-cat'), recurring: $('#e-rec').checked});
    const items = ed.items.filter(i => i.name.trim()).map(i => ({name: i.name.trim(), qty: qOf(i), price: i.price}));
    if (items.length) t.items = items; else delete t.items;
    if (t.estimate && items.length) delete t.estimate;
    if (t.bankId) { // keep the bank match only if it still fits
      const bk = S.bank.find(x => x.id === t.bankId);
      if (!bk || Math.abs(bk.amount) !== amount || (bk.amount < 0) !== (t.type === 'debit')) { if (bk) bk.txId = null; t.bankId = null; }
    }
    editId = ''; autoMatch(); save();
    msg = inMonth(date) ? 'Saved.' : `Saved. It is now dated ${ukd(date)}, outside the dates shown.`;
    render();
  };
}

function recView() {
  const bank = S.bank.filter(b => inMonth(b.date)).sort((a, b) => a.date < b.date ? 1 : -1);
  const un = bank.filter(b => !b.txId);
  const planned = S.tx.filter(t => inMonth(t.date) && !t.bankId);
  let h = `<p class="note" style="margin:0 4px 10px">Showing ${esc(period().label)}. Change the dates on Budget or Entries.</p>`;
  if (L.links.length) h += `<div class="card"><h2>Live bank feed</h2><p style="margin:0 0 10px;color:var(--muted)">${esc(L.links.map(l => l.bank).join(', '))} · last synced ${ago(L.lastSync)}</p><button class="btn" data-lv="sync" ${busy ? 'disabled' : ''}>${busy ? 'Syncing…' : 'Sync from bank'}</button>${lmsg ? `<p class="warn">${esc(lmsg)}</p>` : ''}</div>`;
  h += `<div class="card"><h2>Import bank statement</h2><p style="margin:0 0 10px;color:var(--muted)">Download a CSV from your bank's app or website and pick it here. Nothing leaves your phone.</p><input type="file" id="csv" accept=".csv,text/csv"><div class="acts"><button class="btn alt sm" id="rematch">Re-run matching</button></div>${msg ? `<p class="warn">${esc(msg)}</p>` : ''}</div>`;
  h += `<div class="card"><div class="sum"><div><b>${bank.length - un.length}</b><span>Matched</span></div><div><b class="${un.length ? 'warn' : ''}">${un.length}</b><span>Not in budget</span></div><div><b class="${planned.length ? 'warn' : ''}">${planned.length}</b><span>Not yet seen</span></div></div></div>`;
  h += '<div class="card"><h2>On your statement, not in your budget</h2>';
  if (!un.length) h += '<div class="empty">All clear.</div>';
  for (const b of un) {
    const type = b.amount < 0 ? 'debit' : 'credit';
    const opts = planned.filter(t => t.type === type).map(t => `<option value="${t.id}">${esc(t.desc || t.cat)} ${fmt(t.amount)} (${t.date.slice(8)}/${t.date.slice(5, 7)})</option>`).join('');
    h += `<div class="row" style="display:block"><div style="display:flex;justify-content:space-between;gap:10px"><div class="l"><div>${esc(b.desc || 'Bank line')}</div><small>${ukd(b.date)}${b.account ? ' · ' + esc(b.account) : ''}</small></div><div class="amt ${b.amount > 0 ? 'in' : 'out'}">${b.amount > 0 ? '+' : '−'}${fmt(Math.abs(b.amount))}</div></div><div class="acts"><button class="btn sm" data-addbank="${esc(b.id)}">Add to budget</button>${opts ? `<select data-pick="${esc(b.id)}" style="width:auto;max-width:55%"><option value="">Match to…</option>${opts}</select>` : ''}</div></div>`;
  }
  h += '</div><div class="card"><h2>In your budget, not on the statement yet</h2>';
  if (!planned.length) h += '<div class="empty">All clear.</div>';
  for (const t of planned) h += `<div class="row"><div class="l"><div>${esc(t.desc || t.cat)}</div><small>${t.date.slice(8)}/${t.date.slice(5, 7)}</small></div><div class="amt ${t.type === 'credit' ? 'in' : 'out'}">${t.type === 'credit' ? '+' : '−'}${fmt(t.amount)}</div></div>`;
  return h + '</div>';
}

/* ---------- looks: themes, photo background and the £2 unlock ---------- */
// Fill these in once your Stripe payment link and unlock Worker exist (see worker/PAYMENTS.md).
const PAY = {link: '', api: ''};
const THEMES = [ // key, name, swatch, page colour, needs unlock
  ['white', 'White', '#ffffff', '#f7f8f7'], ['blue', 'Blue', '#cfe6fb', '#eaf4fd'], ['dark', 'Dark', '#0d1c1f', '#070f11'], ['pink', 'Pink', '#f9d6e4', '#fdf1f5'],
  ['lavender', 'Lavender', 'linear-gradient(135deg,#e9e3f8,#8a6ae0)', '#f4f1fc', 1], ['peach', 'Peach', 'linear-gradient(135deg,#fde6d6,#f08a5d)', '#fff4ec', 1],
  ['mint', 'Mint', 'linear-gradient(135deg,#ddf3e8,#2bb488)', '#effaf5', 1], ['ocean', 'Ocean', 'linear-gradient(135deg,#123a66,#07111f)', '#07111f', 1],
];
const ls = {get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }, del: k => { try { localStorage.removeItem(k); } catch (e) {} }};
const premium = () => { try { return !!JSON.parse(ls.get('pocketbudget.premium') || 'null')?.code; } catch (e) { return false; } };
const premiumCode = () => { try { return JSON.parse(ls.get('pocketbudget.premium') || 'null')?.code || ''; } catch (e) { return ''; } };
const curTheme = () => document.documentElement.dataset.theme || 'white';
let payMsg = '';
function setTheme(t) {
  let th = THEMES.find(x => x[0] === t) || THEMES[0];
  if (th[4] && !premium()) th = THEMES[0];
  document.documentElement.dataset.theme = th[0];
  ls.set('pocketbudget.theme', th[0]);
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = th[3];
  if (window.PocketBudgetAndroid && window.PocketBudgetAndroid.setBarColor) { try { window.PocketBudgetAndroid.setBarColor(th[3], !['dark', 'ocean'].includes(th[0])); } catch (e) {} }
}
function applyBg() {
  const img = premium() ? ls.get('pocketbudget.bg') : null;
  document.body.classList.toggle('hasbg', !!img);
  if (img) { document.body.style.setProperty('--bgimg', `url("${img}")`); document.body.style.setProperty('--bgdim', (ls.get('pocketbudget.bgdim') || '45') + '%'); }
  else document.body.style.removeProperty('--bgimg');
}
async function setBgPhoto(file) {
  const img = await createImageBitmap(file);
  const k = Math.min(1, 1400 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  let q = .82, url = c.toDataURL('image/jpeg', q);
  while (url.length > 900000 && q > .4) { q -= .12; url = c.toDataURL('image/jpeg', q); }
  if (!ls.set('pocketbudget.bg', url)) throw new Error('That photo is too big to keep on this phone. Try a smaller one.');
  applyBg();
}
async function payApi(path) {
  if (!PAY.api) throw new Error('Payments are not switched on yet.');
  let r; try { r = await fetch(PAY.api.replace(/\/+$/, '') + path); } catch (e) { throw new Error('Could not check the payment. Check your internet connection.'); }
  return r.json().catch(() => ({}));
}
function unlockWith(code) { ls.set('pocketbudget.premium', JSON.stringify({code, at: new Date().toISOString()})); ls.del('pocketbudget.paying'); }
const payRef = () => { let r = ls.get('pocketbudget.ref'); if (!r) { r = (uid() + uid() + uid()).slice(0, 24); ls.set('pocketbudget.ref', r); } return r; };
// After paying: the payment page sends you back with ?paid=…, or (in the Android app) we look up this phone's reference.
async function checkPayment() {
  if (premium()) return;
  const q = new URLSearchParams(location.search), sid = q.get('paid');
  try {
    if (sid) {
      history.replaceState(null, '', location.pathname);
      const d = await payApi(`/verify?session_id=${encodeURIComponent(sid)}`);
      if (d.ok) { unlockWith(d.code); payMsg = 'Thank you! Extra themes and photo backgrounds are unlocked.'; tab = 'set'; }
      else payMsg = 'That payment could not be confirmed yet. Try Restore in a minute.';
    } else if (ls.get('pocketbudget.paying')) {
      const d = await payApi(`/check?ref=${encodeURIComponent(payRef())}`);
      if (d.ok) { unlockWith(d.code); payMsg = 'Thank you! Extra themes and photo backgrounds are unlocked.'; }
    }
  } catch (e) { if (sid) payMsg = e.message; }
  render();
}
function lookView() {
  const pr = premium(), bg = pr ? ls.get('pocketbudget.bg') : null, dim = ls.get('pocketbudget.bgdim') || '45';
  let h = `<div class="card"><h2>Look</h2><div class="themes">${THEMES.map(([k, n, sw, , paid]) => `<button data-theme-pick="${k}" class="${curTheme() === k ? 'on' : ''} ${paid && !pr ? 'locked' : ''}" aria-pressed="${curTheme() === k}"><i style="background:${sw}"></i>${n}</button>`).join('')}</div>`;
  if (pr) {
    h += `<h2 style="margin-top:16px">Photo background</h2>${bg ? `<div class="bgprev" style="--bgimg:url('${bg}')"></div>` : '<p class="note" style="margin:0 0 10px">Use any photo as the app background.</p>'}
    <div class="acts"><button class="btn alt sm" id="bg-pick">${bg ? 'Change photo' : 'Choose photo'}</button>${bg ? '<button class="btn del sm" id="bg-del">Remove</button>' : ''}</div>
    ${bg ? `<div class="seg" style="margin-top:10px">${[['25', 'Bold photo'], ['45', 'Balanced'], ['70', 'Soft photo']].map(([v, l]) => `<button data-bgdim="${v}" class="${dim === v ? 'on' : ''}">${l}</button>`).join('')}</div>` : ''}
    <input type="file" id="bg-file" accept="image/*" hidden><p class="note">Unlocked. Your unlock code is <b style="user-select:all">${esc(premiumCode())}</b>. Keep it to unlock on another phone.</p>`;
  } else {
    h += `<div class="premium"><b>More themes and your own photo background</b><p class="note" style="margin:4px 0 10px">Lavender, Peach, Mint and Ocean, plus any photo as your background. £2, one-off.</p>
    <button class="btn" id="pay">Unlock for £2</button>
    <details style="margin-top:10px"><summary class="note" style="cursor:pointer">Already paid? Restore with your unlock code</summary><div class="quickadd" style="margin-top:8px"><input id="pay-code" placeholder="Unlock code (starts cs_)" autocapitalize="off" spellcheck="false"><button class="btn" id="pay-restore" aria-label="Restore" style="width:auto;padding:0 14px;font-size:14px">Restore</button></div></details>
    ${ls.get('pocketbudget.paying') ? '<div class="acts"><button class="btn alt sm" id="pay-check">I have paid: check now</button></div>' : ''}</div>`;
  }
  if (payMsg) h += `<p class="warn">${esc(payMsg)}</p>`;
  return h + '</div>';
}
function wireTheme() {
  document.querySelectorAll('[data-theme-pick]').forEach(b => b.onclick = () => {
    const th = THEMES.find(x => x[0] === b.dataset.themePick);
    if (th[4] && !premium()) { payMsg = `${th[1]} is one of the extra themes. Unlock them for £2 below.`; render(); return; }
    payMsg = ''; setTheme(th[0]); render();
  });
  const pay = $('#pay');
  if (pay) pay.onclick = () => {
    if (!PAY.link) { payMsg = 'Payments are not switched on yet.'; render(); return; }
    ls.set('pocketbudget.paying', '1');
    location.href = `${PAY.link}${PAY.link.includes('?') ? '&' : '?'}client_reference_id=${payRef()}`;
  };
  const chk = $('#pay-check'); if (chk) chk.onclick = async () => { payMsg = 'Checking…'; render(); await checkPayment(); if (!premium()) { payMsg = 'No payment found yet. If you just paid, wait a minute and try again.'; render(); } };
  const rs = $('#pay-restore');
  if (rs) rs.onclick = async () => {
    const code = $('#pay-code').value.trim(); if (!code) return;
    payMsg = 'Checking…'; render();
    try { const d = await payApi(`/verify?session_id=${encodeURIComponent(code)}`); if (d.ok) { unlockWith(d.code); payMsg = 'Unlocked. Enjoy!'; } else payMsg = 'That code was not recognised.'; } catch (e) { payMsg = e.message; }
    render();
  };
  const bp = $('#bg-pick'); if (bp) bp.onclick = () => $('#bg-file').click();
  const bf = $('#bg-file'); if (bf) bf.onchange = async () => { if (!bf.files[0]) return; try { await setBgPhoto(bf.files[0]); payMsg = ''; } catch (e) { payMsg = e.message; } render(); };
  const bd = $('#bg-del'); if (bd) bd.onclick = () => { ls.del('pocketbudget.bg'); applyBg(); render(); };
  document.querySelectorAll('[data-bgdim]').forEach(b => b.onclick = () => { ls.set('pocketbudget.bgdim', b.dataset.bgdim); applyBg(); render(); });
}
function setView() {
  return `${appNeedsUpdate() ? `<div class="card">${updateNote()}</div>` : ''}${lookView()}
  <div class="card"><h2>Backup</h2><p style="margin:0 0 10px;color:var(--muted)">Your data lives only on this phone. Save a backup now and then.</p><div class="acts"><button class="btn" id="export">Save backup</button></div><div class="acts"><button class="btn alt sm" id="copybk">Copy backup text</button></div><label style="margin-top:12px">Restore from backup file<input type="file" id="restore" accept=".json,application/json"></label><label>Or paste backup text<textarea id="pastebk" rows="3" placeholder="Paste backup text here"></textarea></label><button class="btn alt sm" id="pasterestore">Restore from text</button>${msg ? `<p class="warn">${esc(msg)}</p>` : ''}</div>
  ${liveView()}
  <div class="card"><h2>Danger zone</h2><button class="btn del" id="wipe">Delete all data</button></div>`;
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


/* ---------- shopping lists, roll-up and receipts ---------- */
// Quantities: list items keep a price per item; entries and receipt lines keep the line total.
const qOf = i => Math.max(1, Math.round(Number(i.qty) || 1));
const lineOf = i => i.price == null ? null : i.price * qOf(i);
const qtyLabel = i => qOf(i) > 1 ? `${qOf(i)}× ` : '';
const UNIT_WORD = /^(l|ltr|litres?|liters?|kg|g|grams?|ml|cl|pt|pints?|pk|packs?|oz|lb|inch|in|cm|mm|%)\b/i;
// "3 milk", "3x milk", "milk x3" → name and quantity ("2 litre milk" stays as it is)
function splitQty(text) {
  const t = String(text).trim(); let m;
  if ((m = t.match(/^(\d{1,2})\s*[x×*]\s*(.+)$/i)) || ((m = t.match(/^(\d{1,2})\s+(.+)$/)) && !UNIT_WORD.test(m[2]))) return {name: m[2].trim(), qty: Math.max(1, +m[1])};
  if ((m = t.match(/^(.+?)\s*[x×*]\s*(\d{1,2})$/i))) return {name: m[1].trim(), qty: Math.max(1, +m[2])};
  return {name: t, qty: 1};
}
const curList = () => S.lists.find(l => l.id === S.listId) || S.lists[0];
const draftSum = () => draft.lines.filter(l => l.on && l.price != null).reduce((a, l) => a + l.price, 0);
const draftTotal = () => draft.total != null ? draft.total : draftSum();
const words = s => String(s).toLowerCase().match(/[a-z]{3,}/g) || [];
// List items that appear on a receipt line (any word of 3+ letters in common).
function matchList(lines) {
  return curList().items.filter(it => { const w = words(it.name); return w.length && lines.some(l => { const lw = words(l.name); return w.some(x => lw.includes(x)); }); }).map(it => it.id);
}

function listView() {
  if (draft) return draftView();
  const L0 = curList(), todo = L0.items.filter(i => !i.got), got = L0.items.filter(i => i.got);
  const sum = xs => xs.reduce((a, i) => a + (lineOf(i) || 0), 0), gotSum = sum(got), missing = got.filter(i => i.price == null).length, nGot = got.reduce((a, i) => a + qOf(i), 0);
  const row = i => `<div class="li ${i.got ? 'got' : ''}"><button class="tick" data-iget="${i.id}" aria-pressed="${i.got}" aria-label="${i.got ? 'Put back' : 'Got'} ${esc(i.name)}">✓</button><div class="nmwrap"><input class="nm" data-iname="${i.id}" value="${esc(i.name)}" aria-label="Item name">${qOf(i) > 1 && i.price != null ? `<small>${qOf(i)} × ${fmt(i.price)} = ${fmt(lineOf(i))}</small>` : ''}</div><div class="qty"><button data-iqty="${i.id}" data-d="-1" aria-label="One fewer ${esc(i.name)}" ${qOf(i) <= 1 ? 'disabled' : ''}>−</button><span aria-label="Quantity">${qOf(i)}</span><button data-iqty="${i.id}" data-d="1" aria-label="One more ${esc(i.name)}">+</button></div><input class="pr" data-iprice="${i.id}" inputmode="decimal" placeholder="£ each" value="${i.price != null ? (i.price / 100).toFixed(2) : ''}" aria-label="Estimated price each"><button class="x" data-idel="${i.id}" aria-label="Remove ${esc(i.name)}">✕</button></div>`;
  let h = `<div class="card"><div class="listtabs">${S.lists.map(l => `<button data-lpick="${l.id}" class="${l.id === L0.id ? 'on' : ''}">${esc(l.name)} · ${l.items.length}</button>`).join('')}<button id="l-new">+ New list</button></div>
  <div class="quickadd"><input id="i-name" placeholder="Add an item, e.g. 2 milk" enterkeyhint="done" autocomplete="off" aria-label="Item to buy"><input id="i-price" class="qp" inputmode="decimal" placeholder="£ each" aria-label="Estimated price each"><button class="btn" id="i-add" aria-label="Add item">+</button></div>
  ${lastAdded ? `<p class="note">Added ${esc(lastAdded)}. Keep typing to add more.</p>` : ''}</div>`;
  if (msg && tab === 'list') h += `<div class="card"><p class="warn" style="margin:0">${esc(msg)}</p>${lastSpend ? `<div class="acts"><button class="btn alt sm" data-edit="${lastSpend}">Edit with actual prices</button></div>` : ''}</div>`;
  h += '<div class="card">';
  if (!L0.items.length) h += '<div class="empty">Nothing on this list yet. Add what you plan to buy above, with a price estimate if you know it.</div>';
  if (todo.length) h += `<div class="sect" style="margin-top:0"><span>To buy · ${todo.length}</span><span>Est. ${fmt(sum(todo))}</span></div>${todo.map(row).join('')}`;
  if (got.length) h += `<div class="sect"><span>In the basket · ${got.length}</span><span>${fmt(gotSum)}</span></div>${got.map(row).join('')}<div class="acts"><button class="btn alt sm" id="l-untick">Put all back</button></div>`;
  if (L0.items.length && !got.length) h += '<p class="note">Tap the circle when you get something.</p>';
  h += `<details style="margin-top:14px"><summary class="note" style="cursor:pointer">List name and delete</summary><label style="margin:10px 0 0">List name<input id="l-title" value="${esc(L0.name)}"></label>${S.lists.length > 1 ? '<div class="acts"><button class="btn alt sm" id="l-del">Delete this list</button></div>' : ''}</details></div>`;
  if (got.length) h += `<div class="card checkout"><div style="display:flex;justify-content:space-between;align-items:flex-end;gap:12px"><div><small style="color:var(--muted)">Estimated total · ${nGot} item${nGot === 1 ? '' : 's'}</small><div class="big out">${fmt(gotSum)}</div></div><label style="margin:0;flex:0 1 160px">Category${catField('l-cat', S.listCat)}</label></div>
    ${missing ? `<p class="note">${missing} item${missing === 1 ? ' has' : 's have'} no estimate, so ${missing === 1 ? 'it counts' : 'they count'} as £0 for now.</p>` : ''}
    <button class="btn outbtn" id="l-spend" style="margin-top:12px" ${gotSum > 0 ? '' : 'disabled'}>Add ${fmt(gotSum)} estimate to spending</button>
    <p class="note">${gotSum > 0 ? 'This uses your estimates. After adding, you can edit it with the actual prices.' : 'Add a price estimate to at least one item first.'}</p></div>`;
  h += `<div class="card"><h2>Scan a receipt</h2><p class="note" style="margin:0 0 10px">Take a photo of a receipt. Pocket Budget reads the lines on your phone and shows them for you to check before anything is added. The first scan downloads the reader (about 10 MB).</p>
  ${appNeedsUpdate() ? updateNote() : ''}${ocr ? `<p class="warn" id="ocr-status">${esc(ocr.status)}</p>` : `<div class="acts"><button class="btn outbtn sm" id="r-cam">📷 Scan receipt</button><button class="btn alt sm" id="r-pick">Choose a photo</button></div>`}
  <input type="file" id="r-file-cam" accept="image/*" capture="environment" hidden><input type="file" id="r-file" accept="image/*" hidden></div>`;
  return h;
}

function draftView() {
  const d = draft, sum = draftSum(), missing = d.lines.filter(l => l.on && l.price == null).length;
  let h = `<div class="card"><h2>${d.source === 'receipt' ? 'Check your receipt' : 'Check what you bought'}</h2><p class="note" style="margin:-6px 0 10px">Nothing is added until you confirm. Edit, untick or remove any line.</p>
  <label>Shop or description<input id="d-desc" value="${esc(d.desc)}" autocomplete="off"></label><div class="tags" id="d-tags"></div>
  <div class="grid2"><label>Date<input type="date" id="d-date" value="${d.date}"></label><label>Category${catField('d-cat', d.cat)}</label></div>`;
  for (const l of d.lines) h += `<div class="row item"><input type="checkbox" data-don="${l.id}" ${l.on ? 'checked' : ''} aria-label="Include ${esc(l.name)}"><input class="iname ${l.on ? '' : 'done'}" data-dname="${l.id}" value="${esc(l.name)}" aria-label="Item"><input class="iqty" data-dqty="${l.id}" inputmode="numeric" value="${qOf(l)}" aria-label="Quantity"><input class="iprice ${l.price == null && l.on ? 'need' : ''}" data-dprice="${l.id}" inputmode="decimal" placeholder="£" value="${l.price != null ? (l.price / 100).toFixed(2) : ''}" aria-label="Price"><button class="x" data-ddel="${l.id}" aria-label="Remove ${esc(l.name)}">✕</button></div>`;
  if (d.lines.length) h = h.replace(/(<div class="row item">)/, '<div class="colhead"><span>Item</span><span>Qty</span><span>Total £</span></div>$1');
  if (!d.lines.length) h += '<div class="empty" style="padding:10px 0">No lines could be read. Add them yourself or type the total below.</div>';
  h += `<div class="acts"><button class="btn alt sm" id="d-addline">+ Add a line</button></div>
  <div class="totalbox"><div><small>Lines add up to</small><b id="d-sum">${fmt(sum)}</b></div><label style="margin:0">Total paid (£)<input id="d-total" inputmode="decimal" value="${(draftTotal() / 100).toFixed(2)}"></label></div>
  ${missing ? `<p class="warn">${missing} line${missing === 1 ? ' has' : 's have'} no price yet.</p>` : ''}
  ${d.receiptTotal != null && d.receiptTotal !== sum ? `<p class="note">The receipt total is ${fmt(d.receiptTotal)}. The lines add up to ${fmt(sum)}, so a line may have been misread. Total paid uses the receipt total unless you change it.</p>` : ''}
  ${d.source === 'receipt' && d.matchIds.length ? `<label class="check" style="margin-top:10px"><input type="checkbox" id="d-clear" ${d.clear ? 'checked' : ''}> Tick off ${d.matchIds.length} matching item${d.matchIds.length === 1 ? '' : 's'} on my list</label>` : ''}
  <button class="btn outbtn" id="d-ok" style="margin-top:12px">Add ${fmt(draftTotal())} to <span id="d-catname">${esc(d.cat)}</span></button>
  <div class="acts"><button class="btn alt sm" id="d-cancel">Cancel</button></div></div>`;
  return h;
}

function startDraft(source, lines, extra = {}) {
  draft = Object.assign({source, lines, desc: source === 'receipt' ? 'Receipt' : curList().name, date: today(), cat: 'Groceries', total: null, receiptTotal: null, matchIds: [], clear: true, listIds: []}, extra);
  tab = 'list'; msg = ''; render(); scrollTo({top: 0});
}

function wireList() {
  if (tab !== 'list') return;
  const L0 = curList();
  document.querySelectorAll('[data-lpick]').forEach(b => b.onclick = () => { S.listId = b.dataset.lpick; lastAdded = ''; msg = ''; save(); render(); });
  const ln = $('#l-new'); if (ln) ln.onclick = () => { const l = {id: uid(), name: `List ${S.lists.length + 1}`, items: []}; S.lists.push(l); S.listId = l.id; save(); render(); const d = $('details'); d.open = true; const t = $('#l-title'); t.focus(); t.select(); };
  const lt = $('#l-title'); if (lt) lt.onchange = () => { const n = lt.value.trim(); if (n) { L0.name = n; save(); render(); } };
  const ld = $('#l-del'); if (ld) ld.onclick = () => { if (!confirm(`Delete the list "${L0.name}"?`)) return; S.lists = S.lists.filter(l => l !== L0); S.listId = S.lists[0].id; save(); render(); };
  const addItem = () => {
    const name = $('#i-name').value.trim(); if (!name) { $('#i-name').focus(); return; }
    const pr = toPence($('#i-price').value);
    const q = splitQty(name);
    const same = L0.items.find(i => !i.got && i.name.toLowerCase() === q.name.toLowerCase());
    if (same) { same.qty = qOf(same) + q.qty; if (!isNaN(pr)) same.price = pr; lastAdded = `${q.name} (now ${same.qty})`; }
    else { L0.items.push({id: uid(), name: q.name, qty: q.qty, price: isNaN(pr) ? null : pr, got: false}); lastAdded = q.qty > 1 ? `${q.qty}× ${q.name}` : q.name; }
    msg = ''; save(); render(); $('#i-name').focus();
  };
  const ia = $('#i-add'); if (ia) ia.onclick = addItem;
  ['#i-name', '#i-price'].forEach(q => { const el = $(q); if (el) el.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); addItem(); } }; });
  const item = id => L0.items.find(i => i.id === id);
  document.querySelectorAll('[data-iget]').forEach(c => c.onclick = () => { const i = item(c.dataset.iget); if (i) { i.got = !i.got; lastAdded = ''; save(); render(); } });
  document.querySelectorAll('[data-iname]').forEach(c => c.onchange = () => { const i = item(c.dataset.iname); if (i && c.value.trim()) { i.name = c.value.trim(); save(); } });
  document.querySelectorAll('[data-iprice]').forEach(c => c.onchange = () => { const i = item(c.dataset.iprice); if (!i) return; const p = toPence(c.value); i.price = isNaN(p) ? null : p; save(); render(); });
  document.querySelectorAll('[data-idel]').forEach(b => b.onclick = () => { L0.items = L0.items.filter(i => i.id !== b.dataset.idel); save(); render(); });
  document.querySelectorAll('[data-iqty]').forEach(b => b.onclick = () => { const i = item(b.dataset.iqty); if (i) { i.qty = Math.max(1, qOf(i) + Number(b.dataset.d)); save(); render(); } });
  const un = $('#l-untick'); if (un) un.onclick = () => { L0.items.forEach(i => i.got = false); save(); render(); };
  const lc = $('#l-cat'); if (lc) lc.addEventListener('change', () => { if (lc.value !== '__new') { S.listCat = lc.value; save(); } });
  const sp = $('#l-spend');
  if (sp) sp.onclick = () => {
    const got = L0.items.filter(i => i.got), amount = got.reduce((a, i) => a + (lineOf(i) || 0), 0);
    if (!(amount > 0)) return;
    const cat = catVal('l-cat'); S.listCat = cat;
    const t = {id: uid(), date: today(), desc: L0.name, amount, type: 'debit', cat, recurring: false, bankId: null, items: got.map(i => ({name: i.name, qty: qOf(i), unit: i.price, price: lineOf(i)})), estimate: true};
    S.tx.push(t); L0.items = L0.items.filter(i => !i.got);
    lastSpend = t.id; lastAdded = '';
    msg = `Added ${fmt(amount)} to ${cat} using your estimates. You can edit it with the actual prices.`;
    autoMatch(); save(); render(); scrollTo({top: 0, behavior: 'smooth'});
  };
  const rc = $('#r-cam'), rp = $('#r-pick');
  if (rc) rc.onclick = () => $('#r-file-cam').click();
  if (rp) rp.onclick = () => $('#r-file').click();
  ['#r-file-cam', '#r-file'].forEach(q => { const f = $(q); if (f) f.onchange = () => { if (f.files[0]) scanReceipt(f.files[0]); }; });
  wireDraft();
}

function wireDraft() {
  if (!draft) return;
  const line = id => draft.lines.find(l => l.id === id);
  const upd = () => { // refresh the totals without redrawing the form
    const sum = draftSum(); const s = $('#d-sum'); if (s) s.textContent = fmt(sum);
    const t = $('#d-total'); if (t && draft.total == null) t.value = (sum / 100).toFixed(2);
    const ok = $('#d-ok'); if (ok) ok.firstChild.textContent = `Add ${fmt(draftTotal())} to `;
  };
  const bind = (q, fn) => { const el = $(q); if (el) el.oninput = () => fn(el); };
  bind('#d-desc', el => draft.desc = el.value);
  bind('#d-date', el => draft.date = el.value);
  const dc = $('#d-cat');
  if (dc) dc.addEventListener('change', () => { draft.cat = catVal('d-cat'); $('#d-catname').textContent = dc.value === '__new' ? 'new category' : draft.cat; });
  bind('#d-cat-new', el => { draft.cat = el.value.trim() || 'Other'; $('#d-catname').textContent = draft.cat; });
  bind('#d-total', el => { const p = toPence(el.value); draft.total = isNaN(p) ? null : p; upd(); });
  document.querySelectorAll('[data-dname]').forEach(el => el.oninput = () => { const l = line(el.dataset.dname); if (l) l.name = el.value; });
  document.querySelectorAll('[data-dqty]').forEach(el => el.onchange = () => {
    const l = line(el.dataset.dqty); if (!l) return;
    const q = Math.max(1, Math.round(Number(el.value) || 1));
    if (l.unit == null && l.price != null) l.unit = Math.round(l.price / qOf(l));
    l.qty = q; if (l.unit != null) l.price = l.unit * q; render();
  });
  document.querySelectorAll('[data-dprice]').forEach(el => {
    el.oninput = () => { const l = line(el.dataset.dprice); if (!l) return; const p = toPence(el.value); delete l.unit; l.price = el.value.trim() === '' || isNaN(p) ? null : p; upd(); };
    el.onchange = () => render();
  });
  document.querySelectorAll('[data-don]').forEach(el => el.onchange = () => { const l = line(el.dataset.don); if (l) { l.on = el.checked; render(); } });
  document.querySelectorAll('[data-ddel]').forEach(b => b.onclick = () => { draft.lines = draft.lines.filter(l => l.id !== b.dataset.ddel); render(); });
  const al = $('#d-addline'); if (al) al.onclick = () => { draft.lines.push({id: uid(), name: '', price: null, on: true}); render(); const ins = document.querySelectorAll('[data-dname]'); ins[ins.length - 1].focus(); };
  const cl = $('#d-clear'); if (cl) cl.onchange = () => draft.clear = cl.checked;
  const cx = $('#d-cancel'); if (cx) cx.onclick = () => { if (confirm('Discard this without adding it?')) { draft = null; render(); } };
  const ok = $('#d-ok');
  if (ok) ok.onclick = () => {
    draft.cat = catVal('d-cat');
    const amount = draftTotal();
    if (!(amount > 0)) { alert('Enter the total you paid.'); return; }
    if (!draft.date) { alert('Choose a date.'); return; }
    const items = draft.lines.filter(l => l.on && l.name.trim()).map(l => ({name: l.name.trim(), qty: qOf(l), price: l.price}));
    S.tx.push({id: uid(), date: draft.date, desc: draft.desc.trim() || draft.cat, amount, type: 'debit', cat: draft.cat, recurring: false, bankId: null, items});
    const L0 = curList(), gone = new Set(draft.source === 'list' ? draft.listIds : draft.clear ? draft.matchIds : []);
    L0.items = L0.items.filter(i => !gone.has(i.id));
    msg = `Added ${fmt(amount)} to ${draft.cat} on ${ukd(draft.date)}.${gone.size ? ` ${gone.size} item${gone.size === 1 ? '' : 's'} taken off your list.` : ''}`;
    draft = null; autoMatch(); save(); render();
  };
}

/* receipt reading: Tesseract.js runs on the phone; nothing is uploaded */
const OCR_JS = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
let ocrLib = null;
function loadOCR() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!ocrLib) ocrLib = new Promise((ok, bad) => {
    const sc = document.createElement('script'); sc.src = OCR_JS; sc.async = true;
    sc.onload = () => window.Tesseract ? ok(window.Tesseract) : bad(new Error('reader did not load'));
    sc.onerror = () => { ocrLib = null; bad(new Error('Could not download the receipt reader. Check your internet connection.')); };
    document.head.appendChild(sc);
  });
  return ocrLib;
}
// Shrink big photos and boost contrast, which helps on receipts.
async function prepImage(file) {
  const img = await createImageBitmap(file);
  const k = Math.min(1, 2000 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  const g = c.getContext('2d'); g.drawImage(img, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height), px = d.data;
  let lo = 255, hi = 0;
  for (let i = 0; i < px.length; i += 4) { const y = .299 * px[i] + .587 * px[i + 1] + .114 * px[i + 2]; px[i] = y; if (y < lo) lo = y; if (y > hi) hi = y; }
  const span = Math.max(1, hi - lo);
  for (let i = 0; i < px.length; i += 4) { const v = Math.max(0, Math.min(255, (px[i] - lo) * 255 / span)); px[i] = px[i + 1] = px[i + 2] = v; }
  g.putImageData(d, 0, 0); return c;
}
const setOcr = t => { ocr = {status: t}; const el = $('#ocr-status'); if (el) el.textContent = t; else render(); };
async function scanReceipt(file) {
  setOcr('Getting the photo ready…');
  let worker;
  try {
    const canvas = await prepImage(file);
    setOcr('Loading the receipt reader…');
    const T = await loadOCR();
    worker = await T.createWorker('eng', 1, {logger: m => { if (m.status === 'recognizing text') setOcr(`Reading the receipt… ${Math.round(m.progress * 100)}%`); }});
    const {data} = await worker.recognize(canvas);
    const r = parseReceipt(data.text || '');
    ocr = null;
    startDraft('receipt', r.lines, {desc: r.store || 'Receipt', date: r.date || today(), total: r.total, receiptTotal: r.total, matchIds: matchList(r.lines)});
  } catch (e) {
    ocr = null; msg = `Could not read that receipt: ${e.message || e}`; render();
  } finally { if (worker) worker.terminate().catch(() => {}); }
}

// Reads shop, date, total and item lines from receipt text, including quantities written as
// "2 x BEANS 1.40", "BEANS x2 1.40", "2 @ £0.70 1.40" (own line or same line) and the same item printed several times.
function parseReceipt(text) {
  const raw = String(text).split(/\r?\n/).map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const money = /(-)?\s*£?\s*(\d{1,4})\s?[.,]\s?(\d{2})\s*(-)?\s*[A-Z*]{0,2}\s*$/;
  const pence = m => (Number(m[2]) * 100 + Number(m[3])) * (m[1] || m[4] ? -1 : 1);
  const isTotal = /\b(total|balance due|amount due|to pay)\b/i, isSub = /sub\s?-?total|savings|saving|discount/i;
  const skip = /\b(change|cash|card|visa|master\s?card|amex|contactless|chip|pin|vat|tax|tendered|payment|paid|auth|merchant|terminal|tel|www|thank|points|balance|refund due|items?\s?sold)\b/i;
  const at = /(\d{1,3})\s*[@x×]\s*£?\s*(\d{1,4})[.,](\d{2})/i;          // 2 @ £0.70  or  2 x 0.70
  const weighed = /\d+[.,]\d{2,3}\s*kg\s*@/i;                           // 0.512 kg @ £1.20/kg
  let total = null, date = null, pendName = ''; const lines = [];
  for (const l of raw) {
    const named = pendName; pendName = '';
    if (!date) { const m = l.match(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})\b/); if (m) { const d = parseDate(m[0]); const [y, mo, dd] = d.split('-').map(Number); if (mo >= 1 && mo <= 12 && dd >= 1 && dd <= 31 && y >= 2000) date = d; } }
    const qa = l.match(at), hasLetters = /[a-z]{2}/i.test(l.replace(at, '').replace(money, '').replace(/\b(kg|g|lb|each|ea)\b|\/\s*(kg|lb)/gi, ''));
    // A "2 @ £0.70  1.40" or "0.512 kg @ £0.90/kg  0.46" line on its own belongs to the item named just above it.
    if ((qa || weighed.test(l)) && !hasLetters && (named || lines.length)) {
      if (named) lines.push({id: uid(), name: named.slice(0, 60), qty: 1, unit: null, price: null, on: true});
      const prev = lines[lines.length - 1], m = l.replace(qa ? qa[0] : '', '').match(money);
      if (qa) { prev.qty = Math.max(1, +qa[1]); prev.unit = Number(qa[2]) * 100 + Number(qa[3]); }
      if (m) prev.price = pence(m); else if (qa) prev.price = prev.unit * prev.qty;
      continue;
    }
    const m = l.match(money);
    if (!m) { if (/[a-z]{3}/i.test(l) && !skip.test(l) && !isTotal.test(l) && l !== raw[0]) pendName = l; continue; }
    let p = pence(m);
    let name = l.slice(0, m.index).replace(/[£*:\-\s]+$/, '').trim();
    if (isTotal.test(l) && !isSub.test(l)) { if (p > 0 && (total === null || p > total)) total = p; continue; }
    if (skip.test(l) || /sub\s?-?total/i.test(l)) continue;
    let qty = 1, unit = null, mm;
    if ((mm = name.match(at))) { qty = Math.max(1, +mm[1]); unit = Number(mm[2]) * 100 + Number(mm[3]); name = name.replace(mm[0], '').trim(); }
    else if ((mm = name.match(/^(\d{1,2})\s*[x×*]\s*(?=[a-z])(.+)$/i))) { qty = +mm[1]; name = mm[2]; } // "2 x BEANS"; a bare "12 EGGS" is a pack size
    else if ((mm = name.match(/^(.+?)\s+[x×*]\s?(\d{1,2})$/i))) { qty = +mm[2]; name = mm[1]; }
    name = name.replace(/[£*:\-\s]+$/, '').trim();
    if (!/[a-z]{2}/i.test(name)) continue;
    if (unit == null && qty > 1 && p > 0) unit = Math.round(p / qty);
    // The same item printed again on the next line counts as one more.
    const prev = lines[lines.length - 1];
    if (prev && qty === 1 && prev.name.toLowerCase() === name.toLowerCase() && p > 0 && (prev.unit ?? prev.price) === p) { prev.qty = qOf(prev) + 1; prev.unit = p; prev.price = p * prev.qty; continue; }
    lines.push({id: uid(), name: name.slice(0, 60), qty, unit, price: p, on: true});
  }
  const store = raw.find(l => /[a-z]{3}/i.test(l) && !money.test(l)) || '';
  return {store: store.slice(0, 40), date, lines, total};
}

/* ---------- exports: Excel (.xlsx) and PDF, built here with no downloads needed ---------- */
const enc8 = s => new TextEncoder().encode(s);
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = d => { let c = 0xFFFFFFFF; for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
function zip(files) { // stored (uncompressed) zip, enough for an .xlsx
  const parts = [], central = []; let off = 0;
  const u16 = n => [n & 255, (n >>> 8) & 255], u32 = n => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
  for (const [name, text] of files) {
    const data = enc8(text), nm = enc8(name), crc = crc32(data);
    const head = [...u16(20), ...u16(0x0800), ...u16(0), ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(nm.length), ...u16(0)];
    parts.push(new Uint8Array([...u32(0x04034b50), ...head]), nm, data);
    central.push(new Uint8Array([...u32(0x02014b50), ...u16(20), ...head, ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(off)]), nm);
    off += 30 + nm.length + data.length;
  }
  const csize = central.reduce((a, x) => a + x.length, 0);
  const end = new Uint8Array([...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length), ...u32(csize), ...u32(off), ...u16(0)]);
  return new Blob([...parts, ...central, end], {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
}
const xmlEsc = s => String(s ?? '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c])).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
// cols: [{title, kind: 'text'|'date'|'money', width}], rows: arrays of values (money in pence)
function makeXlsx(title, cols, rows) {
  const colL = i => String.fromCharCode(65 + i);
  const cell = (v, k, r, c) => {
    const ref = colL(c) + r;
    if (v === '' || v == null) return '';
    if (k === 'money') return `<c r="${ref}" s="3"><v>${(v / 100).toFixed(2)}</v></c>`;
    if (k === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(v)) { const [y, m, d] = v.split('-').map(Number); return `<c r="${ref}" s="2"><v>${(Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 864e5}</v></c>`; }
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  };
  const head = `<row r="1">${cols.map((c, i) => `<c r="${colL(i)}1" t="inlineStr" s="1"><is><t>${xmlEsc(c.title)}</t></is></c>`).join('')}</row>`;
  const body = rows.map((r, ri) => `<row r="${ri + 2}">${r.map((v, ci) => cell(v, cols[ci].kind, ri + 2, ci)).join('')}</row>`).join('');
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 14}" customWidth="1"/>`).join('')}</cols><sheetData>${head}${body}</sheetData></worksheet>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;£&quot;#,##0.00;[Red]\\-&quot;£&quot;#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf/><xf fontId="1" applyFont="1"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="164" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const sheetName = xmlEsc(title.replace(/[\\\/?*\[\]:]/g, ' ').slice(0, 31) || 'Sheet1');
  return zip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', sheet],
    ['xl/styles.xml', styles],
  ]);
}
// A plain A4 PDF table (Helvetica). Widths are approximate, which is plenty for a statement-style list.
function makePdf(title, subtitle, cols, rows, totals) {
  const W = 595, H = 842, M = 36, LH = 15;
  const cw = ch => ch === ' ' || ch === '.' || ch === ',' || ch === 'i' || ch === 'l' || ch === "'" ? 0.28 : ch === 'm' || ch === 'w' || ch === 'M' || ch === 'W' ? 0.83 : /[A-Z0-9£]/.test(ch) ? 0.64 : 0.52;
  const tw = (t, sz) => [...t].reduce((a, c) => a + cw(c), 0) * sz;
  const fit = (t, w, sz) => { t = String(t ?? ''); if (tw(t, sz) <= w) return t; while (t.length > 1 && tw(t + '…', sz) > w) t = t.slice(0, -1); return t + '…'; };
  const pdfStr = t => { let o = ''; for (const ch of t) { const c = ch === '£' ? 163 : ch === '…' ? 133 : ch === '−' ? 45 : ch.charCodeAt(0); if (c === 40 || c === 41 || c === 92) o += '\\' + ch; else if (c < 32 || c > 255) o += '?'; else if (c > 126) o += '\\' + c.toString(8).padStart(3, '0'); else o += String.fromCharCode(c); } return `(${o})`; };
  const total = cols.reduce((a, c) => a + c.w, 0), scale = (W - 2 * M) / total;
  const xs = []; let x = M; for (const c of cols) { xs.push(x); x += c.w * scale; }
  const fmtCell = (v, c) => c.kind === 'money' ? (v === '' || v == null ? '' : (v < 0 ? '−' : '') + fmt(Math.abs(v))) : c.kind === 'date' ? ukd(v) : String(v ?? '');
  const pages = []; let ops = [], y = 0;
  const text = (t, x, yy, sz, bold, color) => ops.push(`BT ${color || '0.1 0.13 0.12'} rg /${bold ? 'F2' : 'F1'} ${sz} Tf ${x.toFixed(1)} ${yy.toFixed(1)} Td ${pdfStr(t)} Tj ET`);
  const rowAt = (vals, bold, shade, head) => {
    if (shade) ops.push(`0.95 0.96 0.955 rg ${M} ${(y - 4).toFixed(1)} ${W - 2 * M} ${LH} re f`);
    cols.forEach((c, i) => {
      const w = c.w * scale - 6, t = fit(head ? vals[i] : fmtCell(vals[i], c), w, 9);
      const tx = c.kind === 'money' ? xs[i] + c.w * scale - 4 - tw(t, 9) : xs[i] + 2;
      text(t, tx, y, 9, bold, !head && c.kind === 'money' && vals[i] < 0 ? '0.78 0.38 0.12' : null);
    });
    y -= LH;
  };
  const header = first => {
    ops = []; y = H - M - 6;
    if (first) { text(title, M, y, 16, true); y -= 18; text(subtitle, M, y, 10, false, '0.4 0.45 0.44'); y -= 22; }
    ops.push(`0.86 0.9 0.88 rg ${M} ${(y - 5).toFixed(1)} ${W - 2 * M} ${LH + 2} re f`);
    rowAt(cols.map(c => c.title), true, false, true); y -= 2;
  };
  header(true);
  rows.forEach((r, i) => { if (y < M + 30) { pages.push(ops); header(false); } rowAt(r, false, i % 2 === 1); });
  if (totals) { if (y < M + 30) { pages.push(ops); header(false); } y -= 4; ops.push(`0.6 0.65 0.63 RG 0.6 w ${M} ${(y + LH - 2).toFixed(1)} m ${W - M} ${(y + LH - 2).toFixed(1)} l S`); rowAt(totals, true); }
  pages.push(ops);
  const footer = (n, of) => `BT 0.5 0.55 0.54 rg /F1 8 Tf ${M} 20 Td ${pdfStr(`Pocket Budget · ${ukd(today())} · page ${n} of ${of}`)} Tj ET`;
  const objs = [];
  const add = s => (objs.push(s), objs.length);
  const catalog = add(''), pagesObj = add(''), f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'), f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = pages.map((o, i) => {
    const content = o.join('\n') + '\n' + footer(i + 1, pages.length);
    const c = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    return add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${c} 0 R >>`);
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map(k => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n', offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const bytes = new Uint8Array(out.length); for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 255; // content is Latin-1 only
  return new Blob([bytes], {type: 'application/pdf'});
}
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const isAndroidApp = () => /; wv\)/.test(navigator.userAgent) || !!window.PocketBudgetAndroid;
const APK_URL = 'https://github.com/louisuk-data/pocket-budget/releases/download/latest/PocketBudget.apk';
const appNeedsUpdate = () => isAndroidApp() && !(window.PocketBudgetAndroid && window.PocketBudgetAndroid.saveFileBase64);
async function blobB64(blob) { const b = new Uint8Array(await blob.arrayBuffer()); let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); return btoa(s); }
// Saves a file: the Android app asks where to save it; browsers download it.
async function saveFile(name, data, mime) {
  const blob = data instanceof Blob ? data : new Blob([data], {type: mime});
  const A = window.PocketBudgetAndroid;
  if (A && A.saveFileBase64) { A.saveFileBase64(name, blob.type || mime, await blobB64(blob)); return `Choose where to save ${name}.`; }
  if (A && A.saveFile && typeof data === 'string') { A.saveFile(name, mime, data); return `Choose where to save ${name}.`; }
  if (isAndroidApp()) return 'This needs the latest Android app. Update it from Settings, or use the website version to download.';
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 8000);
  return `Downloaded ${name}. It is in your Downloads folder.`;
}
function exportData(which) {
  const p = period(), tx = S.tx.filter(t => inMonth(t.date)).sort((a, b) => a.date < b.date ? -1 : 1);
  const base = `pocket-budget-${slug(p.kind === 'month' ? ym : p.kind === 'bucket' ? p.label : p.from + '-to-' + p.to)}`;
  if (which === 'summary') {
    const agg = {};
    for (const t of tx) { const k = t.date.slice(0, 7) + '|' + t.cat; const a = agg[k] = agg[k] || {in: 0, out: 0}; if (t.type === 'credit') a.in += t.amount; else a.out += t.amount; }
    const keys = Object.keys(agg).sort();
    const rows = keys.map(k => { const [m, c] = k.split('|'), a = agg[k]; return [monthName(m), c, a.in, -a.out, a.in - a.out, S.budgets[c] || '']; });
    const tin = keys.reduce((s, k) => s + agg[k].in, 0), tout = keys.reduce((s, k) => s + agg[k].out, 0);
    return {name: `${base}-summary`, title: `Totals by month and category: ${p.label}`, rows,
      cols: [{title: 'Month', kind: 'text', w: 90, width: 16}, {title: 'Category', kind: 'text', w: 110, width: 18}, {title: 'Money in', kind: 'money', w: 75}, {title: 'Money out', kind: 'money', w: 75}, {title: 'Net', kind: 'money', w: 75}, {title: 'Monthly budget', kind: 'money', w: 80, width: 15}],
      totals: ['Total', '', tin, -tout, tin - tout, '']};
  }
  const cat = which.startsWith('cat:') ? which.slice(4) : '';
  const list = tx.filter(t => !cat || t.cat === cat);
  const rows = list.map(t => [t.date, t.desc || '', t.cat, t.type === 'credit' ? 'In' : 'Out', signed(t), t.recurring ? 'Yes' : '', (t.items || []).map(i => qtyLabel(i) + i.name + (i.price != null ? ' ' + fmt(i.price) : '')).join('; ')]);
  const net = list.reduce((a, t) => a + signed(t), 0);
  return {name: `${base}${cat ? '-' + slug(cat) : ''}`, title: `${cat ? cat + ': ' : 'Entries: '}${p.label}`, rows,
    cols: [{title: 'Date', kind: 'date', w: 58, width: 12}, {title: 'Description', kind: 'text', w: 150, width: 28}, {title: 'Category', kind: 'text', w: 85, width: 16}, {title: 'In/Out', kind: 'text', w: 40, width: 8}, {title: 'Amount', kind: 'money', w: 70, width: 13}, {title: 'Monthly', kind: 'text', w: 45, width: 9}, {title: 'Items', kind: 'text', w: 140, width: 40}],
    totals: ['', `${list.length} entries`, '', '', net, '', '']};
}
function wireExport() {
  document.querySelectorAll('[data-exp]').forEach(b => b.onclick = async () => {
    const [which, fmtType] = b.dataset.exp.split('#');
    const d = exportData(which);
    if (!d.rows.length) { msg = 'Nothing to export for these dates.'; render(); return; }
    try {
      msg = fmtType === 'pdf'
        ? await saveFile(d.name + '.pdf', makePdf(d.title, `Exported from Pocket Budget on ${ukd(today())}`, d.cols, d.rows, d.totals), 'application/pdf')
        : await saveFile(d.name + '.xlsx', makeXlsx(d.title, d.cols, [...d.rows, d.totals]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    } catch (e) { msg = 'Could not make the file: ' + e.message; }
    render();
  });
}

/* ---------- choosing the period ---------- */
function periodView() {
  const p = period();
  const seg = k => pkind === k ? 'on' : '';
  let h = `<div class="card"><h2>Show</h2><div class="seg"><button data-pk="month" class="${seg('month')}">Month</button><button data-pk="bucket" class="${seg('bucket')}">Buckets</button><button data-pk="range" class="${seg('range')}">Date range</button></div>`;
  if (pkind === 'month') h += `<label>Month<input type="month" id="pm" value="${ym}"></label>`;
  if (pkind === 'bucket') {
    h += `<p class="note" style="margin:0 0 10px">A bucket is your own budget period with a start and end date, for example pay day to the day before the next pay day.</p>`;
    const bs = sortedBuckets();
    if (!bs.length) h += '<div class="empty" style="padding:8px 0">No buckets yet. Add one below.</div>';
    for (const b of bs) h += `<div class="row"><div class="l"><div>${esc(b.name)}${p.kind === 'bucket' && b.id === bucketId ? '<span class="chip ok">Showing</span>' : ''}</div><small>${ukd(b.from)} – ${ukd(b.to)}</small></div><div class="acts" style="margin:0;flex-wrap:nowrap"><button class="btn sm" data-bshow="${b.id}">Show</button><button class="btn alt sm" data-bdel="${b.id}" aria-label="Delete ${esc(b.name)}">✕</button></div></div>`;
    h += `<h2 style="margin-top:16px">Add a bucket</h2><label>Name<input id="b-name" placeholder="e.g. Pay period"></label>
    <div class="grid2"><label>Starts<input type="date" id="b-from"></label><label>Ends<input type="date" id="b-to"></label></div>
    <label class="check"><input type="checkbox" id="b-rep"> Repeat every month for a year</label>
    <button class="btn alt" id="badd" style="width:100%">Add bucket</button>`;
  }
  if (pkind === 'range') {
    h += `<p class="note" style="margin:0 0 10px">Look at any dates without saving a bucket. Budgets are not shown for a free range.</p>
    <div class="grid2"><label>From<input type="date" id="r-from" value="${range.from}"></label><label>To<input type="date" id="r-to" value="${range.to}"></label></div>
    <button class="btn" id="rapply">Show these dates</button>
    <div class="acts"><button class="btn alt sm" data-rq="7">Last 7 days</button><button class="btn alt sm" data-rq="30">Last 30 days</button><button class="btn alt sm" data-rq="90">Last 3 months</button><button class="btn alt sm" data-rq="ytd">This year</button><button class="btn alt sm" data-rq="ly">Last year</button></div>`;
  }
  return h + `<div class="acts" style="justify-content:flex-end"><button class="btn alt sm" id="pdone">Done</button></div></div>`;
}
function wirePeriod() {
  document.querySelectorAll('[data-pk]').forEach(b => b.onclick = () => {
    pkind = b.dataset.pk;
    if (pkind === 'bucket' && !S.buckets.some(x => x.id === bucketId)) {
      const t = today(), bs = sortedBuckets();
      bucketId = (bs.find(x => x.from <= t && x.to >= t) || bs[bs.length - 1] || {}).id || '';
    }
    if (pkind === 'range' && !range.from) range = {from: addDays(today(), -29), to: today()};
    editId = ''; render();
  });
  const pm = $('#pm'); if (pm) pm.onchange = () => { if (/^\d{4}-\d{2}$/.test(pm.value)) { ym = pm.value; render(); } };
  document.querySelectorAll('[data-bshow]').forEach(b => b.onclick = () => { bucketId = b.dataset.bshow; pkind = 'bucket'; periodOpen = false; render(); });
  document.querySelectorAll('[data-bdel]').forEach(b => b.onclick = () => {
    const bk = S.buckets.find(x => x.id === b.dataset.bdel);
    if (!bk || !confirm(`Delete the bucket "${bk.name}"? Your entries are not affected.`)) return;
    S.buckets = S.buckets.filter(x => x.id !== bk.id); if (bucketId === bk.id) bucketId = ''; save(); render();
  });
  const ba = $('#badd');
  if (ba) ba.onclick = () => {
    const name = $('#b-name').value.trim() || 'Bucket', from = $('#b-from').value, to = $('#b-to').value;
    if (!from || !to || to < from) { alert('Choose a start date and an end date on or after it.'); return; }
    const n = $('#b-rep').checked ? 12 : 1, made = [];
    for (let i = 0; i < n; i++) {
      const f = addMonths(from, i), t = addMonths(to, i);
      made.push({id: uid(), name: n > 1 ? `${name} (${shortMonth(f.slice(0, 7))})` : name, from: f, to: t});
    }
    S.buckets.push(...made); save();
    const td = today(); bucketId = (made.find(x => x.from <= td && x.to >= td) || made[0]).id; pkind = 'bucket'; render();
  };
  const ra = $('#rapply');
  if (ra) ra.onclick = () => {
    let f = $('#r-from').value, t = $('#r-to').value;
    if (!f || !t) { alert('Choose both dates.'); return; }
    if (t < f) [f, t] = [t, f];
    range = {from: f, to: t}; pkind = 'range'; periodOpen = false; render();
  };
  document.querySelectorAll('[data-rq]').forEach(b => b.onclick = () => {
    const t = today(), y = t.slice(0, 4), q = b.dataset.rq;
    range = q === 'ytd' ? {from: `${y}-01-01`, to: t} : q === 'ly' ? {from: `${y - 1}-01-01`, to: `${y - 1}-12-31`} : {from: addDays(t, 1 - Number(q)), to: t};
    pkind = 'range'; periodOpen = false; render();
  });
  const pd = $('#pdone'); if (pd) pd.onclick = () => { periodOpen = false; render(); };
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

let rendering = false, renderAgain = false;
function render() {
  // A field losing focus while the screen redraws can ask for another redraw; do it straight after.
  if (rendering) { renderAgain = true; return; }
  rendering = true;
  try { draw(); } finally { rendering = false; }
  if (renderAgain) { renderAgain = false; render(); }
}
function draw() {
  const p = period();
  $('#month').textContent = p.label;
  $('#psub').textContent = p.sub || 'Tap to change';
  $('#ptitle').setAttribute('aria-expanded', periodOpen);
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  const dated = tab === 'budget' || tab === 'tx';
  if (!dated) periodOpen = false;
  if (tab !== 'budget') quick = '';
  document.querySelector('header').classList.toggle('plain', !dated);
  $('#ttl').textContent = {list: 'Lists', calc: 'Take-home pay', rec: 'Reconcile', set: 'Settings'}[tab] || '';
  const views = {budget: budgetView, tx: txView, list: listView, calc: calcView, rec: recView, set: setView};
  $('#view').innerHTML = (periodOpen ? periodView() : '') + views[tab]() + (quick ? quickView() : '');
  document.body.classList.toggle('modal-open', !!quick);
  wire();
  calcOut();
}

function wire() {
  wirePeriod(); wireEntries(); wireList(); wireExport(); wireCats(); wireTheme(); wireRoutine();
  const tipOk = $('#tip-ok'); if (tipOk) tipOk.onclick = () => { ls.set('pocketbudget.tip.add', '1'); render(); };
  document.querySelectorAll('[data-quickcat]').forEach(b => b.onclick = () => { quick = entryType = 'debit'; quickCat = b.dataset.quickcat; msg = ''; render(); setTimeout(() => { const a = $('#f-amt'); if (a) a.focus(); }, 60); });
  document.querySelectorAll('[data-quick]').forEach(b => b.onclick = () => { ls.set('pocketbudget.tip.add', '1'); quickCat = ''; quick = entryType = b.dataset.quick; msg = ''; render(); setTimeout(() => { const a = $('#f-amt'); if (a) a.focus(); }, 60); });
  const qc = $('#qclose'); if (qc) qc.onclick = () => { quick = ''; quickCat = ''; render(); };
  const qm = $('#qmodal'); if (qm) qm.onclick = e => { if (e.target === qm) { quick = ''; quickCat = ''; render(); } };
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
  document.querySelectorAll('[data-type]').forEach(b => b.onclick = () => { entryType = b.dataset.type; if (quick) quick = entryType; render(); });
  const add = $('#add');
  if (add) add.onclick = () => {
    const amount = toPence($('#f-amt').value), date = $('#f-date').value;
    if (isNaN(amount) || amount <= 0 || !date) { alert('Enter an amount and a date.'); return; }
    const desc = $('#f-desc').value.trim(), cat = catVal('f-cat');
    S.tx.push({id: uid(), date, desc, amount, type: entryType, cat, recurring: $('#f-rec').checked, bankId: null});
    if (quick) { quick = ''; quickCat = ''; msg = `Added ${entryType === 'debit' ? 'spending' : 'income'}: ${fmt(amount)}${desc ? ' for ' + desc : ''} (${cat}).`; }
    autoMatch(); save(); render();
  };
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
    const t = S.tx.find(x => x.id === b.dataset.del);
    if (t && t.bankId) { const bk = S.bank.find(x => x.id === t.bankId); if (bk) bk.txId = null; }
    if (!confirm('Delete this entry?')) return;
    S.tx = S.tx.filter(x => x.id !== b.dataset.del); editId = ''; ed = null; save(); render();
  });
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
  if (ex) ex.onclick = async () => { msg = await saveFile(`pocket-budget-${today()}.json`, JSON.stringify(S), 'application/json'); render(); };
  const up = $('#apk-update'); if (up) up.onclick = () => { location.href = APK_URL; };
  const cb = $('#copybk');
  if (cb) cb.onclick = async () => { try { await navigator.clipboard.writeText(JSON.stringify(S)); msg = 'Backup copied. Paste it somewhere safe.'; } catch (e) { msg = 'Could not copy. Use Save backup instead.'; } render(); };
  const pr = $('#pasterestore');
  if (pr) pr.onclick = () => { try { const d = JSON.parse($('#pastebk').value); if (!d.tx) throw 0; S = normalize(d); save(); L.lastSync = ''; saveLive(); msg = 'Backup restored.'; } catch (e) { msg = 'That text is not a Pocket Budget backup.'; } render(); };
  const rs = $('#restore');
  if (rs) rs.onchange = async () => {
    try { const d = JSON.parse(await rs.files[0].text()); if (!d.tx) throw 0; S = normalize(d); save(); L.lastSync = ''; saveLive(); msg = 'Backup restored.'; }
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
  if (wipe) wipe.onclick = () => { if (confirm('Delete everything on this phone? This cannot be undone.')) { S = normalize({}); draft = null; save(); L.lastSync = ''; saveLive(); render(); } };
}

$('#prev').onclick = () => { msg = ''; shiftPeriod(-1); };
$('#next').onclick = () => { msg = ''; shiftPeriod(1); };
$('#ptitle').onclick = () => { periodOpen = !periodOpen; render(); if (periodOpen) scrollTo({top: 0, behavior: 'smooth'}); };
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { tab = b.dataset.tab; msg = ''; editId = ''; if (!busy) lmsg = ''; render(); scrollTo({top: 0}); });
setTheme(curTheme()); applyBg();
render();
checkPayment();
// Coming back from the bank login: check the connection; otherwise top up the feed if it is over 6 hours old.
function wake() {
  if (!liveReady() || busy) return;
  if (L.waiting) run(async () => (await refreshStatus()) ? await syncBank() : '');
  else if (L.links.length && (!L.lastSync || Date.now() - new Date(L.lastSync) > 6 * 36e5)) run(syncBank);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { wake(); if (ls.get('pocketbudget.paying')) checkPayment(); } });
wake();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
