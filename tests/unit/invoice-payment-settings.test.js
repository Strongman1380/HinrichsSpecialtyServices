import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'vitest';
const require = createRequire(import.meta.url);
const {
  execute,
  normalizeSettings,
  prepareInvoicePaymentOptions,
} = require('../../HSP CRM/functions/handlers/invoice-payment-settings');
const { hashToken, invoicePaymentOrigin, tokenPattern } = require('../../HSP CRM/functions/handlers/invoice-pay-link');

const origin = 'https://billing.example.com';
const admin = { uid: 'administrator' };
const config = '_businessSettings/invoicePayments';

function fakeFirestore(initial = {}) {
  const values = new Map(Object.entries(initial));
  const document = path => ({ path, get: async () => ({ data: () => values.get(path) }) });
  return {
    values,
    collection: collection => ({ doc: id => document(`${collection}/${id}`) }),
    async runTransaction(callback) {
      const changes = [];
      const result = await callback({
        get: ref => ref.get(),
        create: (ref, data) => changes.push(() => {
          assert.ok(!values.has(ref.path));
          values.set(ref.path, data);
        }),
        set: (ref, data) => changes.push(() => values.set(ref.path, data)),
        update: (ref, data) => changes.push(() => values.set(ref.path, { ...values.get(ref.path), ...data })),
      });
      changes.forEach(write => write());
      return result;
    },
  };
}

async function defaultSettings(db) {
  const { settings } = await execute(db, admin, { action: 'get' }, origin);
  return settings;
}
function edit(settings, id, patch) {
  return { ...settings, methods: settings.methods.map(method => method.id === id ? { ...method, ...patch } : method) };
}
function visible(settings, id, patch = {}) {
  return edit(settings, id, { enabled: true, invoice: true, verified: true, ...patch });
}

test('verifies business details and restricts provider URLs and private methods', async () => {
  const settings = await defaultSettings(fakeFirestore());
  assert.ok(settings.methods.every(method => !method.enabled));
  assert.equal(normalizeSettings(visible(settings, 'square', { url: 'https://square.link/u/sample', generateQr: true }), origin).methods.find(method => method.id === 'square').generateQr, true);
  assert.throws(() => normalizeSettings(visible(settings, 'quickbooks', { url: 'https://connect.intuit.com.example.com' }), origin), /official HTTPS/);
  assert.equal(settings.methods.find(method => method.id === 'venmo').handle, '@HSS1380');
  assert.equal(settings.methods.find(method => method.id === 'cash-app').handle, '$HSS1380');
  assert.throws(() => normalizeSettings(edit(settings, 'venmo', { enabled: true }), origin), /Verify Venmo/);
  assert.throws(() => normalizeSettings(visible(settings, 'venmo', { url: 'https://venmo.com.example.com' }), origin), /official HTTPS/);
  assert.throws(() => normalizeSettings(visible(settings, 'venmo', { url: 'https://www.paypal.com/me/account' }), origin), /official HTTPS/);
  const hostedQr = 'https://www.paypal.com/qrcodes/venmocs/test-identifier';
  assert.equal(normalizeSettings(visible(settings, 'venmo', { url: hostedQr }), origin).methods.find(method => method.id === 'venmo').url, hostedQr);
  assert.throws(() => normalizeSettings(visible(settings, 'stripe'), ''), /Set up Pay online/);
  assert.throws(() => normalizeSettings(visible(settings, 'check'), origin), /Set up Check/);
  assert.throws(() => normalizeSettings(visible(settings, 'venmo', { qr: 'data:image/png;base64,xxx' }), origin), /valid QR/);
  const result = normalizeSettings(visible(settings, 'wire', { instructions: 'private information' }), origin);
  assert.equal(result.methods.find(method => method.id === 'wire').invoice, false);
  assert.equal(result.methods.find(method => method.id === 'wire').instructions, '');
});

test('accepts standalone HTTPS origins and managed loopback only', () => {
  assert.equal(invoicePaymentOrigin(origin), origin);
  assert.equal(invoicePaymentOrigin(`${origin}/api`), '');
  assert.equal(invoicePaymentOrigin('https://user@billing.example.com'), '');
  assert.equal(invoicePaymentOrigin('http://localhost:5000'), '');
  assert.equal(invoicePaymentOrigin('http://127.0.0.1:5000', true), 'http://127.0.0.1:5000');
});

test('previews active links, freezes issued methods, and keeps legacy and closed invoices out', async () => {
  const db = fakeFirestore({
    'contacts/active': { archivedAt: null },
    'contacts/archived': { archivedAt: '2026-01-01' },
    'invoices/new': { status: 'sent', accountingVersion: 2, paymentOptionsVersion: 1, balanceDue: 75, contactId: 'active' },
    'invoices/standalone': { status: 'sent', accountingVersion: 2, paymentOptionsVersion: 1, balanceDue: 75 },
    'invoices/archivedClient': { status: 'sent', accountingVersion: 2, paymentOptionsVersion: 1, balanceDue: 75, contactId: 'archived' },
    'invoices/underMinimum': { status: 'sent', accountingVersion: 2, paymentOptionsVersion: 1, balanceDue: 0.25, contactId: 'active' },
    'invoices/older': { status: 'sent', accountingVersion: 2, balanceDue: 75 },
    'invoices/paid': { status: 'paid', accountingVersion: 2, paymentOptionsVersion: 1, balanceDue: 0 },
  });
  const plain = await defaultSettings(db);
  const settings = visible(visible(plain, 'stripe'), 'venmo', { url: 'https://venmo.com/u/example', generateQr: true });
  const request = { action: 'save', data: settings, expectedVersion: 0, requestId: 'some-request' };
  await execute(db, admin, request, origin);
  const retry = await execute(db, admin, request, origin);
  assert.equal(retry.settings.version, 1);
  await assert.rejects(() => execute(db, admin, { ...request, requestId: 'other-request' }, origin), /settings changed/);
  const preview = await execute(db, admin, { action: 'preview', id: 'new' }, origin);
  assert.equal(preview.paymentOptions.preferred, 'stripe');
  assert.equal(preview.paymentOptions.methods[0].url, '');
  assert.match(preview.paymentOptions.methods[1].qr, /^data:image\/png;base64,/);
  assert.equal(db.values.get('invoices/new').paymentOptions, undefined);

  const snapshot = await prepareInvoicePaymentOptions(db, 'new', origin);
  const stripeUrl = new URL(snapshot.methods[0].url);
  assert.equal(stripeUrl.pathname, '/api/invoice-checkout');
  const token = stripeUrl.hash.slice(1);
  assert.match(token, tokenPattern);
  const tokenKey = hashToken(token);
  assert.deepEqual(db.values.get(`_invoicePayLinks/${tokenKey}`), { invoiceId: 'new' });
  for (const id of ['standalone', 'archivedClient', 'underMinimum']) {
    const previewWithoutStripe = await execute(db, admin, { action: 'preview', id }, origin);
    const issuedWithoutStripe = await prepareInvoicePaymentOptions(db, id, origin);
    assert.deepEqual(previewWithoutStripe.paymentOptions.methods.map(method => method.id), ['venmo']);
    assert.deepEqual(issuedWithoutStripe.methods.map(method => method.id), ['venmo']);
  }
  db.values.delete(config);
  assert.deepEqual(await prepareInvoicePaymentOptions(db, 'new', origin), snapshot);
  assert.equal(await prepareInvoicePaymentOptions(db, 'older', origin), null);
  assert.equal(await prepareInvoicePaymentOptions(db, 'paid', origin), null);
});

test('adds one Stripe QR to an older unpaid invoice and preserves saved payment methods', async () => {
  const saved = { id: 'cash-app', label: 'Cash App', handle: '$example' };
  const db = fakeFirestore({
    'contacts/active': {},
    'invoices/older': { status: 'sent', accountingVersion: 2, balanceDue: 33.25, contactId: 'active' },
    'invoices/prepared': { status: 'sent', accountingVersion: 2, balanceDue: 45, contactId: 'active', paymentOptions: { issuedAt: 'original', methods: [saved] } },
    'invoices/unsafe': { status: 'sent', accountingVersion: 2, reconciliationRequired: true, balanceDue: 20, contactId: 'active' },
    'invoices/legacy': { status: 'sent', balanceDue: 55, contactId: 'active' },
    'invoices/void': { status: 'void', accountingVersion: 2, balanceDue: 60, contactId: 'active' },
  });
  db.values.set(config, visible(visible(await defaultSettings(db), 'stripe'), 'venmo'));
  for (const id of ['older', 'prepared']) {
    const prior = db.values.get('invoices/' + id);
    const { paymentOptions: preview } = await execute(db, admin, { action: 'preview', id }, origin);
    assert.equal(preview.methods[0].id, 'stripe');
    assert.equal(preview.methods[0].url, '');
    assert.deepEqual(db.values.get('invoices/' + id), prior);
    const result = await prepareInvoicePaymentOptions(db, id, origin);
    const [stripe, ...otherMethods] = result.methods;
    assert.equal(result.preferred, 'stripe');
    assert.equal(stripe.id, 'stripe');
    assert.match(stripe.qr, /^data:image\/png;base64,/);
    const token = new URL(stripe.url).hash.slice(1);
    assert.match(token, tokenPattern);
    assert.deepEqual(db.values.get('_invoicePayLinks/' + hashToken(token)), { invoiceId: id });
    if (prior.paymentOptions) assert.deepEqual(otherMethods, prior.paymentOptions.methods);
    else assert.deepEqual(otherMethods.map(method => method.id), ['venmo']);
    if (prior.paymentOptions) assert.equal(result.issuedAt, 'original');
    assert.deepEqual(db.values.get('invoices/' + id), { ...prior, paymentOptions: result });
    assert.deepEqual(await prepareInvoicePaymentOptions(db, id, origin), result);
  }
  for (const id of ['unsafe', 'legacy', 'void']) assert.equal(await prepareInvoicePaymentOptions(db, id, origin), null);
  assert.equal([...db.values.keys()].filter(key => key.startsWith('_invoicePayLinks/')).length, 2);
});

test('adds verified wallet QR codes to previously prepared invoices without reissuing Stripe', async () => {
  const stripe = { id: 'stripe', url: 'https://billing.example.com/api/invoice-checkout#existing', qr: 'existing' };
  const cash = { id: 'cash-app', handle: '$HSS1380' };
  const previous = { issuedAt: 'original', preferred: 'stripe', methods: [stripe, cash] };
  const invoice = { accountingVersion: 2, status: 'sent', balanceDue: 25, paymentOptions: previous };
  const db = fakeFirestore({
    'invoices/older': invoice,
    'invoices/unsnapshotted': { accountingVersion: 2, status: 'sent', balanceDue: 40 },
    'invoices/paid': { ...invoice, status: 'paid', balanceDue: 0 },
    'invoices/handle-mismatch': { ...invoice, paymentOptions: { ...previous, methods: [stripe, { ...cash, handle: '$different' }] } },
    'invoices/other-wallet': { ...invoice, paymentOptions: { ...previous, methods: [stripe, { ...cash, url: 'https://cash.app/$other' }] } },
  });
  const settings = visible(visible(await defaultSettings(db), 'venmo', {
    url: 'https://venmo.com/u/ExampleBusiness', generateQr: true,
  }), 'cash-app', { url: 'https://cash.app/$HSS1380', generateQr: true });
  db.values.set(config, settings);
  const preview = (await execute(db, admin, { action: 'preview', id: 'older' }, origin)).paymentOptions;
  assert.equal(db.values.get('invoices/older'), invoice);
  const actual = await prepareInvoicePaymentOptions(db, 'older', origin);
  assert.deepEqual(actual, preview);
  assert.deepEqual(actual.methods[0], stripe);
  assert.equal(actual.issuedAt, 'original');
  assert.deepEqual(actual.methods.slice(1).map(method => method.id), ['cash-app', 'venmo']);
  for (const method of actual.methods.slice(1)) assert.match(method.qr, /^data:image\/png;base64,/);
  assert.deepEqual(await prepareInvoicePaymentOptions(db, 'older', origin), actual);
  assert.deepEqual((await prepareInvoicePaymentOptions(db, 'unsnapshotted', origin)).methods.map(m => m.id), ['venmo', 'cash-app']);
  assert.equal(await prepareInvoicePaymentOptions(db, 'paid', origin), null);
  for (const id of ['other-wallet', 'handle-mismatch']) {
    assert.equal((await prepareInvoicePaymentOptions(db, id, origin)).methods[1].qr, undefined);
  }
  assert.equal([...db.values.keys()].filter(key => key.startsWith('_invoicePayLinks/')).length, 0);
});
