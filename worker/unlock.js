// Pocket Budget unlock checker: a Cloudflare Worker that asks Stripe whether a £2 payment went through.
// It only reads payments; it cannot move money. Setup: see worker/PAYMENTS.md.
//
// Settings (Cloudflare dashboard → this Worker → Settings → Variables and Secrets):
//   STRIPE_KEY     a Stripe restricted key with "Checkout Sessions: Read" only   (secret)
//   PAYMENT_LINK   the payment link ID, starts plink_                              (plain text)
//   APP_ORIGIN     https://louisuk-data.github.io                                  (plain text)
'use strict';

const json = (env, data, status = 200) => new Response(JSON.stringify(data), {status, headers: {
  'Content-Type': 'application/json', 'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': env.APP_ORIGIN || '*', Vary: 'Origin',
}});

async function stripe(env, path) {
  const r = await fetch('https://api.stripe.com/v1' + path, {headers: {Authorization: `Bearer ${env.STRIPE_KEY}`}});
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error?.message || `Stripe error ${r.status}`);
  return d;
}
const paid = (env, s) => s && s.payment_status === 'paid' && (!env.PAYMENT_LINK || s.payment_link === env.PAYMENT_LINK);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, {status: 204, headers: {'Access-Control-Allow-Origin': env.APP_ORIGIN || '*', 'Access-Control-Allow-Methods': 'GET', 'Access-Control-Max-Age': '86400'}});
    if (req.method !== 'GET') return json(env, {ok: false, error: 'Not allowed'}, 405);
    try {
      // Restore or return from the payment page: check one payment by its code.
      if (url.pathname === '/verify') {
        const id = url.searchParams.get('session_id') || '';
        if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return json(env, {ok: false});
        const s = await stripe(env, `/checkout/sessions/${id}`);
        return json(env, paid(env, s) ? {ok: true, code: s.id} : {ok: false});
      }
      // Android app: find a recent payment made from this phone (its random reference).
      if (url.pathname === '/check') {
        const ref = url.searchParams.get('ref') || '';
        if (!/^[a-z0-9]{8,40}$/.test(ref) || !env.PAYMENT_LINK) return json(env, {ok: false});
        const list = await stripe(env, `/checkout/sessions?payment_link=${encodeURIComponent(env.PAYMENT_LINK)}&status=complete&limit=100`);
        const s = (list.data || []).find(x => x.client_reference_id === ref && paid(env, x));
        return json(env, s ? {ok: true, code: s.id} : {ok: false});
      }
      return json(env, {ok: false, error: 'Not found'}, 404);
    } catch (e) {
      return json(env, {ok: false, error: e.message}, 502);
    }
  },
};
