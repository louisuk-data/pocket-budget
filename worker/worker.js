// Pocket Budget bank bridge: a Cloudflare Worker that talks to the Enable Banking API.
// It keeps your Enable Banking key and your bank session, so neither lives in the public app.
//
// Settings (Cloudflare dashboard → your Worker → Settings → Variables and Secrets):
//   EB_APP_ID       Enable Banking application ID                (secret)
//   EB_PRIVATE_KEY  full text of the .pem file Enable Banking gave you (secret)
//   PASSPHRASE      a long password you also type into Pocket Budget  (secret)
//   APP_ORIGIN      https://louisuk-data.github.io                  (plain text)
//   APP_URL         https://louisuk-data.github.io/pocket-budget/   (plain text)
// Binding (Settings → Bindings → KV namespace): variable name POCKET_KV
'use strict';

const EB = 'https://api.enablebanking.com';
const enc = new TextEncoder();
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlStr = s => b64url(enc.encode(s));

/* ---------- signing ---------- */
function derLen(n) {
  if (n < 128) return [n];
  const out = []; while (n) { out.unshift(n & 255); n >>= 8; }
  return [0x80 | out.length, ...out];
}
// Enable Banking keys may come as PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto needs PKCS#8, so wrap it.
function pemToPkcs8(pem) {
  const isPkcs1 = /BEGIN RSA PRIVATE KEY/.test(pem);
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(body), c => c.charCodeAt(0));
  if (!isPkcs1) return der;
  const algId = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLen(der.length)];
  const inner = [0x02, 0x01, 0x00, ...algId, ...octet];
  const total = inner.length + der.length;
  const out = new Uint8Array(1 + derLen(total).length + total);
  out.set([0x30, ...derLen(total), ...inner]); out.set(der, out.length - der.length);
  return out;
}
let keyCache = null;
async function signingKey(env) {
  if (!keyCache) keyCache = crypto.subtle.importKey('pkcs8', pemToPkcs8(env.EB_PRIVATE_KEY), {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['sign']);
  return keyCache;
}
async function jwt(env) {
  const iat = Math.floor(Date.now() / 1000);
  const head = b64urlStr(JSON.stringify({typ: 'JWT', alg: 'RS256', kid: env.EB_APP_ID}));
  const body = b64urlStr(JSON.stringify({iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + 3600}));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await signingKey(env), enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}
async function eb(env, path, opts = {}) {
  const r = await fetch((env.EB_API || EB) + path, {
    method: opts.method || 'GET',
    headers: {Authorization: `Bearer ${await jwt(env)}`, 'Content-Type': 'application/json'},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch (e) { data = {message: text}; }
  if (!r.ok) { const err = new Error(data.message || data.error || `Enable Banking error ${r.status}`); err.status = r.status; err.detail = data; throw err; }
  return data;
}

/* ---------- helpers ---------- */
function sameSecret(a, b) {
  a = String(a || ''); b = String(b || '');
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0 && b.length > 0;
}
const cors = env => ({
  'Access-Control-Allow-Origin': env.APP_ORIGIN,
  'Access-Control-Allow-Headers': 'Content-Type, X-Pocket-Key',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin',
});
const json = (env, data, status = 200) => new Response(JSON.stringify(data), {status, headers: {...cors(env), 'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
function page(env, title, text, ok) {
  const back = env.APP_URL ? `<a href="${esc(env.APP_URL)}">Back to Pocket Budget</a>` : '';
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#070f11;color:#e8f0ef;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;box-sizing:border-box}div{max-width:420px;text-align:center}h1{font-size:22px;color:${ok ? '#5fd3a5' : '#f0a35e'}}a{display:inline-block;margin-top:12px;padding:12px 20px;border-radius:12px;background:#5fd3a5;color:#04211a;text-decoration:none;font-weight:600}</style>
<div><h1>${esc(title)}</h1><p>${esc(text)}</p>${back}</div>`, {status: ok ? 200 : 400, headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}});
}
const isoDay = d => d.toISOString().slice(0, 10);

/* ---------- routes ---------- */
async function banks(env, url) {
  const country = (url.searchParams.get('country') || 'GB').toUpperCase().slice(0, 2);
  const d = await eb(env, `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal`);
  const list = (d.aspsps || []).map(a => ({name: a.name, country: a.country, maxDays: Math.floor((a.maximum_consent_validity || 7776000) / 86400)}));
  list.sort((a, b) => a.name.localeCompare(b.name));
  return json(env, {banks: list});
}

async function connect(env, req, url) {
  const {bank, country = 'GB'} = await req.json();
  if (!bank) return json(env, {error: 'Pick a bank first.'}, 400);
  const d = await eb(env, `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal`);
  const a = (d.aspsps || []).find(x => x.name === bank);
  if (!a) return json(env, {error: `${bank} is not available through Enable Banking.`}, 400);
  const days = Math.min(180, Math.floor((a.maximum_consent_validity || 7776000) / 86400));
  const state = crypto.randomUUID();
  const r = await eb(env, '/auth', {method: 'POST', body: {
    access: {valid_until: new Date(Date.now() + days * 864e5).toISOString()},
    aspsp: {name: a.name, country: a.country},
    state, redirect_url: `${url.origin}/callback`, psu_type: 'personal',
  }});
  await env.POCKET_KV.put(`state:${state}`, JSON.stringify({bank: a.name, country: a.country}), {expirationTtl: 3600});
  return json(env, {url: r.url});
}

async function callback(env, url) {
  const state = url.searchParams.get('state') || '';
  const code = url.searchParams.get('code');
  const pending = state && await env.POCKET_KV.get(`state:${state}`);
  if (!pending) return page(env, 'Link expired', 'This bank login was not started from Pocket Budget, or it took over an hour. Start again from Settings.', false);
  await env.POCKET_KV.delete(`state:${state}`);
  if (!code) return page(env, 'Not connected', url.searchParams.get('error_description') || url.searchParams.get('error') || 'The bank did not give permission.', false);
  const s = await eb(env, '/sessions', {method: 'POST', body: {code}});
  const accounts = (s.accounts || []).map(a => ({
    uid: a.uid,
    name: a.name || a.product || a.details || 'Account',
    currency: a.currency || 'GBP',
    last4: String(a.account_id?.iban || a.account_id?.other?.identification || '').replace(/\s/g, '').slice(-4),
  }));
  const old = await env.POCKET_KV.get('session', 'json');
  const keep = (old?.links || []).filter(l => l.bank !== s.aspsp?.name);
  const link = {bank: s.aspsp?.name || JSON.parse(pending).bank, linked_at: new Date().toISOString(), session_id: s.session_id, valid_until: s.access?.valid_until || null, accounts};
  await env.POCKET_KV.put('session', JSON.stringify({links: [...keep, link]}));
  return page(env, 'Bank connected', `${link.bank}: ${accounts.length} account${accounts.length === 1 ? '' : 's'} linked. Go back to Pocket Budget and tap Sync.`, true);
}

async function status(env) {
  const s = await env.POCKET_KV.get('session', 'json');
  const links = (s?.links || []).map(({bank, linked_at, valid_until, accounts}) => ({bank, linked_at, valid_until, accounts}));
  return json(env, {connected: links.length > 0, links});
}

function toLine(t, acc) {
  if (t.status && t.status !== 'BOOK') return null; // pending lines change, so wait until they are booked
  const amt = Math.round(parseFloat(t.transaction_amount?.amount) * 100);
  if (!amt) return null;
  const out = t.credit_debit_indicator === 'DBIT';
  const party = out ? t.creditor?.name : t.debtor?.name;
  const info = [].concat(t.remittance_information || []).join(' ').trim();
  const desc = [party, info].filter(Boolean).join(' · ') || (out ? 'Payment' : 'Money in');
  const date = (t.booking_date || t.value_date || t.transaction_date || '').slice(0, 10);
  if (!date) return null;
  const ref = t.entry_reference || t.transaction_id || `${date}|${amt}|${desc}`;
  return {id: `eb|${acc.uid}|${ref}`, date, amount: out ? -Math.abs(amt) : Math.abs(amt), desc, account: acc.name + (acc.last4 ? ` ••${acc.last4}` : '')};
}

async function transactions(env, url) {
  const s = await env.POCKET_KV.get('session', 'json');
  if (!s?.links?.length) return json(env, {error: 'No bank connected yet.'}, 409);
  const min = new Date(Date.now() - 730 * 864e5);
  let from = new Date((url.searchParams.get('from') || '') + 'T00:00:00Z');
  if (isNaN(from) || from < min) from = new Date(Date.now() - 90 * 864e5);
  const lines = [], problems = [];
  for (const link of s.links) {
    for (const acc of link.accounts) {
      try {
        let key = null, pages = 0;
        do {
          const q = new URLSearchParams({date_from: isoDay(from)});
          if (key) q.set('continuation_key', key);
          const d = await eb(env, `/accounts/${encodeURIComponent(acc.uid)}/transactions?${q}`);
          for (const t of d.transactions || []) { const l = toLine(t, acc); if (l) lines.push(l); }
          key = d.continuation_key; pages++;
        } while (key && pages < 25);
      } catch (e) {
        const expired = e.status === 401 || e.status === 403 || /expired|revoked|invalid session/i.test(e.message);
        problems.push(`${link.bank} ${acc.name}: ${expired ? 'bank access has ended. Reconnect from Settings.' : e.message}`);
      }
    }
  }
  return json(env, {lines, problems});
}

async function disconnect(env) {
  const s = await env.POCKET_KV.get('session', 'json');
  for (const l of s?.links || []) { try { await eb(env, `/sessions/${encodeURIComponent(l.session_id)}`, {method: 'DELETE'}); } catch (e) { /* already gone */ } }
  await env.POCKET_KV.delete('session');
  return json(env, {connected: false});
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/callback') return await callback(env, url);
      if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: cors(env)});
      if (!env.PASSPHRASE || !env.EB_APP_ID || !env.EB_PRIVATE_KEY || !env.POCKET_KV) return json(env, {error: 'Worker is missing a setting. Check EB_APP_ID, EB_PRIVATE_KEY, PASSPHRASE and the POCKET_KV binding.'}, 500);
      if (!sameSecret(req.headers.get('X-Pocket-Key'), env.PASSPHRASE)) return json(env, {error: 'Wrong passphrase.'}, 401);
      if (req.method === 'GET' && url.pathname === '/banks') return await banks(env, url);
      if (req.method === 'POST' && url.pathname === '/connect') return await connect(env, req, url);
      if (req.method === 'GET' && url.pathname === '/status') return await status(env);
      if (req.method === 'GET' && url.pathname === '/transactions') return await transactions(env, url);
      if (req.method === 'POST' && url.pathname === '/disconnect') return await disconnect(env);
      return json(env, {error: 'Not found'}, 404);
    } catch (e) {
      if (url.pathname === '/callback') return page(env, 'Something went wrong', e.message, false);
      return json(env, {error: e.message}, e.status && e.status < 500 ? 400 : 502);
    }
  },
};
