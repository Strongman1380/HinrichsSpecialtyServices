import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createSendInvoiceHandler } = require('../../HSP CRM/functions/handlers/send-invoice');
const invoice = {
  version: 1, invoiceNumber: 'INV-1', clientName: 'Example', clientEmail: 'client@example.test',
  accountingVersion: 2, items: [{ description: 'Printer', rate: 50, qty: 1 }, { description: 'Documents', rate: 25, qty: 1 }, { description: 'App', rate: 50, qty: 1 }],
  subtotal: 125, discount: 50, tax: 0, total: 75, balanceDue: 75, notes: 'Example comment',
};
function harness(overrides = {}) {
  const deliver = vi.fn(async () => ({ status: 'accepted', duplicate: false }));
  const options = {
    verifyAdminFn: vi.fn(async () => ({ ok: true, user: { uid: 'admin' } })),
    firestore: () => ({ collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => invoice }) }) }) }),
    prepareOptions: vi.fn(async () => {}), deliver,
    env: { RESEND_API_KEY: 'test-key', RESEND_FROM_EMAIL: 'billing@example.test' },
    fetchImpl: vi.fn(), ...overrides,
  };
  const res = { setHeader: vi.fn(), status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }, end() { return this; } };
  const run = body => createSendInvoiceHandler(options)({ method: 'POST', headers: { origin: 'http://localhost:3000' }, body }, res);
  return { run, res, options, deliver };
}

describe('invoice email endpoint', () => {
  it('prepares the itemized invoice without sending it', async () => {
    const h = harness();
    await h.run({ invoiceId: 'invoice-1' });
    expect(h.res.body.emailText).toContain('Courtesy discount: -$50.00');
    expect(h.res.body.emailText).toContain('Balance due: $75.00');
    expect(h.res.body.emailText).toContain('Example comment');
    expect(h.res.body.emailHtml).toContain('Courtesy discount');
    expect(h.deliver).not.toHaveBeenCalled();
  });
  it('rejects unauthorized, unconfigured, and stale sends before delivery', async () => {
    const unauthorized = harness({ verifyAdminFn: async () => ({ ok: false, status: 401, error: 'Unauthorized' }) });
    await unauthorized.run({ action: 'send', invoiceId: 'invoice-1' });
    expect(unauthorized.res.code).toBe(401);
    expect(unauthorized.deliver).not.toHaveBeenCalled();
    const unconfigured = harness({ env: {} });
    await unconfigured.run({ action: 'send', invoiceId: 'invoice-1', requestId: 'test-request-id-0001' });
    expect(unconfigured.res.code).toBe(503);
    expect(unconfigured.options.prepareOptions).not.toHaveBeenCalled();
    const stale = harness();
    await stale.run({ action: 'send', invoiceId: 'invoice-1', requestId: 'test-request-id-0001', expectedVersion: 0, expectedEmail: invoice.clientEmail });
    expect(stale.res.code).toBe(409);
    expect(stale.deliver).not.toHaveBeenCalled();
  });
  it('uses only the stored invoice and configured sender for an explicitly confirmed send', async () => {
    const h = harness();
    await h.run({ action: 'send', invoiceId: 'invoice-1', requestId: 'test-request-id-0001', expectedVersion: 1, expectedEmail: invoice.clientEmail, confirmRepeat: true, html: 'injected', sender: 'other@example.test' });
    expect(h.res.body).toEqual({ status: 'accepted', duplicate: false });
    expect(h.deliver).toHaveBeenCalledOnce();
    const payload = h.deliver.mock.calls[0][0];
    expect(payload.sender).toBe('billing@example.test');
    expect(payload.invoice.clientEmail).toBe('client@example.test');
    expect(payload.html).toContain('Courtesy discount');
    expect(payload.html).not.toContain('injected');
    expect(payload.confirmRepeat).toBe(true);
  });
});
