import { escapeHtml, invoiceItemCents, invoicePaymentHtml } from "../functions/shared/invoice-payment-output.mjs";
import { money } from "./payment-utils";
import logo from "../../images/hinrichs-specialty-services-logo.png";

export function itemAmount(item) {
  return invoiceItemCents(item) / 100;
}

const styles = `
  * { box-sizing: border-box; }
  body { font-family: Arial, sans-serif; color: #132e54; padding: 30px; max-width: 850px; margin: auto; }
  header { display: flex; justify-content: space-between; gap: 16px; align-items: start; }
  header img { width: min(120px, 32vw); height: auto; }
  h1 { margin: 0; font-size: clamp(1.3rem, 4vw, 2rem); overflow-wrap: anywhere; }
  p { overflow-wrap: anywhere; }
  table { width: 100%; border-collapse: collapse; margin: 20px 0; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid #dbe4ef; overflow-wrap: anywhere; }
  th:not(:first-child), td:not(:first-child) { text-align: right; font-variant-numeric: tabular-nums; }
  td:last-child { white-space: nowrap; }
  .totals { margin-left: auto; width: min(320px, 100%); break-inside: avoid; }
  .totals p { display: grid; grid-template-columns: 1fr auto; align-items: baseline; gap: 12px; margin: 0; padding: 5px 8px; }
  .totals p span:last-child { text-align: right; font-variant-numeric: tabular-nums; }
  .balance { border-top: 1px solid #dbe4ef; font-size: 1.25rem; font-weight: 800; }
  .invoice-payment { margin-top: 22px; padding: 14px; background: #fff7ed; border: 1px solid #d4b8a1; border-radius: 8px; }
  .invoice-payment h2 { break-after: avoid; }
  .invoice-payment-methods { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 18px; }
  .invoice-payment-method { display: flex; justify-content: space-between; align-items: start; gap: 6px; break-inside: avoid; }
  .invoice-payment-qr { display: block; width: 101px; height: 101px; flex: 0 0 101px; object-fit: contain; background: white; }
  .notes { white-space: pre-wrap; }
  .footer { margin-top: 25px; color: #475569; font-size: .8rem; }
  @media screen and (max-width: 520px) {
    body { padding: 16px; }
    .invoice-payment-methods { grid-template-columns: minmax(0, 1fr); }
  }
  @page { size: Letter; margin: .55in; }
  @media print {
    body { padding: 0; color: #111; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    .invoice-payment { background: white; border-color: #777; }
    .invoice-payment-methods { display: block; columns: 2; }
    .invoice-payment a { color: #111 !important; text-decoration: underline; }
  }
`;

export function invoiceDocument(invoice, { preview = false, logoUrl = new URL(logo, window.location.href).href } = {}) {
  const rows = (invoice.items || []).map(item => {
    const quantity = item.isHourly ? `${item.hours || 0}h ${item.minutes || 0}m` : item.qty || 1;
    return `<tr><td>${escapeHtml(item.description)}</td><td>${escapeHtml(quantity)}</td><td>${escapeHtml(money(itemAmount(item)))}</td></tr>`;
  }).join("");
  const amounts = [
    ["Subtotal", invoice.subtotal],
    ...(Number(invoice.discount) > 0 ? [["Courtesy discount", -Number(invoice.discount)]] : []),
    ["Tax", invoice.tax],
    ["Total", invoice.total],
    ["Paid", invoice.amountPaid],
    ["Overpayment credit", invoice.creditAmount],
    ["Balance due", invoice.balanceDue ?? invoice.total],
  ].map(([label, value]) => `<p${label === "Balance due" ? ' class="balance"' : ""}><span>${label}</span><span>${money(value)}</span></p>`).join("");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invoice ${escapeHtml(invoice.invoiceNumber)}</title><style>${styles}</style></head>
<body>
<header><img src="${escapeHtml(logoUrl)}" alt="Hinrichs Specialty Services and Technology"><div>
<h1>Invoice ${escapeHtml(invoice.invoiceNumber)}</h1><p>${escapeHtml(invoice.issueDate)}<br>Due ${escapeHtml(invoice.dueDate || "On receipt")}</p>
</div></header>
<section aria-label="Bill to"><h2>${escapeHtml(invoice.clientName)}</h2><p>${escapeHtml(invoice.clientEmail)}</p></section>
<table><thead><tr><th scope="col">Description</th><th scope="col">Quantity</th><th scope="col">Amount</th></tr></thead><tbody>${rows}</tbody></table>
<div class="totals">${amounts}</div>
${invoicePaymentHtml(invoice, { preview })}
${invoice.notes ? `<p class="notes">${escapeHtml(invoice.notes)}</p>` : ""}
<p class="footer">Hinrichs Specialty Services and Technology | (402) 759-2210 | bhinrichs1380@gmail.com</p>
</body></html>`;
}
