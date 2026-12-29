const { createHash } = require("node:crypto");

const FROM = "Hinrichs Specialty Services <billing@hinrichsspecialtyservices.com>";
const MAX_PDF = 2 * 1024 * 1024;
const email = /^[a-z0-9._+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

async function deliverInvoice({ invoice, invoiceId, body, res, fetchEmail, apiKey }) {
  if (invoice.archivedAt || ["void", "cancelled"].includes(invoice.status)) {
    return res.status(409).json({ error: "Archived or cancelled invoices cannot be emailed." });
  }
  if (!email.test(invoice.clientEmail || "") || body.recipient !== invoice.clientEmail || !Number.isSafeInteger(body.version) || body.version !== invoice.version) {
    return res.status(409).json({ error: "Invoice or recipient changed. Reopen the email draft." });
  }
  const { pdf, requestId } = body;
  if (typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId) ||
      typeof pdf !== "string" || pdf.length > Math.ceil(MAX_PDF / 3) * 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(pdf)) {
    return res.status(400).json({ error: "A valid invoice PDF is required (up to 2 MB)." });
  }
  const bytes = Buffer.from(pdf, "base64");
  if (bytes.length > MAX_PDF || !bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) ||
      !bytes.subarray(-32).toString("latin1").includes("%%EOF")) {
    return res.status(400).json({ error: "The invoice attachment is not a valid PDF." });
  }
  if (!apiKey) return res.status(503).json({ error: "Invoice email is unavailable. Use Share PDF or download the attachment." });
  const { invoiceEmailDraft } = await import("../shared/invoice-payment-output.mjs");
  const { subject, text, filename } = invoiceEmailDraft(invoice);
  const fingerprint = createHash("sha256").update(invoiceId + ":" + requestId).digest("hex");
  try {
    const response = await fetchEmail("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        "Idempotency-Key": "invoice/" + fingerprint,
      },
      body: JSON.stringify({
        from: FROM, to: [invoice.clientEmail], reply_to: "bhinrichs1380@gmail.com",
        subject, text, attachments: [{ filename, content: pdf }],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (response.ok && (await response.json())?.id) return res.json({ success: true });
    return res.status(502).json({ error: "Resend could not confirm sending. Retry from this draft to avoid duplicate email." });
  } catch {
    return res.status(502).json({ error: "Sending was not confirmed. Retry from this draft to avoid duplicate email." });
  }
}

module.exports = { deliverInvoice };
