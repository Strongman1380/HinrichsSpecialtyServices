import { jsPDF } from "jspdf";
import { invoiceItemCents, paymentContent } from "../functions/shared/invoice-payment-output.mjs";
import { money } from "./payment-utils";
import logo from "../../images/hinrichs-specialty-services-logo.png";

export async function invoicePdf(invoice) {
  const pdf = new jsPDF({ unit: "pt", format: "letter", compress: true });
  const left = 42, right = 570, rowHeight = 14;
  let y = 48;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  pdf.setProperties({ title: "Invoice " + invoice.invoiceNumber });

  function reserve(height) {
    if (y + height <= 744) return;
    pdf.addPage();
    y = 48;
  }

  function write(value, { size = 11, bold = false, width = right - left, url } = {}) {
    pdf.setFont("helvetica", bold ? "bold" : "normal");
    pdf.setFontSize(size);
    const text = String(value ?? "");
    if (/[^\x20-\x7e\n\r\t]/.test(text)) {
      writeUnicode(text, { size, bold, width, url });
      return;
    }
    for (const line of pdf.splitTextToSize(text, width)) {
      reserve(rowHeight);
      if (url) pdf.textWithLink(line, left, y, { url });
      else pdf.text(line, left, y);
      y += rowHeight;
    }
  }

  function writeUnicode(text, { size, bold, width, url }) {
    const scale = 3;
    const font = (bold ? "bold " : "") + size + "px Arial, sans-serif";
    context.font = font;
    const lines = [];
    const graphemes = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;
    for (const paragraph of text.split(/\r?\n/)) {
      let line = "";
      const segments = graphemes ? Array.from(graphemes.segment(paragraph), item => item.segment) : Array.from(paragraph);
      for (const segment of segments) {
        if (line && context.measureText(line + segment).width > width) {
          lines.push(line);
          line = "";
        }
        line += segment;
      }
      lines.push(line);
    }
    const height = Math.max(rowHeight, size + 4);
    for (const line of lines) {
      reserve(height);
      context.font = font;
      const measured = Math.min(width, context.measureText(line).width + 1);
      if (line.trim()) {
        canvas.width = Math.ceil(measured * scale);
        canvas.height = height * scale;
        context.scale(scale, scale);
        context.font = font;
        context.fillStyle = "#132e54";
        context.textBaseline = "alphabetic";
        context.fillText(line, 0, height - 3);
        pdf.addImage(canvas.toDataURL("image/png"), "PNG", left, y - height + 3, measured, height);
        if (url) pdf.link(left, y - height + 3, measured, height, { url });
      }
      y += height;
    }
  }

  pdf.setTextColor("#132e54");
  const brand = new Image();
  brand.src = logo;
  try {
    await brand.decode();
    const height = Math.min(42, 110 * brand.naturalHeight / brand.naturalWidth);
    pdf.addImage(brand, "PNG", left, y - 10, height * brand.naturalWidth / brand.naturalHeight, height);
    y += height + 12;
  } catch {
    // The business name below identifies the issuer if the logo is unavailable.
  }
  write("Hinrichs Specialty Services and Technology", { bold: true, size: 16 });
  y += 16;
  write("Invoice " + invoice.invoiceNumber, { bold: true, size: 20 });
  y += 6;
  write("Issued " + (invoice.issueDate || "Not set") + "  |  Due " + (invoice.dueDate || "on receipt"));
  y += 10;
  write("Bill to", { bold: true });
  write(invoice.clientName);
  if (invoice.clientEmail) write(invoice.clientEmail);
  y += 15;
  write("Services", { bold: true, size: 13 });

  for (const item of invoice.items || []) {
    const quantity = item.isHourly
      ? (item.hours || 0) + "h " + (item.minutes || 0) + "m"
      : String(item.qty || 1);
    reserve(rowHeight * 2);
    write(item.description || "Invoice item");
    write(quantity + " at " + money(item.rate) + "  |  " + money(invoiceItemCents(item) / 100));
    y += 5;
  }

  const amounts = [
    ["Subtotal", invoice.subtotal],
    ...(Number(invoice.discount) > 0 ? [["Courtesy discount", -Number(invoice.discount)]] : []),
    ["Tax", invoice.tax],
    ["Total", invoice.total],
    ["Paid", invoice.amountPaid],
    ["Overpayment credit", invoice.creditAmount],
    ["Balance due", invoice.balanceDue ?? invoice.total],
  ];
  y += 10;
  reserve(amounts.length * rowHeight);
  for (const [label, value] of amounts) {
    write(label + ": " + money(value), { bold: label === "Balance due" });
  }

  const payment = paymentContent(invoice);
  if (payment) {
    y += 16;
    reserve(35 + (payment.methods[0]?.qr ? 96 : 0));
    write("How to pay", { bold: true, size: 13 });
    if (!payment.methods.length) write(payment.fallback);
    for (const method of payment.methods) {
      y += 7;
      const qrSize = method.qr ? 96 : 0;
      reserve(Math.max(2 * rowHeight, qrSize + 10));
      const top = y - 9;
      const width = right - left - (qrSize ? qrSize + 14 : 0);
      const page = pdf.getNumberOfPages();
      if (method.qr) {
        const { width: imageWidth, height: imageHeight } = pdf.getImageProperties(method.qr);
        const scale = qrSize / Math.max(imageWidth, imageHeight);
        const imageW = imageWidth * scale, imageH = imageHeight * scale;
        pdf.addImage(method.qr, "PNG", right - (qrSize + imageW) / 2, top + (qrSize - imageH) / 2, imageW, imageH);
      }
      write(method.label, { bold: true, width, url: method.url });
      if (method.handle) write(method.handle, { width });
      if (method.instructions) write(method.instructions, { width });
      if (pdf.getNumberOfPages() === page) y = Math.max(y, top + qrSize + 10);
    }
    if (payment.memo) write(payment.memo);
  }
  if (invoice.notes) {
    y += 12;
    reserve(2 * rowHeight);
    write("Notes", { bold: true });
    write(invoice.notes);
  }
  y += 12;
  write("Questions? Call (402) 759-2210 or email bhinrichs1380@gmail.com.", { size: 10 });
  return pdf.output("blob");
}
