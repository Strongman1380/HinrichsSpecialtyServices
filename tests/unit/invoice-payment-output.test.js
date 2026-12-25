import { describe, expect, it } from "vitest";
import { invoiceEmailText, invoicePaymentHtml, invoicePaymentText } from "../../HSP CRM/functions/shared/invoice-payment-output.mjs";
import { invoiceDocument } from "../../HSP CRM/src/invoice-document.js";

const stripe = { id: "stripe", url: "https://example.invalid/pay?a=1&b=2", qr: "data:image/png;base64,AAAA" };
const venmo = { id: "venmo", label: "Venmo", handle: "@Demo", instructions: "Check the recipient." };
const invoice = {
  invoiceNumber: "INV-0007",
  balanceDue: 105,
  status: "partially_paid",
  paymentOptions: { preferred: "venmo", methods: [venmo, stripe] },
};

describe("invoice payment output", () => {
  it("includes itemized work, discount, totals and comments in the email draft", () => {
    const text = invoiceEmailText({ ...invoice, clientName: "Client", items: [{ description: "Printer", rate: 50, qty: 1 }, { description: "Documents", rate: 25, qty: 1 }, { description: "App setup", rate: 50, qty: 1 }], subtotal: 125, discount: 50, tax: 0, total: 75, amountPaid: 0, balanceDue: 75, notes: "Work completed as discussed." });
    expect(text).toContain("Printer: $50.00");
    expect(text).toContain("Documents: $25.00");
    expect(text).toContain("App setup: $50.00");
    expect(text).toContain("Subtotal: $125.00");
    expect(text).toContain("Courtesy discount: -$50.00");
    expect(text).toContain("Total: $75.00");
    expect(text).toContain("Balance due: $75.00");
    expect(text).toContain("Work completed as discussed.");
  });
  it("rounds an hourly line like the finance ledger and preserves invoice comments", () => {
    const hourly = { ...invoice, items: [{ description: "Hourly work", rate: 0.03, isHourly: true, hours: 0, minutes: 30 }, { description: "Long description ".repeat(30), rate: 0, qty: 1 }], subtotal: 0.02, total: 0.02, balanceDue: 0.02, notes: "x".repeat(4000) };
    const plain = invoiceEmailText(hourly);
    expect(plain).toContain("Hourly work: $0.02");
    expect(plain).toContain("0h 30m at $0.03/hr");
    expect(plain).toContain(hourly.notes);
    expect(plain).toContain(hourly.items[1].description);
    expect(invoiceDocument(hourly, { logoUrl: "https://example.invalid/logo.png" })).toContain("$0.02");
  });
  it("shows a courtesy discount on the printable invoice", () => {
    const html = invoiceDocument({ ...invoice, items: [], subtotal: 125, discount: 50, total: 75 }, { logoUrl: "https://example.invalid/logo.png" });
    expect(html).toContain("Courtesy discount");
    expect(html).toContain("-$50.00");
    expect(html).toContain("$75.00");
  });
  it("prioritizes Stripe and preserves memo and manual method details", () => {
    const text = invoicePaymentText(invoice);
    expect(text.indexOf("Pay online")).toBeLessThan(text.indexOf("Venmo"));
    expect(text).toContain("https://example.invalid/pay?a=1&b=2");
    expect(text).toContain("@Demo");
    expect(text).toMatch(/include invoice INV-0007 in the payment memo/);
    expect(text).not.toContain("data:image");
  });

  it("includes QR images in the print HTML and keeps email links clickable", () => {
    expect(invoicePaymentHtml(invoice)).toContain('src="data:image/png;base64,AAAA"');
    const email = invoicePaymentHtml(invoice, { email: true });
    expect(email).toContain('href="https://example.invalid/pay?a=1&amp;b=2"');
    expect(email).not.toContain("data:image");
    expect(invoicePaymentHtml(invoice, { preview: true })).not.toContain("href=");
  });

  it.each([{ status: "paid" }, { archivedAt: "2026-12-07" }, { balanceDue: 0 }])(
    "hides payment options for a closed invoice (%j)",
    patch => {
      expect(invoicePaymentHtml({ ...invoice, ...patch })).toBe("");
      expect(invoicePaymentText({ ...invoice, ...patch })).toBe("");
    }
  );

  it.each([0.49, 1_000_000])("retains manual payment below or above Stripe limits (%s)", balanceDue => {
    const text = invoicePaymentText({ ...invoice, balanceDue });
    expect(text).toContain("Venmo");
    expect(text).not.toContain("Pay online");
  });

  it("uses historical instructions only where no snapshot exists", () => {
    expect(invoicePaymentText({ ...invoice, paymentOptions: null })).toContain("HSST accepts Venmo");
    expect(invoicePaymentText({ ...invoice, paymentOptions: { methods: [] } })).toBe("Contact HSST for payment instructions.");
  });

  it("escapes method details and rejects executable link and image schemes", () => {
    const other = { id: "other", label: "<script>", handle: "<Handle>", url: "javascript:alert(1)", qr: "data:image/svg+xml;base64,AAAA" };
    const html = invoicePaymentHtml({ ...invoice, paymentOptions: { methods: [other] } });
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;Handle&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:image");
  });
});
