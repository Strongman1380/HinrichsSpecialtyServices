const admin = require('firebase-admin');
const { randomUUID } = require('node:crypto');
const { verifyAdmin } = require('./auth');
const { applyCors } = require('./cors');
const { enforceRateLimit } = require('./rate-limit');
const { hashToken, publishedOrigin, tokenPattern, stripeAmountDue: amountDue } = require('./invoice-pay-link');

const endpoint = '/api/invoice-checkout';
const leaseDuration = 65_000;
const checkoutDuration = 60 * 60;
const sessionPattern = /^cs_(test|live)_[A-Za-z0-9]{1,180}$/;
const invoiceIdPattern = /^[\w-]{1,200}$/;
const unpaid = 'Stripe is temporarily unavailable. Try again or use another payment option.';
const received = 'Stripe received your payment. HSST will apply it to your invoice.';
const conflict = 'Close the open Stripe checkout before changing this invoice balance.';
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function eligible(invoice) {
  return Boolean(invoice?.accountingVersion === 2 && !invoice.archivedAt && !invoice.reconciliationRequired
    && !['paid', 'void', 'cancelled'].includes(invoice.status) && amountDue(invoice)
    && invoiceIdPattern.test(invoice.contactId || invoice.clientId || '')
    && invoice.paymentOptions?.methods?.some(method => method.id === 'stripe'));
}

function paymentOrigin(env = process.env) {
  const origin = publishedOrigin(env);
  if (!origin) throw problem(503, unpaid);
  return origin;
}

async function requireActiveContact(db, invoice, transaction) {
  const ref = db.collection('contacts').doc(invoice.contactId || invoice.clientId);
  const contact = (await (transaction ? transaction.get(ref) : ref.get())).data();
  if (!contact || contact.archivedAt) throw problem(404, 'This invoice is unavailable for online payment.');
}

function attemptExpiry(attempt, now) {
  // Give Stripe time to close the Session before treating an uncertain attempt as inactive.
  return attempt.expiresAt * 1000 + 60_000 <= now;
}

function stripeClient(env = process.env, request = fetch) {
  const key = env.STRIPE_SECRET_KEY;
  const liveMode = env.FUNCTIONS_EMULATOR !== 'true';
  const keyMode = /^(?:sk|rk)_(test|live)_[A-Za-z0-9]+$/.exec(key || '')?.[1];
  if (keyMode !== (liveMode ? 'live' : 'test')) throw problem(503, unpaid);
  async function api(path, form, idempotencyKey) {
    const headers = { Authorization: `Bearer ${key}` };
    if (form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let response;
    let payload;
    try {
      response = await request(`https://api.stripe.com/v1${path}`, {
        method: form ? 'POST' : 'GET', headers, body: form, redirect: 'error', signal: AbortSignal.timeout(8_000),
      });
      payload = await response.json();
    } catch { throw problem(503, unpaid); }
    if (!response.ok) throw problem(503, unpaid);
    return payload;
  }
  return {
    liveMode,
    retrieve: (sessionId, expandCharge = false) => api(`/checkout/sessions/${sessionId}${expandCharge ? '?expand%5B%5D=payment_intent.latest_charge' : ''}`),
    expire: sessionId => api(`/checkout/sessions/${sessionId}/expire`, new URLSearchParams()),
    refunds: chargeId => api(`/refunds?${new URLSearchParams({ charge: chargeId, limit: '100' })}`),
    create(invoiceId, attempt) {
      return api('/checkout/sessions', new URLSearchParams({
        mode: 'payment',
        'payment_method_types[0]': 'card',
        'line_items[0][price_data][currency]': 'usd',
        'line_items[0][price_data][unit_amount]': String(attempt.amountCents),
        'line_items[0][price_data][product_data][name]': `HSST invoice ${attempt.invoiceNumber}`,
        'line_items[0][quantity]': '1',
        'metadata[invoice_id]': invoiceId,
        'metadata[invoice_number]': attempt.invoiceNumber,
        'payment_intent_data[metadata][invoice_id]': invoiceId,
        'payment_intent_data[metadata][invoice_number]': attempt.invoiceNumber,
        client_reference_id: invoiceId,
        expires_at: String(attempt.expiresAt),
        success_url: attempt.returnUrl,
        cancel_url: attempt.returnUrl,
      }), `hsst-invoice-${invoiceId}-${attempt.id}`);
    },
  };
}

function sessionMatchesMode(session, liveMode) {
  return typeof liveMode === 'boolean' && session?.livemode === liveMode
    && sessionPattern.exec(session.id)?.[1] === (liveMode ? 'live' : 'test');
}

function validateSession(session, invoiceId, amountCents, liveMode, sessionId = session?.id) {
  if (!sessionMatchesMode(session, liveMode) || session.id !== sessionId || session.mode !== 'payment'
    || session.amount_total !== amountCents || session.currency !== 'usd'
    || session.metadata?.invoice_id !== invoiceId
    || !['open', 'complete', 'expired'].includes(session.status)) throw problem(503, unpaid);
  return session;
}

async function verifyStripePayment(sessionId, invoiceId, amountCents, stripe, expandCharge = false) {
  if (!sessionPattern.test(sessionId || '') || !invoiceIdPattern.test(invoiceId || '') || !Number.isSafeInteger(amountCents)) {
    throw problem(400, 'Enter the Checkout Session ID and exact amount for this invoice.');
  }
  const provider = stripe || stripeClient();
  if (sessionPattern.exec(sessionId)[1] !== (provider.liveMode ? 'live' : 'test')) {
    throw problem(409, 'Stripe session does not match this payment environment.');
  }
  const session = await provider.retrieve(sessionId, expandCharge);
  if (!sessionMatchesMode(session, provider.liveMode) || session.id !== sessionId
    || session.mode !== 'payment' || session.amount_total !== amountCents
    || session.currency !== 'usd' || session.metadata?.invoice_id !== invoiceId
    || session.status !== 'complete' || session.payment_status !== 'paid') {
    throw problem(409, 'Stripe did not confirm a paid Checkout Session for this invoice and amount.');
  }
  return session;
}

async function verifyStripeRefund(sessionId, invoiceId, amountCents, stripe = stripeClient()) {
  const session = await verifyStripePayment(sessionId, invoiceId, amountCents, stripe, true);
  const charge = session.payment_intent?.latest_charge;
  if (!/^ch_[A-Za-z0-9]{1,180}$/.test(charge?.id || '') || charge.amount_refunded !== amountCents) {
    throw problem(409, 'Stripe has not confirmed a full refund for this Checkout Session.');
  }
  const refunds = await stripe.refunds(charge.id);
  const settled = refunds.data?.filter(refund => refund.status === 'succeeded' && refund.currency === 'usd'
    && refund.charge === charge.id && Number.isSafeInteger(refund.amount))
    .reduce((total, refund) => total + refund.amount, 0);
  if (refunds.has_more || settled !== amountCents) throw problem(409, 'Stripe has not confirmed a full refund for this Checkout Session.');
}

function sessionDoc(db, invoiceId) {
  return db.collection('_invoiceStripeSessions').doc(invoiceId);
}

function settlementDoc(db, sessionId) {
  return db.collection('_stripePaymentReferences').doc(sessionId);
}

async function assertStripeMutation(tx, db, invoiceId, patch, oldInvoice, reconciledSessionId) {
  if (!oldInvoice) return;
  const updated = { ...oldInvoice, ...patch };
  const changesCheckout = amountDue(updated) !== amountDue(oldInvoice) || eligible(updated) !== eligible(oldInvoice)
    || (updated.contactId || updated.clientId) !== (oldInvoice.contactId || oldInvoice.clientId);
  if (!changesCheckout) return;
  const state = (await tx.get(sessionDoc(db, invoiceId))).data();
  if (state?.leaseUntil > Date.now()) throw problem(409, 'Stripe checkout is updating. Retry in a moment.');
  const attempt = state?.attempt;
  if (!attempt) return;
  if (attempt.sessionId && attempt.sessionId === reconciledSessionId) return;
  if (attempt.sessionId) {
    const settlement = await tx.get(settlementDoc(db, attempt.sessionId));
    if (settlement.data()?.invoiceId === invoiceId) return;
  } else if (attemptExpiry(attempt, Date.now())) {
    return;
  }
  throw problem(409, conflict);
}

async function acquire(db, invoiceId, retire) {
  const ref = sessionDoc(db, invoiceId);
  return db.runTransaction(async tx => {
    const [invoiceDoc, stateDoc] = await Promise.all([
      tx.get(db.collection('invoices').doc(invoiceId)),
      tx.get(ref),
    ]);
    const invoice = invoiceDoc.data();
    if (!invoice || (!retire && !eligible(invoice))) throw problem(404, 'This invoice is unavailable for online payment.');
    if (!retire) await requireActiveContact(db, invoice, tx);
    const state = stateDoc.data();
    const now = Date.now();
    if (state?.leaseUntil > now) throw problem(409, 'Stripe checkout is updating. Retry in a moment.');
    const leaseId = randomUUID();
    const attempt = state?.attempt ?? null;
    tx.set(ref, { leaseId, leaseUntil: now + leaseDuration, attempt });
    return { invoice, leaseId, attempt, ref };
  });
}

async function setLeaseAttempt(db, ref, leaseId, attempt, release = false) {
  await db.runTransaction(async tx => {
    const state = (await tx.get(ref)).data();
    if (state?.leaseId !== leaseId) throw problem(409, 'Stripe checkout is updating. Retry in a moment.');
    tx.update(ref, release ? { leaseId: null, leaseUntil: 0 } : { attempt });
  });
}

async function latestSession(stripe, invoiceId, attempt) {
  const session = attempt.sessionId
    ? await stripe.retrieve(attempt.sessionId)
    : await stripe.create(invoiceId, attempt);
  return validateSession(session, invoiceId, attempt.amountCents, stripe.liveMode, attempt.sessionId || session?.id);
}

async function settleCheck(db, invoiceId, session) {
  if (session.status !== 'complete') return false;
  if (session.payment_status !== 'paid') throw problem(409, 'Stripe is confirming a payment. Contact HSST before trying again.');
  const settlement = await settlementDoc(db, session.id).get();
  if (settlement.data()?.invoiceId !== invoiceId) {
    const error = problem(409, received);
    error.confirmedPayment = { status: 'paid', sessionId: session.id, amountCents: session.amount_total };
    throw error;
  }
  return true;
}

async function expireOpenSession(db, stripe, invoiceId, attempt, session) {
  if (session.status !== 'open') return settleCheck(db, invoiceId, session);
  let updated;
  try { updated = await stripe.expire(session.id); }
  catch { updated = await stripe.retrieve(session.id); }
  validateSession(updated, invoiceId, attempt.amountCents, stripe.liveMode, session.id);
  if (updated.status === 'open') throw problem(503, unpaid);
  return settleCheck(db, invoiceId, updated);
}

function stripeCheckoutUrl(session) {
  let url;
  try { url = new URL(session.url); } catch { throw problem(503, unpaid); }
  if (url.origin !== 'https://checkout.stripe.com' || url.username || url.password) throw problem(503, unpaid);
  return url.href;
}

async function updateCheckout(db, invoiceId, { retire = false, stripe, env = process.env } = {}) {
  const { invoice, leaseId, ref, attempt: previousAttempt } = await acquire(db, invoiceId, retire);
  let attempt = previousAttempt;
  const store = async value => {
    await setLeaseAttempt(db, ref, leaseId, value);
    attempt = value;
  };
  try {
    if (attempt && !attempt.sessionId && attemptExpiry(attempt, Date.now())) await store(null);
    if (retire && !attempt) return { status: 'retired' };
    const provider = stripe || stripeClient(env);
    if (attempt) {
      const session = await latestSession(provider, invoiceId, attempt);
      if (!attempt.sessionId) await store({ ...attempt, sessionId: session.id });
      if (!retire && session.status === 'open' && attempt.amountCents === amountDue(invoice)) {
        return { url: stripeCheckoutUrl(session) };
      }
      await expireOpenSession(db, provider, invoiceId, attempt, session);
      await store(null);
    }
    if (retire) return { status: 'retired' };

    await store({
      id: randomUUID(), amountCents: amountDue(invoice), invoiceNumber: invoice.invoiceNumber,
      expiresAt: Math.floor(Date.now() / 1000) + checkoutDuration,
      returnUrl: `${paymentOrigin(env)}${endpoint}?return=1`,
    });
    const session = await latestSession(provider, invoiceId, attempt);
    await store({ ...attempt, sessionId: session.id });
    if (session.status !== 'open') throw problem(503, unpaid);
    return { url: stripeCheckoutUrl(session) };
  } finally {
    await setLeaseAttempt(db, ref, leaseId, null, true);
  }
}

async function inspectCheckout(db, invoiceId, stripe) {
  const [invoiceDoc, stateDoc] = await Promise.all([
    db.collection('invoices').doc(invoiceId).get(),
    sessionDoc(db, invoiceId).get(),
  ]);
  const invoice = invoiceDoc.data();
  const attempt = stateDoc.data()?.attempt;
  if (attempt?.sessionId) {
    const session = await latestSession(stripe || stripeClient(), invoiceId, attempt);
    await settleCheck(db, invoiceId, session);
  }
  if (!eligible(invoice)) throw problem(404, 'This invoice is unavailable for online payment.');
  await requireActiveContact(db, invoice);
  if (!stripe && !attempt?.sessionId) stripeClient();
  return invoice;
}

function render(res, status, content, script = '') {
  const nonce = randomUUID();
  const scriptPolicy = script ? ` script-src 'nonce-${nonce}';` : '';
  res.set('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${nonce}';${scriptPolicy} form-action 'self' https://checkout.stripe.com; base-uri 'none'; frame-ancestors 'none'`);
  return res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HSST invoice payment</title><style nonce="${nonce}">body{margin:0;background:#f3f6fa;color:#132e54;font:1rem/1.5 system-ui,sans-serif}main{max-width:34rem;margin:12vh auto;padding:2rem;background:white;border:1px solid #dbe4ef;border-radius:1rem;box-shadow:0 8px 24px #132e5410}p,h1{margin:0 0 1rem}button{min-height:44px;padding:.6rem 1.2rem;border:0;border-radius:.5rem;color:white;background:#132e54;font:inherit;font-weight:700;cursor:pointer}@media(max-width:38rem){main{margin:2rem 1rem}}</style></head><body><main>${content}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`);
}

function renderEntry(req, res) {
  const heading = '<h1>HSST invoice payment</h1>';
  if (req.query.return === '1') return render(res, 200, `${heading}<p>Reopen the payment link on your invoice to check your payment status or continue checkout.</p>`);
  const content = `${heading}<p id="instructions" role="status">Opening your invoice payment link…</p><noscript><p>Enable JavaScript and open the payment link from your invoice.</p></noscript><form id="payment-link" method="post" action="${endpoint}"><input type="hidden" name="action" value="preview"><input type="hidden" name="token"></form>`;
  return render(res, 200, content, `
    const token = window.location.hash.slice(1);
    const form = document.getElementById('payment-link');
    if (${tokenPattern}.test(token)) {
      window.history.replaceState(null, '', form.action);
      form.elements.token.value = token;
      form.submit();
    } else {
      document.getElementById('instructions').textContent = 'Open the payment link on your invoice to continue.';
    }`);
}

module.exports = async (req, res) => {
  res.set({
    'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'X-Frame-Options': 'DENY',
  });
  if (req.method === 'OPTIONS' || (req.method === 'POST' && req.is('application/json'))) {
    const cors = applyCors(req, res);
    if (!cors) return res.status(403).json({ error: 'Origin not allowed' });
    if (req.method === 'OPTIONS') return res.status(204).end();
    const auth = await verifyAdmin(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    const { invoiceId, action } = req.body || {};
    if (action !== 'retire' || typeof invoiceId !== 'string' || !invoiceIdPattern.test(invoiceId)) {
      return res.status(400).json({ error: 'Select an invoice to close its Stripe checkout.' });
    }
    try { return res.json(await updateCheckout(admin.firestore(), invoiceId, { retire: true })); }
    catch (error) {
      if (error.confirmedPayment) return res.json(error.confirmedPayment);
      return res.status(error.status || 503).json({ error: error.status ? error.message : unpaid });
    }
  }

  if (!['GET', 'POST'].includes(req.method)) return res.status(405).set('Allow', 'GET, POST, OPTIONS').end();
  try {
    if (req.method === 'GET') return renderEntry(req, res);
    if (req.headers.origin !== paymentOrigin() || !req.is('application/x-www-form-urlencoded')) {
      throw problem(403, 'Open the payment link from your invoice and continue from that page.');
    }

    const { action, token } = req.body || {};
    if (!['preview', 'checkout'].includes(action) || typeof token !== 'string' || !tokenPattern.test(token) || req.rawBody?.length > 1024) {
      throw problem(404, 'This invoice payment link is unavailable.');
    }
    if (!await enforceRateLimit(req, 'invoice-checkout', 40, 60_000)) throw problem(429, 'Too many attempts. Try again in a minute.');
    const db = admin.firestore();
    const mapping = await db.collection('_invoicePayLinks').doc(hashToken(token)).get();
    const invoiceId = mapping.data()?.invoiceId;
    if (!invoiceId || !invoiceIdPattern.test(invoiceId)) throw problem(404, 'This invoice payment link is unavailable.');

    if (action === 'checkout') {
      const { url } = await updateCheckout(db, invoiceId);
      return res.redirect(303, url);
    }

    const invoice = await inspectCheckout(db, invoiceId);
    const amount = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amountDue(invoice) / 100);
    return render(res, 200, `<h1>Pay HSST invoice</h1><p>Invoice <strong>${escapeHtml(invoice.invoiceNumber)}</strong></p><p>Balance due <strong>${escapeHtml(amount)}</strong></p><form method="post" action="${endpoint}"><input type="hidden" name="token" value="${token}"><button type="submit" name="action" value="checkout">Continue to Stripe</button></form>`);
  } catch (error) {
    const message = error.status ? error.message : unpaid;
    const status = message === received ? 200 : error.status || 503;
    return render(res, status, `<h1>HSST invoice payment</h1><p>${escapeHtml(message)}</p>`);
  }
};

module.exports.assertStripeMutation = assertStripeMutation;
module.exports.verifyStripePayment = verifyStripePayment;
module.exports.verifyStripeRefund = verifyStripeRefund;
module.exports.updateCheckout = updateCheckout;
module.exports.inspectCheckout = inspectCheckout;
module.exports.stripeClient = stripeClient;
