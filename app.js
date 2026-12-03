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

function load() {
  try { const s = JSON.parse(localStorage.getItem(KEY)); if (s && s.tx) return s; } catch (e) {}
  return {tx: [], budgets: {}, bank: []};
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { msg = 'Could not save: storage is full or blocked.'; } }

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
  for (const r of rows.slice(1)) {
    const date = parseDate(r[iDate]); if (!date) { skipped++; continue; }
    let amt;
    if (iAmt >= 0) amt = toPence(r[iAmt]);
    else { const o = toPence(r[iOut] || '0') || 0, i = toPence(r[iIn] || '0') || 0; amt = i - o; }
    if (isNaN(amt) || amt === 0) { skipped++; continue; }
    const desc = (iDesc >= 0 ? r[iDesc] : '').trim();
    const id = `${date}|${amt}|${desc}`;
    if (S.bank.some(b => b.id === id)) { skipped++; continue; }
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
  let h = `<div class="card"><div class="sum"><div><b class="good">${fmt(inc)}</b><span>Money in</span></div><div><b class="bad">${fmt(out)}</b><span>Money out</span></div><div><b class="${net < 0 ? 'bad' : 'good'}">${fmt(net)}</b><span>Left</span></div></div></div>`;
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
  let h = `<div class="card"><h2>Import bank statement</h2><p style="margin:0 0 10px;color:var(--muted)">Download a CSV from your bank's app or website and pick it here. Nothing leaves your phone.</p><input type="file" id="csv" accept=".csv,text/csv"><div class="acts"><button class="btn alt sm" id="rematch">Re-run matching</button></div>${msg ? `<p class="warn">${esc(msg)}</p>` : ''}</div>`;
  h += `<div class="card"><div class="sum"><div><b>${bank.length - un.length}</b><span>Matched</span></div><div><b class="${un.length ? 'warn' : ''}">${un.length}</b><span>Not in budget</span></div><div><b class="${planned.length ? 'warn' : ''}">${planned.length}</b><span>Not yet seen</span></div></div></div>`;
  h += '<div class="card"><h2>On your statement, not in your budget</h2>';
  if (!un.length) h += '<div class="empty">All clear.</div>';
  for (const b of un) {
    const type = b.amount < 0 ? 'debit' : 'credit';
    const opts = planned.filter(t => t.type === type).map(t => `<option value="${t.id}">${esc(t.desc || t.cat)} ${fmt(t.amount)} (${t.date.slice(8)}/${t.date.slice(5, 7)})</option>`).join('');
    h += `<div class="row" style="display:block"><div style="display:flex;justify-content:space-between;gap:10px"><div class="l"><div>${esc(b.desc || 'Bank line')}</div><small>${b.date.slice(8)}/${b.date.slice(5, 7)}</small></div><div class="amt ${b.amount > 0 ? 'good' : ''}">${b.amount > 0 ? '+' : '−'}${fmt(Math.abs(b.amount))}</div></div><div class="acts"><button class="btn sm" data-addbank="${esc(b.id)}">Add to budget</button>${opts ? `<select data-pick="${esc(b.id)}" style="width:auto;max-width:55%"><option value="">Match to…</option>${opts}</select>` : ''}</div></div>`;
  }
  h += '</div><div class="card"><h2>In your budget, not on the statement yet</h2>';
  if (!planned.length) h += '<div class="empty">All clear.</div>';
  for (const t of planned) h += `<div class="row"><div class="l"><div>${esc(t.desc || t.cat)}</div><small>${t.date.slice(8)}/${t.date.slice(5, 7)}</small></div><div class="amt">${t.type === 'credit' ? '+' : '−'}${fmt(t.amount)}</div></div>`;
  return h + '</div>';
}

function setView() {
  return `<div class="card"><h2>Backup</h2><p style="margin:0 0 10px;color:var(--muted)">Your data lives only on this phone. Save a backup now and then.</p><div class="acts"><button class="btn" id="export">Save backup</button></div><label style="margin-top:12px">Restore from backup<input type="file" id="restore" accept=".json,application/json"></label>${msg ? `<p class="warn">${esc(msg)}</p>` : ''}</div>
  <div class="card"><h2>Danger zone</h2><button class="btn alt" id="wipe">Delete all data</button></div>
  <div class="card"><h2>Live bank connection</h2><p style="margin:0;color:var(--muted)">Not switched on yet. Statement import works now. A live feed needs a small free server to hold your bank keys safely, which is the next step.</p></div>`;
}

function render() {
  $('#month').textContent = monthName(ym);
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $('#view').innerHTML = {budget: budgetView, tx: txView, rec: recView, set: setView}[tab]();
  wire();
}

function wire() {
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
  const rs = $('#restore');
  if (rs) rs.onchange = async () => {
    try { const d = JSON.parse(await rs.files[0].text()); if (!d.tx) throw 0; S = {tx: d.tx, budgets: d.budgets || {}, bank: d.bank || []}; save(); msg = 'Backup restored.'; }
    catch (e) { msg = 'That file is not a Pocket Budget backup.'; }
    render();
  };
  const wipe = $('#wipe');
  if (wipe) wipe.onclick = () => { if (confirm('Delete everything on this phone? This cannot be undone.')) { S = {tx: [], budgets: {}, bank: []}; save(); render(); } };
}

$('#prev').onclick = () => { msg = ''; shiftMonth(-1); };
$('#next').onclick = () => { msg = ''; shiftMonth(1); };
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => { tab = b.dataset.tab; msg = ''; render(); });
render();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
