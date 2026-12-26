import { createRequire } from 'node:module';
import { describe, it, expect } from 'vitest';
import { invoiceTotals } from '../../HSP CRM/src/invoice-calculations';
const require = createRequire(import.meta.url);
const { paymentState, invoiceFields, paymentFields } = require('../../HSP CRM/functions/handlers/finance-model');
const { servicePeriod, timeFields } = require('../../HSP CRM/functions/handlers/operations-model');
describe('financial invariants', () => {
  it('calculates a courtesy discount before tax and rejects an excessive discount', () => {
    const invoice = { clientName: 'Client', issueDate: '2026-12-24', dueDate: '2027-01-07', items: [{ description: 'Printer', rate: 50 }, { description: 'Documents', rate: 25 }, { description: 'App setup', rate: 50 }], discount: 50, taxPct: 0 };
    expect(invoiceFields(invoice)).toMatchObject({ subtotal: 125, discount: 50, tax: 0, total: 75, totalCents: 7500 });
    expect(invoiceFields({ ...invoice, taxPct: 10 })).toMatchObject({ tax: 7.5, total: 82.5 });
    expect(() => invoiceFields({ ...invoice, discount: 126 })).toThrow('Discount cannot exceed subtotal.');
    expect(() => invoiceFields({ ...invoice, discount: -1 })).toThrow();
    expect(() => invoiceFields({ ...invoice, discount: null })).toThrow('Discount must be a valid amount');
    const { discount, ...legacyInvoice } = invoice;
    expect(invoiceFields(legacyInvoice)).toMatchObject({ subtotal: 125, discount: 0, total: 125 });
  });
  it('matches server cent rounding for discounted taxable invoices', () => {
    const invoice = { clientName: 'Client', issueDate: '2026-12-24', dueDate: '2027-01-07', items: [{ description: 'Work', rate: 0.06, qty: 1 }], discount: 0.01, taxPct: 10 };
    expect(invoiceTotals(invoice.items, invoice.taxPct, invoice.discount)).toMatchObject({ subtotal: 0.06, discount: 0.01, tax: 0.01, total: 0.06 });
    expect(invoiceFields(invoice)).toMatchObject(invoiceTotals(invoice.items, invoice.taxPct, invoice.discount));
  });
  it('preserves overpayments and recalculates a reversal without losing money', () => {
    expect(paymentState(15000, 20000)).toMatchObject({ amountPaid: 200, creditAmount: 50, balanceDue: 0 });
    expect(paymentState(15000, 10000)).toMatchObject({ amountPaid: 100, creditAmount: 0, balanceDue: 50 });
  });
  it('derives paid status from the ledger, not an independent selection', () => {
    expect(paymentState(15000, 0, 0, 'paid')).toMatchObject({ status: 'sent', paymentStatus: 'unpaid', balanceDue: 150 });
    expect(paymentState(15000, 15000)).toMatchObject({ status: 'paid', balanceDue: 0 });
    expect(() => paymentState(15000, 0, -1)).toThrow();
    expect(paymentState(15000, 0, 0, 'overdue')).toMatchObject({ status: 'overdue' });
  });
  it('rejects invalid amounts and methods at the boundary', () => {
    expect(() => paymentFields({ amount: Infinity })).toThrow();
    expect(() => paymentFields({ amount: 1, contactId: 'client', method: 'stripe' })).toThrow();
    expect(() => invoiceFields({ clientName: 'Client', items: [{ description: 'Work', qty: 0, rate: 150 }] })).toThrow();
  });
});
describe('billing anniversary and capacity', () => {
  it('uses the original anniversary after a short month without drift', () => {
    expect(servicePeriod('2024-01-31', '2024-02-29')).toEqual({ start: '2024-02-29', end: '2024-03-31' });
    expect(servicePeriod('2025-01-31', '2025-03-30')).toEqual({ start: '2025-02-28', end: '2025-03-31' });
    expect(servicePeriod('2025-12-31', '2026-01-01')).toEqual({ start: '2025-12-31', end: '2026-01-31' });
  });
  it('rejects work before enrollment and unapproved additional time', () => {
    expect(() => servicePeriod('2026-09-10', '2026-09-09')).toThrow();
    expect(() => timeFields({ workDate: '2026-09-10', minutes: 60, scope: 'Updates', billing: 'additional', rate: 45 }, { startDate: '2026-09-01' })).toThrow();
    expect(timeFields({ workDate: '2026-09-10', minutes: 60, scope: 'Updates', billing: 'additional', rate: 45, approval: 'Client approved email', approvedOn: '2026-09-09' }, { startDate: '2026-09-01' })).toMatchObject({ rate: 45, minutes: 60, periodStart: '2026-09-01' });
  });
});
