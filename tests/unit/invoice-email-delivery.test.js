import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { deliverInvoiceEmail } = require('../../HSP CRM/functions/handlers/invoice-email-delivery');

function fakeFirestore(invoice) {
  const records = new Map([['invoices/invoice-1', invoice]]);
  let lastTransaction = Promise.resolve();
  let updateFails = false;
  const document = path => ({
    path,
    async update(patch) {
      if (updateFails) throw new Error('simulated persistence error');
      records.set(path, { ...records.get(path), ...patch });
    },
  });
  return {
    records,
    failUpdates() { updateFails = true; },
    collection: name => ({ doc: id => document(`${name}/${id}`) }),
    runTransaction(callback) {
      const transaction = lastTransaction.then(async () => {
        const writes = [];
        const tx = {
          get: async ref => ({ exists: records.has(ref.path), data: () => records.get(ref.path) }),
          create: (ref, data) => writes.push(() => {
            if (records.has(ref.path)) throw new Error('already exists');
            records.set(ref.path, data);
          }),
          set: (ref, data) => writes.push(() => records.set(ref.path, data)),
          update: (ref, data) => {
            if (updateFails) throw new Error('simulated persistence error');
            writes.push(() => records.set(ref.path, { ...records.get(ref.path), ...data }));
          },
        };
        const result = await callback(tx);
        writes.forEach(write => write());
        return result;
      });
      lastTransaction = transaction.catch(() => {});
      return transaction;
    },
  };
}

const invoice = { version: 7, invoiceNumber: 'INV-7', clientEmail: 'customer@example.test', total: 75, balanceDue: 75, accountingVersion: 2 };
const input = db => ({ db, invoiceId: 'invoice-1', requestId: 'request-invoice-0001', invoice, actor: { uid: 'admin' }, subject: 'Invoice INV-7', html: '<p>Invoice</p>', text: 'Invoice', sender: 'billing@example.test', apiKey: 'test-key' });

describe('invoice email delivery', () => {
  it('reserves one send before contacting Resend, including for concurrent requests', async () => {
    const db = fakeFirestore(invoice);
    let finish;
    const fetchImpl = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const first = deliverInvoiceEmail({ ...input(db), fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    const duplicate = await deliverInvoiceEmail({ ...input(db), fetchImpl });
    expect(duplicate).toEqual({ status: 'reserved', duplicate: true });
    finish({ ok: true, status: 200 });
    expect(await first).toEqual({ status: 'accepted', duplicate: false });
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'accepted', duplicate: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, options] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.resend.com/emails');
    expect(options.headers['Idempotency-Key']).toMatch(/^hsst-invoice-[a-f0-9]{64}$/);
    expect(JSON.parse(options.body)).toMatchObject({ from: 'billing@example.test', to: ['customer@example.test'] });
  });

  it.each([
    ['provider rejection', async () => ({ ok: false, status: 422 }), 'rejected'],
    ['unrecognized client error', async () => ({ ok: false, status: 499 }), 'unknown'],
    ['provider error', async () => ({ ok: false, status: 503 }), 'unknown'],
    ['network timeout', async () => { throw new Error('timeout'); }, 'unknown'],
  ])('records %s without retrying', async (_label, provider, status) => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn(provider);
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status, duplicate: false });
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status, duplicate: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('does not retry an accepted send if recording its result fails', async () => {
    const db = fakeFirestore(invoice);
    db.failUpdates();
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }));
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'unknown', duplicate: false });
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'reserved', duplicate: true });
    const updated = { ...invoice, version: 8 };
    db.records.set('invoices/invoice-1', updated);
    expect(await deliverInvoiceEmail({ ...input(db), invoice: updated, confirmRepeat: true, fetchImpl })).toEqual({ status: 'reserved', duplicate: true, previousVersion: 7 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('requires explicit repeat confirmation for a changed version following acceptance', async () => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }));
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'accepted', duplicate: false });
    const updated = { ...invoice, version: 8, notes: 'Changed' };
    db.records.set('invoices/invoice-1', updated);
    const prompt = await deliverInvoiceEmail({ ...input(db), invoice: updated, fetchImpl });
    expect(prompt).toMatchObject({ status: 'confirmation_required', duplicate: false, previousVersion: 7 });
    expect(prompt.previousAttemptId).toMatch(/^[a-f0-9]{64}$/);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(await deliverInvoiceEmail({ ...input(db), invoice: updated, confirmRepeat: true, expectedAcceptedAttemptId: prompt.previousAttemptId, fetchImpl })).toEqual({ status: 'accepted', duplicate: false });
    expect(await deliverInvoiceEmail({ ...input(db), invoice: updated, confirmRepeat: true, fetchImpl })).toEqual({ status: 'accepted', duplicate: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('requires a fresh request and confirmation to resend an accepted same-version invoice', async () => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }));
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'accepted', duplicate: false });
    expect(await deliverInvoiceEmail({ ...input(db), confirmRepeat: true, fetchImpl })).toEqual({ status: 'accepted', duplicate: true });
    const repeat = { ...input(db), requestId: 'request-invoice-0002', fetchImpl };
    const prompt = await deliverInvoiceEmail(repeat);
    expect(prompt).toMatchObject({ status: 'confirmation_required', duplicate: false, previousVersion: 7 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(await deliverInvoiceEmail({ ...repeat, confirmRepeat: true, expectedAcceptedAttemptId: prompt.previousAttemptId })).toEqual({ status: 'accepted', duplicate: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not let a stale repeat confirmation authorize another send', async () => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }));
    await deliverInvoiceEmail({ ...input(db), fetchImpl });
    const tabA = { ...input(db), requestId: 'request-invoice-0002', fetchImpl };
    const tabB = { ...input(db), requestId: 'request-invoice-0003', fetchImpl };
    const prior = await deliverInvoiceEmail(tabA);
    expect(await deliverInvoiceEmail({ ...tabA, confirmRepeat: true, expectedAcceptedAttemptId: prior.previousAttemptId })).toEqual({ status: 'accepted', duplicate: false });
    const stale = await deliverInvoiceEmail({ ...tabB, confirmRepeat: true, expectedAcceptedAttemptId: prior.previousAttemptId });
    expect(stale).toMatchObject({ status: 'confirmation_required', duplicate: false });
    expect(stale.previousAttemptId).not.toBe(prior.previousAttemptId);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(['reserved', 'unknown'])('blocks changed versions after an %s outcome even with repeat confirmation', async state => {
    const db = fakeFirestore(invoice);
    let finish;
    const fetchImpl = vi.fn(() => state === 'reserved' ? new Promise(resolve => { finish = resolve; }) : Promise.reject(new Error('network failed')));
    const first = deliverInvoiceEmail({ ...input(db), fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledOnce());
    if (state === 'unknown') expect(await first).toEqual({ status: 'unknown', duplicate: false });
    const updated = { ...invoice, version: 8, notes: 'Changed' };
    db.records.set('invoices/invoice-1', updated);
    expect(await deliverInvoiceEmail({ ...input(db), invoice: updated, confirmRepeat: true, fetchImpl })).toEqual({ status: state, duplicate: true, previousVersion: 7 });
    expect(fetchImpl).toHaveBeenCalledOnce();
    if (finish) { finish({ ok: true, status: 200 }); await first; }
  });

  it('requires explicit confirmation to retry a definitive rejection, including the same version', async () => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: false, status: 422 }).mockResolvedValueOnce({ ok: true, status: 200 });
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'rejected', duplicate: false });
    expect(await deliverInvoiceEmail({ ...input(db), confirmRepeat: true, fetchImpl })).toEqual({ status: 'rejected', duplicate: true });
    const retry = { ...input(db), requestId: 'request-invoice-0002', fetchImpl };
    const prompt = await deliverInvoiceEmail(retry);
    expect(prompt).toMatchObject({ status: 'retry_confirmation_required', duplicate: false, previousVersion: 7 });
    expect(prompt.previousAttemptId).toMatch(/^[a-f0-9]{64}$/);
    expect(await deliverInvoiceEmail({ ...retry, confirmRetry: true, expectedRejectedAttemptId: 'wrong' })).toMatchObject({ status: 'retry_confirmation_required' });
    expect(await deliverInvoiceEmail({ ...retry, confirmRetry: true, expectedRejectedAttemptId: prompt.previousAttemptId })).toEqual({ status: 'accepted', duplicate: false });
    expect(await deliverInvoiceEmail({ ...retry, confirmRetry: true, expectedRejectedAttemptId: prompt.previousAttemptId })).toEqual({ status: 'accepted', duplicate: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[0][1].headers['Idempotency-Key']).not.toBe(fetchImpl.mock.calls[1][1].headers['Idempotency-Key']);
  });

  it('serializes concurrent explicitly confirmed retries', async () => {
    const db = fakeFirestore(invoice);
    let finish;
    const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: false, status: 422 }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await deliverInvoiceEmail({ ...input(db), fetchImpl });
    const prompt = await deliverInvoiceEmail({ ...input(db), requestId: 'request-invoice-0002', fetchImpl });
    const first = deliverInvoiceEmail({ ...input(db), requestId: 'request-invoice-0002', confirmRetry: true, expectedRejectedAttemptId: prompt.previousAttemptId, fetchImpl });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const competing = await deliverInvoiceEmail({ ...input(db), requestId: 'request-invoice-0003', confirmRetry: true, expectedRejectedAttemptId: prompt.previousAttemptId, fetchImpl });
    expect(competing).toMatchObject({ status: 'reserved', duplicate: true });
    finish({ ok: true, status: 200 });
    expect(await first).toEqual({ status: 'accepted', duplicate: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('blocks a new retry request after an unknown outcome', async () => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn(async () => { throw new Error('uncertain'); });
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'unknown', duplicate: false });
    expect(await deliverInvoiceEmail({ ...input(db), requestId: 'request-invoice-0002', confirmRetry: true, expectedRejectedAttemptId: 'anything', fetchImpl })).toMatchObject({ status: 'unknown', duplicate: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('replays the same request without sending and rejects reuse with different email content', async () => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }));
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'accepted', duplicate: false });
    db.records.set('invoices/invoice-1', { ...invoice, version: 8 });
    expect(await deliverInvoiceEmail({ ...input(db), fetchImpl })).toEqual({ status: 'accepted', duplicate: true });
    await expect(deliverInvoiceEmail({ ...input(db), html: '<p>Changed</p>', fetchImpl })).rejects.toMatchObject({ status: 409 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('also requires retry confirmation when a rejected invoice is edited', async () => {
    const db = fakeFirestore(invoice);
    const fetchImpl = vi.fn().mockResolvedValueOnce({ ok: false, status: 403 }).mockResolvedValueOnce({ ok: true, status: 200 });
    await deliverInvoiceEmail({ ...input(db), fetchImpl });
    const updated = { ...invoice, version: 8 };
    db.records.set('invoices/invoice-1', updated);
    const retry = { ...input(db), invoice: updated, requestId: 'request-invoice-0002', fetchImpl };
    const prompt = await deliverInvoiceEmail(retry);
    expect(prompt).toMatchObject({ status: 'retry_confirmation_required', previousVersion: 7 });
    expect(await deliverInvoiceEmail({ ...retry, confirmRetry: true, expectedRejectedAttemptId: prompt.previousAttemptId })).toEqual({ status: 'accepted', duplicate: false });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects missing configuration and stale or ineligible invoice data before sending', async () => {
    const fetchImpl = vi.fn();
    const db = fakeFirestore(invoice);
    await expect(deliverInvoiceEmail({ ...input(db), apiKey: '', fetchImpl })).rejects.toMatchObject({ status: 503 });
    await expect(deliverInvoiceEmail({ ...input(db), sender: 'invalid', fetchImpl })).rejects.toMatchObject({ status: 503 });
    await expect(deliverInvoiceEmail({ ...input(db), invoice: { ...invoice, version: 6 }, fetchImpl })).rejects.toMatchObject({ status: 409 });
    await expect(deliverInvoiceEmail({ ...input(fakeFirestore({ ...invoice, archivedAt: new Date() })), fetchImpl })).rejects.toMatchObject({ status: 409 });
    await expect(deliverInvoiceEmail({ ...input(fakeFirestore({ ...invoice, clientEmail: 'changed@example.test' })), fetchImpl })).rejects.toMatchObject({ status: 409 });
    for (const recipient of ['customer@example.test,other@example.test', 'customer@example.test?bcc=other@example.test']) {
      const unsafe = { ...invoice, clientEmail: recipient };
      await expect(deliverInvoiceEmail({ ...input(fakeFirestore(unsafe)), invoice: unsafe, fetchImpl })).rejects.toMatchObject({ status: 400 });
    }
    await expect(deliverInvoiceEmail({ ...input(fakeFirestore({ ...invoice, notes: 'Changed after preview' })), fetchImpl })).rejects.toMatchObject({ status: 409 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
