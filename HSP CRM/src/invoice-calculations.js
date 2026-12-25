import { invoiceItemCents } from "../functions/shared/invoice-payment-output.mjs";

export function invoiceTotals(items, taxPct, discount) {
  const toCents = value => Math.round((Number(value || 0) + Number.EPSILON) * 100);
  const subtotalCents = items.reduce((sum, item) => sum + invoiceItemCents(item), 0);
  const discountCents = toCents(discount);
  const taxCents = Math.round((subtotalCents - discountCents) * Number(taxPct || 0) / 100);
  return { subtotal: subtotalCents / 100, discount: discountCents / 100, tax: taxCents / 100, total: (subtotalCents - discountCents + taxCents) / 100 };
}
