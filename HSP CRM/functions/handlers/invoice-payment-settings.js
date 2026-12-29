const admin = require('firebase-admin');
const QRCode = require('qrcode');
const { verifyAdmin } = require('./auth');
const { applyCors } = require('./cors');
const { rejectOversizedJson } = require('./request-limits');
const { fail } = require('./finance-model');
const { createToken, hashToken, publishedOrigin, stripeAmountDue } = require('./invoice-pay-link');

const presets = {
  stripe: ['Pay online'],
  venmo: ['Venmo', ['venmo.com'], '@HSS1380'],
  'cash-app': ['Cash App', ['cash.app'], '$HSS1380'],
  check: ['Check'],
  cash: ['Cash'],
  paypal: ['PayPal', ['paypal.com', 'paypal.me']],
  square: ['Square', ['square.link', 'squareup.com', 'checkout.square.site', 'invoice.squareup.com']],
  quickbooks: ['QuickBooks Payments', ['connect.intuit.com', 'quickbooks.intuit.com']],
  zelle: ['Zelle', ['zellepay.com', 'enroll.zellepay.com']],
  ach: ['ACH bank payment'],
  wire: ['Wire transfer'],
  other: ['Other'],
};
const settingsRef = db => db.collection('_businessSettings').doc('invoicePayments');
const defaults = () => Object.entries(presets).map(([id, [label, , handle = '']]) => ({
  id, label, enabled: false, verified: false, invoice: id !== 'wire',
  handle, url: '', instructions: '', qr: '', generateQr: false,
}));
const idPattern = /^[\w-]{1,200}$/;
const pngPrefix = 'data:image/png;base64,';
const maximumQrBytes = 48_000;
const maximumQrSize = 400;

function cleanText(value, limit, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > limit) fail(`Check ${field}.`);
  return value.trim();
}

function verifiedUrl(value, domains, id) {
  const text = cleanText(value, 500, 'the payment URL');
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch { fail('Enter a valid payment URL.'); }
  const isVenmoQrUrl = id === 'venmo' && url.hostname === 'www.paypal.com' && /^\/qrcodes\/venmocs\/[\w-]+\/?$/.test(url.pathname);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || !url.hostname.includes('.') ||
    (domains && !isVenmoQrUrl && !domains.some(domain => url.hostname === domain || url.hostname === `www.${domain}`))) {
    fail('Use the official HTTPS payment URL without credentials.');
  }
  return url.href;
}

function officialPng(value) {
  if (!value) return '';
  if (typeof value !== 'string' || !value.startsWith(pngPrefix) || value.length > pngPrefix.length + 4 * Math.ceil(maximumQrBytes / 3)) fail('Upload a smaller QR image.');
  const encoded = value.slice(pngPrefix.length);
  const bytes = Buffer.from(encoded, 'base64');
  if (encoded !== bytes.toString('base64') || bytes.length < 45 || bytes.length > maximumQrBytes ||
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    !bytes.readUInt32BE(16) || bytes.readUInt32BE(16) > maximumQrSize ||
    !bytes.readUInt32BE(20) || bytes.readUInt32BE(20) > maximumQrSize ||
    bytes.subarray(-12).toString('hex') !== '0000000049454e44ae426082') fail('Upload a valid QR image.');
  return value;
}

function normalizeSettings(data, origin) {
  if (!data || !Array.isArray(data.methods) || data.methods.length !== Object.keys(presets).length) fail('Reload payment methods before saving.');
  const seen = new Set();
  const methods = data.methods.map(input => {
    if (!input || typeof input.id !== 'string' || !Object.hasOwn(presets, input.id) || seen.has(input.id)) fail('Choose a valid payment method.');
    const { id } = input;
    seen.add(id);
    const [name, domains] = presets[id];
    const stripe = id === 'stripe';
    const privateMethod = id === 'wire';
    const offline = privateMethod || ['cash', 'check'].includes(id);
    const label = id === 'other' ? cleanText(input.label, 48, 'the payment method name') || name : name;
    const hostedBankPayment = id === 'ach';
    const handle = stripe || offline || hostedBankPayment ? '' : cleanText(input.handle, 100, 'the customer-facing account handle');
    const url = stripe || offline ? '' : verifiedUrl(input.url, domains, id);
    const instructions = privateMethod ? '' : cleanText(input.instructions, 500, 'the payment instructions');
    const qr = stripe || offline || hostedBankPayment ? '' : officialPng(input.qr);
    const generateQr = !qr && !!url && input.generateQr === true;
    const enabled = input.enabled === true;
    const verified = input.verified === true;
    const invoice = !privateMethod && input.invoice === true;
    if (enabled && invoice && !verified) fail(`Verify ${label} before showing it on invoices.`);
    const needsInstructions = ['cash', 'check'].includes(id);
    const ready = stripe ? origin : needsInstructions ? instructions : hostedBankPayment ? url : url || handle || instructions;
    if (enabled && invoice && !ready) {
      fail(`Set up ${label} before showing it on invoices.`);
    }
    return { id, label, handle, url, instructions, qr, generateQr, enabled, verified, invoice };
  });
  const preferred = data.preferred || '';
  if (typeof preferred !== 'string' || (preferred && !seen.has(preferred))) fail('Choose a valid preferred payment method.');
  return { methods, preferred };
}

function readSettings(doc, origin) {
  const data = doc.data() || {};
  const stored = new Map((data.methods || []).map(method => [method.id, method]));
  const methods = defaults();
  const byId = new Map(methods.map(method => [method.id, method]));
  const ordered = [...stored.keys()].filter(id => byId.has(id)).map(id => ({ ...byId.get(id), ...stored.get(id) }));
  return {
    methods: [...ordered, ...methods.filter(method => !stored.has(method.id))],
    preferred: data.preferred || '',
    version: data.version || 0,
    checkoutConfigured: !!origin,
  };
}

const qrForUrl = url => QRCode.toDataURL(url, { width: 300, margin: 4, errorCorrectionLevel: 'M' });
function invoiceDisposition(invoice) {
  if (!invoice || invoice.accountingVersion !== 2) return 'legacy';
  if (invoice.archivedAt || ['paid', 'void', 'cancelled'].includes(invoice.status) || invoice.reconciliationRequired || !(Number(invoice.balanceDue) > 0)) return 'closed';
  if (invoice.paymentOptions) return 'prepared';
  if (invoice.paymentOptionsVersion === 1 || invoice.status === 'draft') return 'new';
  return 'older';
}

const walletQr = method => ["venmo", "cash-app"].includes(method.id) && (method.qr || method.generateQr);
const offersWalletQr = settings => settings.methods.some(method => walletQr(method) && method.enabled && method.verified && method.invoice);
const offersStripe = settings => settings.methods.some(method => method.id === 'stripe' && method.enabled && method.verified && method.invoice);
async function hasActiveContact(db, invoice, read) {
  const id = invoice.contactId || invoice.clientId;
  if (typeof id !== 'string' || !idPattern.test(id)) return false;
  const contact = (await read(db.collection('contacts').doc(id))).data();
  return !!contact && !contact.archivedAt;
}

async function paymentOptionsFor(settings, stripeUrl = '', includeStripe = false) {
  const enabled = settings.methods.filter(method => method.enabled && method.verified && method.invoice && method.id !== 'wire' &&
    (method.id !== 'stripe' || includeStripe));
  const methods = await Promise.all(enabled.map(async ({ id, label, handle, url, qr, generateQr, instructions }) => ({
    id, label, handle, url: id === 'stripe' ? stripeUrl : url, instructions,
    qr: id === 'stripe' ? (stripeUrl ? await qrForUrl(stripeUrl) : '') : (generateQr ? await qrForUrl(url) : qr),
  })));
  const preferred = methods.some(method => method.id === 'stripe') ? 'stripe' :
    (methods.some(method => method.id === settings.preferred) ? settings.preferred : methods[0]?.id || '');
  return { methods, preferred };
}

async function optionsForInvoice(settings, previous, stripeUrl, includeStripe) {
  if (!previous) return paymentOptionsFor(settings, stripeUrl, includeStripe);
  const saved = previous.methods || [];
  const candidates = settings.methods.flatMap(method => {
    if (method.id === "stripe") return includeStripe ? [method] : [];
    if (!walletQr(method)) return [];
    const existing = saved.find(option => option.id === method.id);
    if (!existing) return [method];
    if (existing.qr || !method.url) return [];
    // Generate from the saved URL or the canonical URL for the saved handle.
    const handle = String(existing.handle || "").replace(/^[@$]/, "");
    const canonical = /^[a-z0-9_-]+$/i.test(handle) ? (method.id === "venmo"
      ? "https://venmo.com/u/" + handle : "https://cash.app/$" + handle) : "";
    if (method.url !== (existing.url || canonical)) return [];
    return [{ ...method, qr: "", generateQr: true }];
  });
  const { methods: additions } = await paymentOptionsFor({ ...settings, methods: candidates }, stripeUrl, includeStripe);
  if (!additions.length) return previous;
  const updates = new Map(additions.map(method => [method.id, method]));
  const methods = saved.map(method => {
    const update = updates.get(method.id);
    if (!update) return method;
    updates.delete(method.id);
    return { ...method, qr: update.qr, url: method.url || update.url };
  });
  const stripe = updates.get("stripe");
  updates.delete("stripe");
  return { ...previous, preferred: stripe ? "stripe" : previous.preferred || methods[0]?.id || additions[0].id,
    methods: [...(stripe ? [stripe] : []), ...methods, ...updates.values()] };
}

async function prepareInvoicePaymentOptions(db, invoiceId, origin = publishedOrigin()) {
  if (typeof invoiceId !== 'string' || !idPattern.test(invoiceId)) fail('Invalid invoice identifier.');
  const reference = db.collection('invoices').doc(invoiceId);
  return db.runTransaction(async transaction => {
    const invoice = (await transaction.get(reference)).data();
    if (!invoice) fail('Invoice no longer exists.');
    const disposition = invoiceDisposition(invoice);
    if (disposition === 'closed' || disposition === 'legacy') return null;
    const previous = invoice.paymentOptions;
    const hasStripe = previous?.methods?.some(method => method.id === 'stripe');
    const settings = readSettings(await transaction.get(settingsRef(db)), origin);
    const wantsStripe = !hasStripe && offersStripe(settings) && stripeAmountDue(invoice) && await hasActiveContact(db, invoice, ref => transaction.get(ref));
    if (wantsStripe && !origin) fail('Configure the published invoice checkout origin before preparing Stripe payment instructions.');
    if (disposition === 'older' && !wantsStripe && !offersWalletQr(settings)) return null;
    const token = wantsStripe ? createToken() : '';
    const stripeUrl = token ? `${origin}/api/invoice-checkout#${token}` : '';
    const options = await optionsForInvoice(settings, previous, stripeUrl, wantsStripe);
    if (options === previous) return previous;
    const paymentOptions = { ...options, issuedAt: previous?.issuedAt || new Date().toISOString() };
    if (token) {
      transaction.create(db.collection('_invoicePayLinks').doc(hashToken(token)), { invoiceId });
    }
    transaction.update(reference, { paymentOptions });
    return paymentOptions;
  });
}

async function execute(db, user, body, origin = publishedOrigin()) {
  const { action, id, data, expectedVersion, requestId } = body;
  const reference = settingsRef(db);
  if (action === 'get') return { settings: readSettings(await reference.get(), origin) };
  if (action === 'prepare') return { paymentOptions: await prepareInvoicePaymentOptions(db, id, origin) };
  if (action === 'preview') {
    let invoice, disposition;
    if (id !== undefined) {
      if (typeof id !== 'string' || !idPattern.test(id)) fail('Invalid invoice identifier.');
      invoice = (await db.collection('invoices').doc(id).get()).data();
      if (!invoice) fail('Invoice no longer exists.');
      disposition = invoiceDisposition(invoice);
      if (disposition === 'closed' || disposition === 'legacy') return { paymentOptions: null };

    }
    const settings = data === undefined ? readSettings(await reference.get(), origin) : normalizeSettings(data, origin);
    const hasStripe = invoice?.paymentOptions?.methods?.some(method => method.id === "stripe");
    const canPreviewStripe = !hasStripe && !!origin && offersStripe(settings) &&
      (!invoice || (stripeAmountDue(invoice) && await hasActiveContact(db, invoice, ref => ref.get())));
    if (disposition === 'older' && !canPreviewStripe && !offersWalletQr(settings)) return { paymentOptions: null };
    return { paymentOptions: await optionsForInvoice(settings, invoice?.paymentOptions, '', canPreviewStripe) };
  }
  if (action !== 'save') fail('Unsupported payment settings operation.');
  if (typeof requestId !== 'string' || !idPattern.test(requestId) || !Number.isSafeInteger(expectedVersion)) fail('Reload payment settings before saving.');
  const normalized = normalizeSettings(data, origin);
  return db.runTransaction(async transaction => {
    const doc = await transaction.get(reference);
    const current = readSettings(doc, origin);
    const previous = doc.data();
    if (previous?.requestId === requestId && previous.updatedBy === user.uid) return { id: 'invoicePayments', settings: current };
    if (current.version !== expectedVersion) {
      const error = new Error('Payment settings changed. Reload before saving.');
      error.status = 409;
      throw error;
    }
    const version = current.version + 1;
    transaction.set(reference, { ...normalized, version, requestId, updatedBy: user.uid });
    return { id: 'invoicePayments', settings: { ...normalized, version, checkoutConfigured: !!origin } };
  });
}

module.exports = async (req, res) => {
  const cors = applyCors(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(cors ? 204 : 403).end();
  if (!cors) return res.status(403).json({ error: 'Origin not allowed' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const auth = await verifyAdmin(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  if (rejectOversizedJson(req, res, 620_000)) return;
  try { return res.json(await execute(admin.firestore(), auth.user, req.body || {})); }
  catch (error) {
    if (!error.status) console.error('[invoice-payment-settings] operation failed', error.code || error.name);
    return res.status(error.status || 500).json({ error: error.status ? error.message : 'Invoice payment settings could not be loaded or saved.' });
  }
};
module.exports.execute = execute;
module.exports.normalizeSettings = normalizeSettings;
module.exports.prepareInvoicePaymentOptions = prepareInvoicePaymentOptions;
