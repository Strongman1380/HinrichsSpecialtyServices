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
  const options = {
    verifyAdminFn: vi.fn(async () => ({ ok: true, user: { uid: 'admin' } })),
    firestore: () => ({ collection: () => ({ doc: () => ({ get: async () => ({ exists: true, data: () => invoice }) }) }) }),
    prepareOptions: vi.fn(async () => {}), ...overrides,
  };
  const res = { setHeader: vi.fn(), status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }, end() { return this; } };
  const run = body => createSendInvoiceHandler(options)({ method: 'POST', headers: { origin: 'http://localhost:3000' }, body }, res);
  return { run, res, options };
}

describe('invoice email endpoint', () => {
  it('prepares the itemized invoice without sending it', async () => {
    const h = harness();
    await h.run({ invoiceId: 'invoice-1' });
    expect(h.res.body.emailText).toContain('Courtesy discount: -$50.00');
    expect(h.res.body.emailText).toContain('Balance due: $75.00');
    expect(h.res.body.emailText).toContain('Example comment');
    expect(h.res.body.emailHtml).toContain('Courtesy discount');
  });
  it('rejects sending; only mail-app preparation is available', async () => {
    const unauthorized = harness({ verifyAdminFn: async () => ({ ok: false, status: 401, error: 'Unauthorized' }) });
    await unauthorized.run({ action: 'send', invoiceId: 'invoice-1' });
    expect(unauthorized.res.code).toBe(401);
    const h = harness();
    await h.run({ action: 'send', invoiceId: 'invoice-1', requestId: 'test-request-id-0001' });
    expect(h.res.code).toBe(400);
    expect(h.res.body.error).toMatch(/Unsupported invoice email action/);
    expect(h.options.prepareOptions).not.toHaveBeenCalled();
  });
});
