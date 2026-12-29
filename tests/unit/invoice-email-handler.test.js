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
  const delivery = {
    action: 'send', invoiceId: 'invoice-1', requestId: '8ba4acc3-7e07-4b9c-9898-83fc0e43a544',
    version: 1, recipient: 'client@example.test',
    pdf: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'),
  };
  it('sends the reviewed PDF to the invoice recipient with the shared draft', async () => {
    const fetchEmail = vi.fn(async () => ({ ok: true, json: async () => ({ id: 'message-1' }) }));
    const h = harness({ fetchEmail, getApiKey: () => 'mock-key' });
    await h.run(delivery);
    await h.run(delivery);
    expect(h.res.body.success).toBe(true);
    const [url, request] = fetchEmail.mock.calls[0];
    const payload = JSON.parse(request.body);
    expect(url).toBe('https://api.resend.com/emails');
    expect(request.headers['Idempotency-Key']).toBe(fetchEmail.mock.calls[1][1].headers['Idempotency-Key']);
    expect(payload.to).toEqual(['client@example.test']);
    expect(payload.subject).toBe('Invoice INV-1 from HSST');
    expect(payload.text).toContain('Hi Example,');
    expect(payload.attachments).toEqual([{ filename: 'Invoice-INV-1.pdf', content: delivery.pdf }]);
    expect(h.options.prepareOptions).not.toHaveBeenCalled();
  });
  it('blocks unauthorized, stale, malformed and unconfigured sends', async () => {
    const fetchEmail = vi.fn();
    const unauthenticated = harness({ fetchEmail, verifyAdminFn: async () => ({ ok: false, status: 401, error: 'Unauthorized' }) });
    await unauthenticated.run(delivery);
    expect(unauthenticated.res.code).toBe(401);
    for (const [patch, code] of [[{ version: 2 }, 409], [{ recipient: 'other@example.test' }, 409], [{ pdf: 'dGV4dA==' }, 400], [{}, 503]]) {
      const h = harness({ fetchEmail, getApiKey: () => '' });
      await h.run({ ...delivery, ...patch });
      expect(h.res.code).toBe(code);
    }
    expect(fetchEmail).not.toHaveBeenCalled();
  });
});
