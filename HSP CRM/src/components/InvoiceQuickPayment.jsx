import { useState } from "react";
import { useDialog } from "./Dialog";
import { financialClientId } from "../finance-options";
import { money, PAYMENT_METHODS } from "../payment-utils";
import { createPaymentRecord } from "../payment-service";
import { localDate } from "../records";

export default function InvoiceQuickPayment({ invoice, targetStatus, onClose, onSaved }) {
  useDialog(onClose);
  const balanceCents = Math.round(Number(invoice.balanceDue ?? invoice.total ?? 0) * 100);
  const needsReconciliation = invoice.accountingVersion !== 2 || invoice.reconciliationRequired === true;
  const [amount, setAmount] = useState(targetStatus === "paid" && !needsReconciliation ? (balanceCents / 100).toFixed(2) : "");
  const [paymentDate, setPaymentDate] = useState(localDate());
  const [method, setMethod] = useState("venmo");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [verifiedPaid, setVerifiedPaid] = useState("");
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inputClass = "input-dark min-h-11 w-full rounded-lg px-3 py-2 text-sm";

  async function save(event) {
    event.preventDefault();
    if (saving) return;
    const clientId = financialClientId(invoice);
    const amountCents = Math.round(Number(amount) * 100);
    if (!clientId) return setError("This invoice needs a linked client before a payment can be recorded.");
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return setError("Enter a payment greater than $0.");
    if (!needsReconciliation && (!Number.isSafeInteger(balanceCents) || balanceCents <= 0)) return setError("This invoice has no remaining balance.");
    if (!needsReconciliation && targetStatus === "paid" && amountCents < balanceCents) return setError(`Record at least ${money(balanceCents / 100)} to mark this invoice paid.`);
    if (!needsReconciliation && targetStatus === "partially_paid" && amountCents >= balanceCents) return setError(`Enter less than ${money(balanceCents / 100)} for a partial payment, or choose Paid.`);
    if (needsReconciliation && (!reason.trim() || verifiedPaid === "" || !Number.isFinite(Number(verifiedPaid)) || Number(verifiedPaid) < 0)) {
      return setError("Enter the verified total paid after this payment and explain the correction.");
    }
    if (needsReconciliation && targetStatus === "paid" && Math.round(Number(verifiedPaid) * 100) < Math.round(Number(invoice.total) * 100)) {
      return setError("The verified total paid must cover the invoice total to mark it paid.");
    }
    if (needsReconciliation && targetStatus === "partially_paid" && (Number(verifiedPaid) <= 0 || Number(verifiedPaid) >= Number(invoice.total))) {
      return setError("The verified total paid must be greater than $0 and less than the invoice total for a partial payment.");
    }

    setSaving(true);
    setError("");
    try {
      await createPaymentRecord({
        contactId: clientId,
        invoiceId: invoice.id,
        invoiceExpectedVersion: Number(invoice.version || 0),
        amount: amountCents / 100,
        paymentDate,
        method,
        status: "received",
        reference: reference.trim(),
        notes: notes.trim(),
        ...(needsReconciliation ? {
          invoiceReconciliations: [{
            invoiceId: invoice.id,
            expectedVersion: Number(invoice.version || 0),
            correctedAmountPaid: Number(verifiedPaid),
            reason: reason.trim(),
          }],
        } : {}),
      });
      onSaved(`Payment recorded for ${invoice.invoiceNumber}. Invoice balance and status updated.`);
      onClose();
    } catch (saveError) {
      setError(saveError.message || "Payment could not be recorded.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-start overflow-y-auto bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-labelledby="invoice-payment-title">
      <form onSubmit={save} className="mx-auto w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl">
        <h2 id="invoice-payment-title" className="text-xl font-bold text-slate-800">Record {targetStatus === "paid" ? "final" : "partial"} payment</h2>
        <p className="mt-2 text-sm text-slate-600">{invoice.invoiceNumber} · {invoice.clientName} · {needsReconciliation ? "balance needs verification" : `${money(balanceCents / 100)} remaining`}. Saving a received payment updates the invoice automatically.</p>
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <label className="grid gap-1 text-sm font-medium text-slate-700">Amount received
            <input className={inputClass} type="number" min="0.01" step="0.01" required value={amount} onChange={event => setAmount(event.target.value)} />
          </label>
          <label className="grid gap-1 text-sm font-medium text-slate-700">Payment date
            <input className={inputClass} type="date" required value={paymentDate} onChange={event => setPaymentDate(event.target.value)} />
          </label>
          <label className="grid gap-1 text-sm font-medium text-slate-700">Method
            <select className={inputClass} value={method} onChange={event => setMethod(event.target.value)}>{PAYMENT_METHODS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
          </label>
          <label className="grid gap-1 text-sm font-medium text-slate-700">{method === "stripe" ? "Stripe Checkout Session ID" : "Reference or confirmation"}
            <input className={inputClass} maxLength={200} required={method === "stripe"} value={reference} onChange={event => setReference(event.target.value)} />
          </label>
          <label className="grid gap-1 text-sm font-medium text-slate-700 sm:col-span-2">Notes
            <textarea className={inputClass} maxLength={2000} value={notes} onChange={event => setNotes(event.target.value)} />
          </label>
          {needsReconciliation && <>
            <p className="text-sm text-amber-800 sm:col-span-2">This older invoice needs a verified balance correction. Check the total paid against your records before saving.</p>
            <label className="grid gap-1 text-sm font-medium text-slate-700">Verified total paid after this payment
              <input className={inputClass} type="number" min="0" step="0.01" required value={verifiedPaid} onChange={event => setVerifiedPaid(event.target.value)} />
            </label>
            <label className="grid gap-1 text-sm font-medium text-slate-700">Correction reason
              <input className={inputClass} required maxLength={1000} value={reason} onChange={event => setReason(event.target.value)} />
            </label>
          </>}
        </div>
        {error && <p className="mt-4 text-sm text-red-700" role="alert">{error}</p>}
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <button type="button" className="min-h-11 rounded-lg border border-slate-300 px-4" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="submit" className="btn-green min-h-11 rounded-lg px-4" disabled={saving}>{saving ? "Saving…" : "Record payment"}</button>
        </div>
      </form>
    </div>
  );
}
