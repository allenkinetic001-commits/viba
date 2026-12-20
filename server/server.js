// viba backend: a thin, safe proxy in front of the Nomba API.
// The Nomba client secret lives ONLY here (env vars) and never reaches the browser.
require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const ENV = process.env.NOMBA_ENV === 'production' ? 'production' : 'sandbox';
const BASE = ENV === 'production' ? 'https://api.nomba.com' : 'https://sandbox.nomba.com';
const { NOMBA_CLIENT_ID: CID, NOMBA_CLIENT_SECRET: SECRET, NOMBA_ACCOUNT_ID: ACC } = process.env;
if (!CID || !SECRET || !ACC) {
  console.error('Missing NOMBA_CLIENT_ID / NOMBA_CLIENT_SECRET / NOMBA_ACCOUNT_ID (see .env.example)');
  process.exit(1);
}
const MAX = Number(process.env.MAX_AMOUNT || 50000); // hard cap per operation, in naira
const SENDER = process.env.SENDER_NAME || 'Viba';
const CALLBACK = process.env.CALLBACK_URL || (process.env.ALLOWED_ORIGIN || '').split(',')[0] || '';

const fail = (status, message) => Object.assign(new Error(message), { status });

// ---- Nomba auth (cached until shortly before expiry) ----
let tok = null, tokExp = 0;
async function token() {
  if (tok && Date.now() < tokExp - 60000) return tok;
  const r = await fetch(BASE + '/v1/auth/token/issue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', accountId: ACC },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: CID, client_secret: SECRET }),
  });
  const j = await r.json().catch(() => ({}));
  if (String(j.code) !== '00' || !j.data) throw fail(502, 'Could not authenticate with Nomba');
  tok = j.data.access_token;
  tokExp = Date.parse(j.data.expiresAt) || Date.now() + 25 * 60000;
  return tok;
}

async function nomba(p, { method = 'GET', query, body } = {}) {
  const u = new URL(BASE + p);
  for (const [k, v] of Object.entries(query || {})) if (v != null && v !== '') u.searchParams.set(k, v);
  const r = await fetch(u, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (await token()), accountId: ACC },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || String(j.code) !== '00') throw fail(r.ok ? 422 : r.status, j.description || j.message || 'Nomba request failed');
  return j;
}

// ---- input checks ----
const money = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw fail(400, 'Enter a valid amount');
  if (n > MAX) throw fail(400, `Maximum per transaction is ₦${MAX.toLocaleString()}`);
  return n;
};
const digits = (v, len, label) => {
  const s = String(v || '');
  if (!new RegExp(`^\\d{${len}}$`).test(s)) throw fail(400, `${label} must be ${len} digits`);
  return s;
};
const oneOf = (v, list, label) => { if (!list.includes(v)) throw fail(400, `Invalid ${label}`); return v; };
const need = (v, label) => { if (!v || !String(v).trim()) throw fail(400, `${label} is required`); return String(v).trim(); };
// merchantTxRef is the idempotency key: the app sends one per attempt so a retry can never double-charge.
const refOf = (b) => (b.ref && /^[\w-]{8,64}$/.test(b.ref) ? b.ref : crypto.randomUUID());

// ---- app ----
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use(cors({ origin: (process.env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean) }));
app.use('/api', rateLimit({ windowMs: 60000, limit: 60, standardHeaders: true, legacyHeaders: false }));

const h = (fn) => (req, res) =>
  fn(req)
    .then((data) => res.json({ ok: true, data }))
    .catch((e) => {
      if (!e.status) console.error('[viba]', e.message);
      res.status(e.status || 500).json({ ok: false, message: e.status ? e.message : 'Something went wrong' });
    });

app.get('/api/health', h(async () => ({ env: ENV })));
app.get('/api/balance', h(async () => (await nomba('/v1/accounts/balance')).data));
app.get('/api/banks', h(async () => (await nomba('/v1/transfers/banks')).data));
app.post('/api/bank/lookup', h(async ({ body: b }) =>
  (await nomba('/v1/transfers/bank/lookup', { method: 'POST', body: { accountNumber: digits(b.accountNumber, 10, 'Account number'), bankCode: need(b.bankCode, 'Bank') } })).data));
app.post('/api/transfer/bank', h(async ({ body: b }) => {
  const r = await nomba('/v2/transfers/bank', { method: 'POST', body: {
    amount: money(b.amount), accountNumber: digits(b.accountNumber, 10, 'Account number'), accountName: need(b.accountName, 'Account name'),
    bankCode: need(b.bankCode, 'Bank'), merchantTxRef: refOf(b), senderName: SENDER, narration: String(b.narration || '').slice(0, 60),
  } });
  return { ...r.data, ref: r.data?.meta?.merchantTxRef };
}));

const NETWORKS = ['MTN', 'GLO', 'AIRTEL', '9MOBILE'];
app.post('/api/airtime', h(async ({ body: b }) =>
  (await nomba('/v2/bill/topup', { method: 'POST', body: { amount: money(b.amount), phoneNumber: digits(b.phoneNumber, 11, 'Phone number'), network: oneOf(b.network, NETWORKS, 'network'), merchantTxRef: refOf(b), senderName: SENDER } })).data));
app.get('/api/data/plans/:network', h(async ({ params }) =>
  (await nomba('/v1/bill/data-plan/' + oneOf(params.network, NETWORKS, 'network'))).data));
app.post('/api/data', h(async ({ body: b }) =>
  (await nomba('/v2/bill/data', { method: 'POST', body: { productId: need(b.productId, 'Plan'), amount: money(b.amount), phoneNumber: digits(b.phoneNumber, 11, 'Phone number'), network: oneOf(b.network, NETWORKS, 'network'), merchantTxRef: refOf(b), senderName: SENDER } })).data));

app.get('/api/electricity/discos', h(async () => (await nomba('/v1/bill/electricity/discos')).data));
app.get('/api/electricity/lookup', h(async ({ query: q }) =>
  (await nomba('/v2/bill/electricity/lookup', { query: { disco: need(q.disco, 'Provider'), customerId: need(q.customerId, 'Meter number') } })).data));
app.post('/api/electricity', h(async ({ body: b }) =>
  (await nomba('/v2/bill/electricity', { method: 'POST', body: { disco: need(b.disco, 'Provider'), customerId: need(b.customerId, 'Meter number'), meterType: oneOf(b.meterType, ['prepaid', 'postpaid'], 'meter type'), amount: Math.round(money(b.amount)), payerName: SENDER, merchantTxRef: refOf(b) } })).data));

app.get('/api/betting/providers', h(async () => (await nomba('/v1/bill/betting/providers')).data));
app.get('/api/betting/lookup', h(async ({ query: q }) =>
  (await nomba('/v1/bill/betting/lookup', { query: { providerId: need(q.providerId, 'Provider'), customerId: need(q.customerId, 'Customer ID') } })).data));
app.post('/api/betting', h(async ({ body: b }) =>
  (await nomba('/v2/bill/betting', { method: 'POST', body: { bettingProvider: need(b.bettingProvider, 'Provider'), customerId: need(b.customerId, 'Customer ID'), phoneNumber: digits(b.phoneNumber, 11, 'Phone number'), amount: Math.round(money(b.amount)), payerName: SENDER, merchantTxRef: refOf(b) } })).data));

app.get('/api/transactions', h(async ({ query: q }) =>
  (await nomba('/v1/transactions/accounts', { query: { limit: Math.min(Number(q.limit) || 20, 50), cursor: q.cursor } })).data));
app.get('/api/requery/:sessionId', h(async ({ params }) =>
  (await nomba('/v1/transactions/requery/' + encodeURIComponent(params.sessionId))).data));

// Add Money: hosted Nomba checkout (card / bank transfer). The user pays on Nomba's page.
app.post('/api/checkout', h(async ({ body: b }) => {
  if (!CALLBACK) throw fail(500, 'CALLBACK_URL is not configured');
  const email = need(b.email, 'Email');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw fail(400, 'Enter a valid email');
  return (await nomba('/v1/checkout/order', { method: 'POST', body: { order: {
    orderReference: crypto.randomUUID(), callbackUrl: CALLBACK, customerEmail: email, amount: money(b.amount), currency: 'NGN',
  }, tokenizeCard: false } })).data;
}));

// Optional: serve the app from this same server (set the page's viba-api meta to "same-origin").
app.get('/', (_q, res) => res.sendFile(path.join(__dirname, '..', 'index.html')));

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`viba API on :${port} (Nomba ${ENV})`);
  if (ENV === 'production') console.warn('PRODUCTION: add user login before exposing this publicly (see README).');
});
