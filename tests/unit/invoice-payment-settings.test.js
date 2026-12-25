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
