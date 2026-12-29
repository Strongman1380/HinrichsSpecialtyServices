const legacyInstructions = "HSST accepts Venmo, Cash App, Zelle, check, wire, cash, or another agreed method. Contact HSST for payment instructions.";
const contactInstructions = "Contact HSST for payment instructions.";

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safePaymentUrl(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return "";
    if (url.protocol === "https:") return url.href;
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.href;
  } catch {
    return "";
  }
  return "";
}

export function paymentContent(invoice) {
  const balance = Number(invoice.balanceDue ?? invoice.total ?? 0);
  if (invoice.archivedAt || ["paid", "void", "cancelled"].includes(invoice.status) || balance <= 0) return null;
  const balanceCents = Math.round(balance * 100);
  const stripeEligible = !invoice.reconciliationRequired && balanceCents >= 50 && balanceCents <= 99_999_999;
  const settings = invoice.paymentOptions;
  const methods = (settings?.methods ?? [])
    .filter(method => method.id !== "stripe" || stripeEligible)
    .map(method => ({
      ...method,
      label: method.id === "stripe" ? "Pay online" : method.label,
      url: safePaymentUrl(method.url),
      qr: /^data:image\/png;base64,[A-Za-z0-9+/=]{1,350000}$/.test(method.qr || "") ? method.qr : "",
    }));
  const primary = methods.find(method => method.id === "stripe") || methods.find(method => method.id === settings?.preferred);
  if (primary) {
    methods.splice(methods.indexOf(primary), 1);
    methods.unshift(primary);
  }
  const memo = methods.some(method => method.id !== "stripe")
    ? `Please include invoice ${invoice.invoiceNumber} in the payment memo so we can apply your payment.`
    : "";
  return { methods, memo, fallback: settings ? contactInstructions : legacyInstructions };
}

export function invoiceItemCents(item) {
  const rateCents = Math.round((Number(item.rate || 0) + Number.EPSILON) * 100);
  const quantity = item.isHourly ? (Number(item.hours || 0) * 60 + Number(item.minutes || 0)) / 60 : Number(item.qty || 1);
  return Math.round(rateCents * quantity);
}

export function invoiceEmailText(invoice) {
  const money = value => Number(value || 0).toLocaleString("en-US", { style: "currency", currency: "USD" });
  const items = (invoice.items || []).slice(0, 100).map(item => {
    const amount = invoiceItemCents(item) / 100;
    const detail = item.isHourly
      ? `${Number(item.hours || 0)}h ${Number(item.minutes || 0)}m at ${money(item.rate)}/hr`
      : Number(item.qty || 1) !== 1 ? `${Number(item.qty)} × ${money(item.rate)}` : "";
    return `${String(item.description || "Invoice item").slice(0, 1000)}: ${money(amount)}${detail ? ` (${detail})` : ""}`;
  });
  return [
    `Hi ${invoice.clientName || ""},`,
    `Invoice ${invoice.invoiceNumber} is ready.\nDue date: ${invoice.dueDate || "On receipt"}`,
    items.length ? `Services\n${items.join("\n")}` : "",
    [`Subtotal: ${money(invoice.subtotal)}`, Number(invoice.discount) > 0 ? `Courtesy discount: ${money(-Number(invoice.discount))}` : "", `Tax: ${money(invoice.tax)}`, `Total: ${money(invoice.total)}`, `Amount paid: ${money(invoice.amountPaid)}`, `Balance due: ${money(invoice.balanceDue ?? Math.max(0, Number(invoice.total || 0) - Number(invoice.amountPaid || 0)))}`, Number(invoice.creditAmount) > 0 ? `Overpayment credit: ${money(invoice.creditAmount)}` : ""].filter(Boolean).join("\n"),
    invoice.notes ? `Notes\n${String(invoice.notes).slice(0, 4000)}` : "",
    invoicePaymentText(invoice),
    "Thank you,\nHinrichs Specialty Services and Technology\n(402) 759-2210",
  ].filter(Boolean).join("\n\n");
}

export function invoicePaymentText(invoice) {
  const content = paymentContent(invoice);
  if (!content) return "";
  if (!content.methods.length) return content.fallback;
  const methods = content.methods.map(method => [method.label, method.handle, method.url, method.instructions].filter(Boolean).join("\n"));
  return ["How to pay", ...methods, content.memo].filter(Boolean).join("\n\n");
}

export function invoicePaymentHtml(invoice, { email = false, preview = false } = {}) {
  const content = paymentContent(invoice);
  if (!content) return "";
  const heading = '<h2 style="font-size:1rem;margin:0 0 .65em">How to pay</h2>';
  if (!content.methods.length) return `<section class="invoice-payment">${heading}<p style="margin:0">${content.fallback}</p></section>`;
  const methods = content.methods.map(method => {
    const label = escapeHtml(method.label);
    const title = method.url && !preview
      ? `<a href="${escapeHtml(method.url)}" style="color:#174f77;font-weight:700">${label}</a>`
      : `<strong>${label}</strong>`;
    const qr = method.qr && !email
      ? `<img class="invoice-payment-qr" src="${method.qr}" alt="${label} payment QR code">`
      : "";
    const handle = method.handle ? `<div>${escapeHtml(method.handle)}</div>` : "";
    const instructions = method.instructions ? `<div style="white-space:pre-line">${escapeHtml(method.instructions)}</div>` : "";
    return `<div class="invoice-payment-method" style="margin:.4em 0 .75em;overflow-wrap:anywhere"><div>${title}${handle}${instructions}</div>${qr}</div>`;
  }).join("");
  const memo = content.memo ? `<p style="margin:.6em 0 0;font-size:.9em">${escapeHtml(content.memo)}</p>` : "";
  return `<section class="invoice-payment">${heading}<div class="invoice-payment-methods">${methods}</div>${memo}</section>`;
}

export function invoiceEmailDraft(invoice) {
  const name = String(invoice.clientName || "").trim();
  const invoiceNumber = String(invoice.invoiceNumber || "").trim();
  return {
    subject: "Invoice " + invoiceNumber.replace(/[\r\n]+/g, " ").slice(0, 80) + " from HSST",
    filename: "Invoice-" + invoiceNumber.replace(/[^a-z0-9_-]+/gi, "-") + ".pdf",
    text: [
      name ? "Hi " + name + "," : "Hi there,",
      "I’ve attached invoice " + invoiceNumber + "." +
        (paymentContent(invoice) ? " You’ll find the payment options on the invoice." : ""),
      "If you have any questions, just reply to this email. I’m happy to help.",
      "Thanks,\nBrandon\nHinrichs Specialty Services and Technology",
    ].join("\n\n"),
  };
}
