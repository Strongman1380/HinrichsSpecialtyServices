import { useDialog } from "../components/Dialog";
import { useEffect, useMemo, useState } from "react";
import { doc, getDoc, getDocFromServer } from "firebase/firestore";
import { Link, useSearchParams } from "react-router-dom";
import { useRecords } from "../records";
import { Check, Copy, Edit2, Eye, FileText, Loader2, Mail, Plus, Printer, ShieldOff, Trash2, X } from "lucide-react";
import { auth, db, isFirebaseConfigured } from "../firebase";
import { adminRequest, apiUrl } from "../api";
import NotConfigured from "../components/NotConfigured";
import InvoiceQuickPayment from "../components/InvoiceQuickPayment";
import { money } from "../payment-utils";
import { createInvoiceRecord, archiveInvoiceRecord, updateInvoiceRecord } from "../invoice-service";
import { financialClientId, financialClientOptions, financialRecord } from "../finance-options";
import Dialog from "../components/Dialog";
import { invoiceEmailDraft, invoiceEmailText } from "../../functions/shared/invoice-payment-output.mjs";
import { invoiceDocument, itemAmount } from "../invoice-document";
import { invoiceTotals } from "../invoice-calculations";

const SERVICES = [
  { name: "Website Care/Build", rate: 150 },
  { name: "Social Media", rate: 50 },
  { name: "Monthly Website Care", rate: 150 },
  { name: "Grant Writing", rate: 30, isHourly: true },
  { name: "Hourly work beyond monthly cost (basic, preapproved)", rate: 30, isHourly: true },
  { name: "Hourly work beyond monthly cost (standard, preapproved)", rate: 45, isHourly: true },
  { name: "Hourly work beyond monthly cost (advanced, preapproved)", rate: 65, isHourly: true },
  { name: "Virtual assistant - approved scope", rate: 30, isHourly: true },
  { name: "Printer troubleshooting, wireless pairing and computer connectivity", rate: 50 },
  { name: "Wi-Fi and device connectivity support", rate: null },
  { name: "Document troubleshooting and submission assistance", rate: 25 },
  { name: "Mobile app setup, photo uploads and instruction", rate: 50 },
  { name: "One-on-one technology instruction", rate: null },
];

const STATUSES = [
  ["draft", "Draft"],
  ["sent", "Sent"],
  ["partially_paid", "Partially paid"],
  ["paid", "Paid"],
  ["overdue", "Overdue"],
];

function newInvoice(number) {
  const issue = new Date();
  const due = new Date(issue);
  due.setDate(due.getDate() + 14);
  return {
    invoiceNumber: number,
    contactId: "",
    clientName: "",
    clientEmail: "",
    issueDate: issue.toISOString().slice(0, 10),
    dueDate: due.toISOString().slice(0, 10),
    status: "draft",
    items: [],
    taxPct: 0,
    discount: 0,
    amountPaid: 0,
    notes: "",
  };
}

function InvoiceModal({ invoice, number, contacts, onClose, onSaved }) {
  useDialog(onClose);
  const [form, setForm] = useState(invoice ? {
    ...newInvoice(invoice.invoiceNumber || number),
    ...invoice,
    contactId: invoice.contactId || invoice.clientId || "",
    items: invoice.items?.map((item) => ({ ...item })) || [],
  } : newInvoice(number));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [correctionEnabled, setCorrectionEnabled] = useState(false);
  const [retainedContact, setRetainedContact] = useState(null);
  const knownContacts = retainedContact && !contacts.some(contact => contact.id === retainedContact.id) ? [...contacts, retainedContact] : contacts;
  const availableContacts = financialClientOptions(knownContacts, invoice);
  const calculated = invoiceTotals(form.items, form.taxPct, form.discount);
  const input = "input-dark w-full rounded-lg px-3 py-2.5 text-sm";

  useEffect(() => {
    const contactId = financialClientId(invoice);
    if (!contactId) return;
    let active = true;
    getDoc(doc(db, "contacts", contactId)).then(snapshot => {
      if (active && snapshot.exists()) setRetainedContact({ ...snapshot.data(), id: snapshot.id });
    }).catch(() => { if (active) setError("The existing client could not load. Its link will be retained unless you choose another client."); });
    return () => { active = false; };
  }, [invoice]);

  function set(name, value) { setForm((current) => ({ ...current, [name]: value })); }
  function chooseContact(contactId) {
    const contact = availableContacts.find((entry) => entry.id === contactId);
    setForm((current) => ({
      ...current,
      contactId,
      clientName: [contact?.firstName, contact?.lastName].filter(Boolean).join(" ") || contact?.company || "",
      clientEmail: contact?.email || "",
    }));
  }
  function updateItem(index, field, value) {
    setForm((current) => ({ ...current, items: current.items.map((item, itemIndex) => itemIndex === index ? { ...item, [field]: value } : item) }));
  }
  function addService(event) {
    if (event.target.value === "") return;
    const service = SERVICES[Number(event.target.value)];
    if (!service) return;
    setForm((current) => ({ ...current, items: [...current.items, { description: service.name, rate: service.rate ?? "", qty: 1, isHourly: Boolean(service.isHourly), hours: service.isHourly ? 1 : 0, minutes: 0 }] }));
    event.target.value = "";
  }
  async function save(event) {
    event.preventDefault();
    if ((form.clientEmail || "").trim().length > 180) return setError("Client email exceeds 180 characters.");
    if (!form.clientName.trim()) return setError("Choose or enter a client.");
    if (!Number.isFinite(Number(form.taxPct)) || Number(form.taxPct) < 0 || Number(form.taxPct) > 100) return setError("Tax must be between 0 and 100 percent.");
    if (form.items.some(item => item.rate === "" || !Number.isFinite(Number(item.rate)) || Number(item.rate) < 0 || Number(item.rate) > 1e9)) return setError("Each rate must be a valid amount of zero or more.");
    if (form.items.some(item => {
      const hours = Number(item.hours || 0), minutes = Number(item.minutes || 0);
      return !Number.isInteger(hours) || hours < 0 || hours > 100000 || !Number.isInteger(minutes) || minutes < 0 || minutes > 59 || (item.isHourly && hours * 60 + minutes <= 0);
    })) return setError("Check hourly time: whole hours and 0–59 minutes are required.");
    if (!Number.isFinite(Number(form.discount)) || Number(form.discount) < 0 || Number(form.discount) > calculated.subtotal) return setError("Discount cannot exceed subtotal.");
    if (form.items.some(item => String(item.description ?? "").trim().length > 1000)) return setError("Item descriptions must be 1,000 characters or fewer.");
    if (form.items.some(item => !(Number(item.qty ?? 1) > 0 && Number(item.qty ?? 1) <= 100000))) return setError("Quantity must be greater than zero and no more than 100,000.");
    if (!form.items.length || calculated.total <= 0) return setError("Add at least one billable item.");
    if (correctionEnabled && (!form.correctionReason?.trim() || form.amountPaid === "" || !Number.isFinite(Number(form.amountPaid)) || Number(form.amountPaid) < 0)) return setError("Enter the verified paid amount and a correction reason.");
    setSaving(true);
    try {
      const correction = correctionEnabled ? { correctedAmountPaid: Number(form.amountPaid), correctionReason: form.correctionReason } : {};
      const data = {
        invoiceNumber: form.invoiceNumber.trim(),
        contactId: form.contactId || "",
        clientName: form.clientName.trim().slice(0, 200),
        clientEmail: (form.clientEmail || "").trim().slice(0, 320),
        issueDate: form.issueDate,
        dueDate: form.dueDate,
        status: form.status,
        items: form.items.map((item) => ({
          description: String(item.description || "").trim(),
          rate: Number(item.rate),
          qty: Number(item.qty ?? 1),
          isHourly: Boolean(item.isHourly),
          hours: Number(item.hours || 0),
          minutes: Number(item.minutes || 0),
        })),
        taxPct: Number(form.taxPct || 0),
        ...calculated,
        ...correction,
        notes: String(form.notes || "").trim().slice(0, 4000),
      };
      if (invoice?.id) await updateInvoiceRecord(invoice.id, data, invoice.version || 0);
      else await createInvoiceRecord(data);
      onSaved(invoice?.id ? "Invoice updated." : "Invoice created.");
      onClose();
    } catch (saveError) {
      setError(saveError.message || "Invoice could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-labelledby="invoice-editor-title">
      <form onSubmit={save} className="my-6 w-full max-w-4xl rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4"><h2 id="invoice-editor-title" className="text-lg font-bold text-slate-800">{invoice ? "Edit invoice" : "New invoice"}</h2><button type="button" onClick={onClose} className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-500 hover:bg-slate-100" aria-label="Close"><X size={18} /></button></div>
        <div className="grid gap-4 p-6 sm:grid-cols-2 lg:grid-cols-4">
          <label className="grid gap-1.5 text-sm font-medium text-slate-700 sm:col-span-2">CRM client<select className={input} value={form.contactId || ""} onChange={(event) => chooseContact(event.target.value)}><option value="">Enter manually</option>{availableContacts.map((contact) => <option key={contact.id} value={contact.id}>{[contact.firstName, contact.lastName].filter(Boolean).join(" ") || contact.company}{contact.archivedAt ? " (archived, existing client)" : contact.retainedOnly ? " (existing client, not loaded)" : ""}</option>)}</select></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Invoice number<input className={input} value={form.invoiceNumber} onChange={(event) => set("invoiceNumber", event.target.value)} readOnly={Boolean(invoice)} maxLength={80} placeholder="Assigned when saved" /></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Status<select className={input} value={form.status} onChange={(event) => set("status", event.target.value)}>{STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700 sm:col-span-2">Client name<input className={input} value={form.clientName} onChange={(event) => set("clientName", event.target.value)} required /></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700 sm:col-span-2">Client email<input type="email" className={input} value={form.clientEmail || ""} onChange={(event) => set("clientEmail", event.target.value)} /></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Issue date<input type="date" className={input} value={form.issueDate} onChange={(event) => set("issueDate", event.target.value)} required /></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Due date<input type="date" className={input} value={form.dueDate} onChange={(event) => set("dueDate", event.target.value)} required /></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Tax percent<input type="number" min="0" step="0.01" className={input} value={form.taxPct} onChange={(event) => set("taxPct", event.target.value)} /></label>
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Courtesy discount ($)<input type="number" min="0" step="0.01" className={input} value={form.discount ?? 0} onChange={(event) => set("discount", event.target.value)} /></label>
          <label className="flex items-start gap-2 text-sm font-medium text-slate-700 sm:col-span-2"><input type="checkbox" checked={correctionEnabled} onChange={event => setCorrectionEnabled(event.target.checked)} />Apply a verified balance correction</label>
          <div className="grid gap-1.5 text-sm font-medium text-slate-700"><label htmlFor="invoice-paid-correction">Amount paid correction</label><input id="invoice-paid-correction" type="number" min="0" step="0.01" className={input} value={form.amountPaid ?? 0} disabled={!correctionEnabled} required={correctionEnabled} onChange={(event) => set("amountPaid", event.target.value)} aria-describedby="amount-paid-help" /><span id="amount-paid-help" className="text-xs font-normal text-slate-400">Enable a correction and document the verified total. Regular edits preserve current payments.</span></div>
          {correctionEnabled && <label className="grid gap-1.5 text-sm font-medium text-slate-700 sm:col-span-2">Correction reason<input className={input} required value={form.correctionReason || ""} onChange={event => set("correctionReason", event.target.value)} maxLength={1000} /></label>}
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Add service<select className={input} defaultValue="" onChange={addService}><option value="">Choose service</option>{SERVICES.map((service, index) => <option key={service.name} value={index}>{service.name} - {service.rate == null ? "enter quoted rate" : `${money(service.rate)}${service.isHourly ? "/hr" : ""}`}</option>)}</select></label>
        </div>

        <div className="space-y-3 border-y border-slate-200 bg-slate-50 px-6 py-5">
          {form.items.map((item, index) => <div key={index} className="grid gap-2 rounded-xl border border-slate-200 bg-white p-3 md:grid-cols-[1fr_100px_170px_100px_44px]">
            <label className="grid gap-1 text-xs font-medium text-slate-500">Description<input className={input} value={item.description} onChange={(event) => updateItem(index, "description", event.target.value)} required /></label>
            <label className="grid gap-1 text-xs font-medium text-slate-500">Rate<input type="number" min="0" step="0.01" required className={input} value={item.rate} onChange={(event) => updateItem(index, "rate", event.target.value)} /></label>
            {item.isHourly ? <div className="grid grid-cols-2 gap-2"><label className="grid gap-1 text-xs font-medium text-slate-500">Hours<input type="number" min="0" className={input} value={item.hours || 0} onChange={(event) => updateItem(index, "hours", event.target.value)} /></label><label className="grid gap-1 text-xs font-medium text-slate-500">Minutes<input type="number" min="0" max="59" className={input} value={item.minutes || 0} onChange={(event) => updateItem(index, "minutes", event.target.value)} /></label></div> : <label className="grid gap-1 text-xs font-medium text-slate-500">Quantity<input type="number" required min="0" max="100000" step="any" className={input} value={item.qty ?? 1} onChange={(event) => updateItem(index, "qty", event.target.value)} /></label>}
            <div><p className="mb-2 text-xs font-medium text-slate-500">Amount</p><p className="py-2.5 text-right font-bold text-slate-700">{money(itemAmount(item))}</p></div>
            <button type="button" onClick={() => setForm((current) => ({ ...current, items: current.items.filter((_, itemIndex) => itemIndex !== index) }))} className="mt-5 grid h-11 w-11 place-items-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label="Remove item"><Trash2 size={16} /></button>
          </div>)}
          <button type="button" onClick={() => setForm((current) => ({ ...current, items: [...current.items, { description: "", rate: 0, qty: 1, isHourly: false }] }))} className="flex min-h-11 items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 text-sm font-medium text-slate-600 hover:bg-slate-100"><Plus size={16} />Add custom item</button>
        </div>

        <div className="grid gap-6 p-6 md:grid-cols-[1fr_300px]">
          <label className="grid gap-1.5 text-sm font-medium text-slate-700">Comments, notes and terms<textarea className={input} rows="4" maxLength={4000} value={form.notes || ""} onChange={(event) => set("notes", event.target.value)} /></label>
          <div className="rounded-xl bg-slate-900 p-5 text-white"><div className="flex justify-between text-sm text-slate-300"><span>Subtotal</span><span>{money(calculated.subtotal)}</span></div>{calculated.discount > 0 && <div className="mt-2 flex justify-between text-sm text-slate-300"><span>Courtesy discount</span><span>{money(-calculated.discount)}</span></div>}{calculated.tax > 0 && <div className="mt-2 flex justify-between text-sm text-slate-300"><span>Tax</span><span>{money(calculated.tax)}</span></div>}<div className="mt-4 flex justify-between border-t border-white/20 pt-4 text-lg font-bold"><span>Total</span><span>{money(calculated.total)}</span></div></div>
          {error && <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 md:col-span-2" role="alert">{error}</p>}
        </div>
        <div className="flex justify-end border-t border-slate-200 px-6 py-4"><button disabled={saving} className="btn-green flex min-h-11 items-center gap-2 rounded-lg px-5 text-sm font-semibold">{saving ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}{saving ? "Saving" : "Save invoice"}</button></div>
      </form>
    </div>
  );
}

const alphabetical = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const clientName = contact => [contact.firstName, contact.lastName].filter(Boolean).join(" ").trim() || contact.company || contact.email || "Unnamed client";

export default function InvoicesPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const clientId = searchParams.get("client") || "";
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("az");
  const clients = useRecords("contacts", undefined, { enabled: isFirebaseConfigured });
  const invoiceRecords = useRecords("invoices", clientId, { enabled: isFirebaseConfigured });
  const { loading } = invoiceRecords;
  const invoices = clientId ? invoiceRecords.records.filter(invoice => financialClientId(invoice) === clientId) : invoiceRecords.records;
  const { records: contacts } = clients;
  const [filter, setFilter] = useState("all");
  const [editing, setEditing] = useState(null);
  const [quickPayment, setQuickPayment] = useState(null);
  const [message, setMessage] = useState("");
  const [preparing, setPreparing] = useState("");
  const [emailAttachment, setEmailAttachment] = useState(null);
  const [sharing, setSharing] = useState(false);
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState(null);
  const [printDocument, setPrintDocument] = useState(null);
  const [outputPending, setOutputPending] = useState("");
  const [deleting, setDeleting] = useState("");
  const [updatingStatus, setUpdatingStatus] = useState("");

  useEffect(() => {
    if (!printDocument) return;
    return () => URL.revokeObjectURL(printDocument.url);
  }, [printDocument]);


  async function remove(invoice) {
    const reason = window.prompt(`${invoice.archivedAt ? "Restore" : "Archive"} invoice ${invoice.invoiceNumber}? Payments and outstanding debt will be preserved.\n\nReason (optional):`, "");
    if (reason === null) return;
    setDeleting(invoice.id);
    setMessage("");
    try {
      await archiveInvoiceRecord(invoice, reason);
      setMessage(invoice.archivedAt ? "Invoice restored." : "Invoice archived. Financial history is preserved.");
    } catch (error) {
      setMessage(error.message || "Invoice could not be deleted.");
    } finally {
      setDeleting("");
    }
  }

  async function changeStatus(invoice, status) {
    setMessage("");
    if (status === invoice.status) return;
    if (invoice.archivedAt) {
      setMessage("Restore this invoice before changing its status or recording a new payment.");
      return;
    }
    if (["paid", "partially_paid"].includes(status)) {
      if (invoice.accountingVersion === 2 && Number(invoice.balanceDue ?? invoice.total) <= 0) {
        setMessage("This invoice already has no balance due. Review its payments before making a correction.");
      } else {
        setQuickPayment({ invoice, targetStatus: status });
      }
      return;
    }
    if (Number(invoice.amountPaid || 0) > 0) {
      setMessage("This invoice has recorded payments. Correct or reverse those payments to change its payment status.");
      return;
    }
    setUpdatingStatus(invoice.id);
    try {
      await updateInvoiceRecord(invoice.id, { ...invoice, status }, invoice.version || 0);
      setMessage(`Invoice ${invoice.invoiceNumber} status updated.`);
    } catch (error) {
      setMessage(error.message || "Invoice status could not be updated.");
    } finally {
      setUpdatingStatus("");
    }
  }

  async function withInvoiceOutput(invoice, work) {
    setMessage("");
    if (invoice.accountingVersion !== 2) {
      setMessage("Reconcile this legacy invoice before preparing a customer copy.");
      return;
    }
    setOutputPending(invoice.id);
    try {
      await work();
    } catch (error) {
      setMessage(error.message || "Invoice could not be prepared.");
    } finally {
      setOutputPending("");
    }
  }

  async function withPaymentOptions(invoice, action) {
    if (action === "prepare") {
      await adminRequest("/api/invoice-payment-settings", { action, id: invoice.id });
      const current = await getDocFromServer(doc(db, "invoices", invoice.id));
      if (!current.exists()) throw new Error("Invoice no longer exists.");
      return financialRecord(current);
    }
    if (invoice.archivedAt || invoice.status === "paid") return invoice;
    const { paymentOptions } = await adminRequest("/api/invoice-payment-settings", { action, id: invoice.id });
    return { ...invoice, paymentOptions };
  }

  function previewInvoice(invoice) {
    return withInvoiceOutput(invoice, async () => {
      const current = await withPaymentOptions(invoice, "preview");
      setPreview({ title: `Preview ${invoice.invoiceNumber}`, html: invoiceDocument(current, { preview: true }) });
    });
  }

  function copyInvoice(invoice) {
    return withInvoiceOutput(invoice, async () => {
      // A ClipboardItem promise preserves Safari's user activation across the settings request.
      if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
        const content = withPaymentOptions(invoice, "prepare").then(current =>
          new Blob([invoiceEmailText(current)], { type: "text/plain" })
        );
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": content })]);
      } else {
        const current = await withPaymentOptions(invoice, "prepare");
        await navigator.clipboard.writeText(invoiceEmailText(current));
      }
      setMessage("Invoice email text copied.");
    });
  }

  function printInvoice(invoice) {
    return withInvoiceOutput(invoice, async () => {
      const current = await withPaymentOptions(invoice, "prepare");
      const { invoicePdf } = await import("../invoice-pdf");
      const pdf = await invoicePdf(current);
      const { filename } = invoiceEmailDraft(current);
      setPrintDocument({ filename, url: URL.createObjectURL(pdf) });
    });
  }

  function retireCheckout(invoice) {
    if (!window.confirm(`Close the active Stripe Checkout session for ${invoice.invoiceNumber}? Customers can reopen the invoice payment link while a balance is due.`)) return;
    return withInvoiceOutput(invoice, async () => {
      const result = await adminRequest("/api/invoice-checkout", { action: "retire", id: invoice.id, invoiceId: invoice.id });
      if (result.status === "paid") {
        setMessage(`Stripe received ${money(result.amountCents / 100)}. Record the payment using Stripe Checkout reference ${result.sessionId}.`);
        return;
      }
      setMessage("Active Stripe Checkout session closed.");
    });
  }

  async function prepareEmail(invoice) {
    if (invoice.clientEmail && !/^[a-z0-9._+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(invoice.clientEmail)) {
      setMessage("Check the single recipient address before opening your mail app.");
      return;
    }
    setPreparing(invoice.id);
    setMessage("");
    try {
      const token = await auth.currentUser?.getIdToken();
      const response = await fetch(apiUrl("/api/send-invoice"), { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ invoiceId: invoice.id }) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Invoice email could not be prepared.");
      // Preparation freezes payment options. Use the current invoice to show its discount.
      const snapshot = await getDocFromServer(doc(db, "invoices", invoice.id));
      if (!snapshot.exists()) throw new Error("Invoice no longer exists.");
      const current = financialRecord(snapshot);
      if (current.accountingVersion !== 2 || current.version !== invoice.version || current.clientEmail !== invoice.clientEmail) {
        throw new Error("Invoice changed. Refresh and prepare the email again.");
      }
      const { invoicePdf } = await import("../invoice-pdf");
      const { filename, subject, text: body } = invoiceEmailDraft(current);
      const file = new File([await invoicePdf(current)], filename, { type: "application/pdf" });
      setEmailAttachment({
        file, subject, body, recipient: current.clientEmail || "", canSend: result.canSend,
        invoiceId: current.id, version: current.version, requestId: crypto.randomUUID(),
      });
    } catch (error) {
      setMessage(error.message || "Invoice email could not be prepared.");
    } finally {
      setPreparing("");
    }
  }

  async function sendInvoiceEmail() {
    const { file, recipient, invoiceId, version, requestId } = emailAttachment;
    if (sending || !recipient) return;
    setSending(true);
    setMessage("");
    let submitted = false;
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error("This PDF is over 2 MB. Use Share PDF to email it.");
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error("Sign in again before sending the invoice.");
      submitted = true;
      const response = await fetch(apiUrl("/api/send-invoice"), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ action: "send", invoiceId, version, recipient, requestId, pdf: btoa(binary) }),
        signal: AbortSignal.timeout(30_000),
      });
      const result = await response.json().catch(() => ({}));
      if (response.status >= 500) throw new Error("Sending was not confirmed. Keep this draft open and use Send again. If you close it, check Resend before opening a new draft.");
      submitted = false;
      if (!response.ok || !result.success) throw new Error(result.error || "Invoice could not be sent.");
      setEmailAttachment(null);
      setMessage("Invoice email sent to " + recipient + ".");
    } catch (error) {
      setMessage(submitted ? "Sending was not confirmed. Keep this draft open and use Send again. If you close it, check Resend before opening a new draft." : error.message);
    } finally {
      setSending(false);
    }
  }

  async function shareInvoice() {
    const { file, subject, body } = emailAttachment;
    setMessage("");
    setSharing(true);
    try {
      // Use a fresh tap after the asynchronous PDF preparation.
      await navigator.share({ files: [file], title: subject, text: body });
    } catch (error) {
      if (error.name !== "AbortError") setMessage("Sharing failed. Download the PDF and attach it in your mail app.");
    } finally {
      setSharing(false);
    }
  }

  function downloadInvoiceAttachment() {
    const { file } = emailAttachment;
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  const direction = sort === "az" ? 1 : -1;
  const contactsById = useMemo(() => new Map(contacts.map(contact => [contact.id, contact])), [contacts]);
  const nameForInvoice = invoice => {
    const contact = contactsById.get(financialClientId(invoice));
    return contact ? clientName(contact) : invoice.clientName || "No client";
  };
  const terms = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matches = (...values) => {
    const text = values.filter(Boolean).join(" ").toLocaleLowerCase();
    return terms.every(term => text.includes(term));
  };
  const matchingClients = contacts.filter(contact => matches(clientName(contact), contact.company, contact.email))
    .sort((a, b) => direction * alphabetical.compare(clientName(a), clientName(b)) || a.id.localeCompare(b.id));
  const filtered = invoices.filter(invoice => (filter === "archived" ? invoice.archivedAt : !invoice.archivedAt && (filter === "all" || invoice.status === filter)) &&
    (clientId || matches(nameForInvoice(invoice), invoice.clientName, invoice.clientEmail, invoice.invoiceNumber)))
    .sort((a, b) => direction * alphabetical.compare(nameForInvoice(a), nameForInvoice(b)) || alphabetical.compare(a.invoiceNumber || "", b.invoiceNumber || ""));
  const unreconciled = invoices.some(invoice => invoice.accountingVersion !== 2 || invoice.reconciliationRequired);
  const summary = invoices.reduce((current, invoice) => ({ outstanding: current.outstanding + Number(invoice.balanceDue ?? invoice.total ?? 0), paid: current.paid + Number(invoice.amountPaid || 0) }), { outstanding: 0, paid: 0 });
  const nextNumber = "";

  function invoiceClient(invoice) {
    const id = financialClientId(invoice);
    return id ? <Link className="font-medium text-blue-700 underline" to={"/clients/" + encodeURIComponent(id)}>{nameForInvoice(invoice)}</Link> : nameForInvoice(invoice);
  }

  function actions(invoice, showLabels = false) {
    return <div className="flex flex-wrap justify-end gap-1.5">
      <button onClick={() => prepareEmail(invoice)} disabled={preparing === invoice.id} className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-400 hover:bg-blue-50 hover:text-blue-600" aria-label={`Prepare email for ${invoice.invoiceNumber}`} title="Prepare email">{preparing === invoice.id ? <Loader2 size={16} className="animate-spin" /> : <Mail size={16} />}</button>
      <button onClick={() => previewInvoice(invoice)} disabled={outputPending === invoice.id} className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-500 hover:bg-blue-50 hover:text-blue-600" aria-label={`Preview ${invoice.invoiceNumber}`} title="Preview invoice"><Eye size={16} /></button>
      <button onClick={() => copyInvoice(invoice)} disabled={outputPending === invoice.id} className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-500 hover:bg-blue-50 hover:text-blue-600" aria-label={`Copy email text for ${invoice.invoiceNumber}`} title="Copy email text"><Copy size={16} /></button>
      <button onClick={() => printInvoice(invoice)} disabled={outputPending === invoice.id} className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-700" aria-label={`Print ${invoice.invoiceNumber}`} title="Print or save PDF"><Printer size={16} /></button>
      {invoice.paymentOptions?.methods?.some(method => method.id === "stripe") && !invoice.archivedAt && invoice.status !== "paid" &&
        <button onClick={() => retireCheckout(invoice)} disabled={outputPending === invoice.id} className="grid min-h-11 min-w-11 place-items-center rounded-lg text-slate-500 hover:bg-red-50 hover:text-red-700" aria-label={`Close Stripe Checkout session for ${invoice.invoiceNumber}`} title="Close Stripe Checkout session"><ShieldOff size={16} /></button>}
      {!invoice.archivedAt && (invoice.accountingVersion !== 2 || Number(invoice.balanceDue ?? invoice.total) > 0) && <button onClick={() => setQuickPayment({ invoice, targetStatus: "paid" })} className="min-h-11 rounded-lg border border-emerald-200 bg-emerald-50 px-3 text-sm font-semibold text-emerald-700 hover:bg-emerald-100" aria-label={`Record payment for ${invoice.invoiceNumber}`}>{showLabels ? "Payment" : "$"}</button>}
      <button onClick={() => setEditing(invoice)} className="flex min-h-11 items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 text-sm font-semibold text-blue-700 hover:bg-blue-100" aria-label={`Edit ${invoice.invoiceNumber}`}><Edit2 size={16} />{showLabels && <span>Edit</span>}</button>
      <button onClick={() => remove(invoice)} disabled={deleting === invoice.id} className="flex min-h-11 items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 text-sm font-semibold text-red-700 hover:bg-red-100 disabled:opacity-60" aria-label={`${invoice.archivedAt ? "Restore" : "Archive"} ${invoice.invoiceNumber}`}>{deleting === invoice.id ? <Loader2 size={16} className="animate-spin" /> : <Trash2 size={16} />}{showLabels && <span>{invoice.archivedAt ? "Restore" : "Archive"}</span>}</button>
    </div>;
  }

  if (!isFirebaseConfigured) return <NotConfigured feature="Invoices" />;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4"><div><h1 className="text-2xl font-bold text-slate-800">Invoices</h1><p className="mt-1 text-sm text-slate-500">Create manual-payment invoices and track balances from recorded payments.</p></div><button onClick={() => setEditing({})} className="btn-green flex min-h-11 items-center gap-2 rounded-lg px-4 text-sm font-semibold"><Plus size={16} />New invoice</button></header>
      <p className="text-sm text-slate-600">Totals below cover loaded records. Use the dashboard for reconciled account-wide totals.</p>
      <section className="card-dark space-y-3 rounded-xl p-4" aria-label="Find clients and invoices">
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid min-w-0 flex-1 gap-1">Search clients or invoices
            <input type="search" className="input-dark min-h-11 rounded-lg px-3" value={search} onChange={event => { setSearch(event.target.value); if (clientId) setSearchParams({}); }} placeholder="Name, company, email, or invoice number" />
          </label>
          <label className="grid gap-1">Client order
            <select className="input-dark min-h-11 rounded-lg px-3" value={sort} onChange={event => setSort(event.target.value)}><option value="az">A–Z</option><option value="za">Z–A</option></select>
          </label>
        </div>
        {clientId && <div className="flex flex-wrap gap-4">
          <Link className="text-blue-700 underline" to={"/clients/" + encodeURIComponent(clientId)}>Open client profile</Link>
          <button type="button" className="text-blue-700 underline" onClick={() => { setSearch(""); setSearchParams({}); }}>Show all clients</button>
        </div>}
        <details open={Boolean(search.trim())}>
          <summary className="min-h-11 cursor-pointer py-2 font-semibold">Client profiles</summary>
          {clients.loading ? <p role="status">Loading client profiles…</p> : clients.error ?
            <p role="alert">{clients.error} <button onClick={clients.retry}>Retry</button></p> : matchingClients.length ?
              <ul className="max-h-64 divide-y overflow-y-auto">
                {matchingClients.map(contact => <li key={contact.id}>
                  <Link className="flex min-h-11 items-center gap-2 break-all text-blue-700 underline" to={"/clients/" + encodeURIComponent(contact.id)}>
                    {clientName(contact)}{contact.archivedAt ? " (archived)" : ""}
                  </Link>
                  {contact.email && <p className="pb-2 text-sm text-slate-600">{contact.email}</p>}
                </li>)}
              </ul> : <p>No matching client profiles in the loaded records.</p>}
          {clients.hasMore && <button className="min-h-11 text-blue-700 underline" onClick={clients.loadMore}>Load more clients</button>}
        </details>
      </section>
      <button onClick={() => setFilter(filter === "archived" ? "all" : "archived")}>{filter === "archived" ? "Show active invoices" : "Show archived invoices"}</button>
      {message && <p className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-700" role="status">{message}</p>}
      <div className="grid gap-4 sm:grid-cols-3"><div className="card-dark rounded-xl p-5"><p className="text-sm text-slate-500">Outstanding</p><p className="mt-2 text-2xl font-bold text-orange-600">{unreconciled ? "Review required" : money(summary.outstanding)}</p></div><div className="card-dark rounded-xl p-5"><p className="text-sm text-slate-500">Payments applied</p><p className="mt-2 text-2xl font-bold text-emerald-600">{unreconciled ? "Review required" : money(summary.paid)}</p></div><div className="card-dark rounded-xl p-5"><p className="text-sm text-slate-500">Invoices</p><p className="mt-2 text-2xl font-bold text-slate-800">{invoices.length}</p></div></div>
      <div className="flex flex-wrap gap-2">{[["all", "All"], ...STATUSES].map(([value, label]) => <button key={value} onClick={() => setFilter(value)} className={`min-h-11 rounded-lg border px-4 text-sm font-medium ${filter === value ? "border-blue-300 bg-blue-50 text-blue-700" : "border-slate-200 bg-white text-slate-500 hover:bg-slate-50"}`}>{label}</button>)}</div>
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        {invoiceRecords.error ? <p className="p-4" role="alert">{invoiceRecords.error} <button onClick={invoiceRecords.retry}>Retry invoices</button></p> : loading ? <div className="grid min-h-64 place-items-center"><Loader2 className="animate-spin text-blue-500" /></div> : filtered.length === 0 ? <div className="grid min-h-64 place-items-center gap-2 text-center"><FileText size={40} className="text-slate-200" /><p className="text-sm text-slate-500">No invoices match this filter.</p></div> : <>
          <div className="grid gap-3 p-3 md:hidden">{filtered.map((invoice) => <article key={invoice.id} className="rounded-xl border border-slate-200 p-4 shadow-sm"><div className="flex items-start justify-between gap-3"><div><p className="font-bold text-slate-800">{invoice.invoiceNumber}</p><p className="text-sm text-slate-500">{invoiceClient(invoice)}</p></div><p className="text-right text-sm font-bold text-orange-600">{money(invoice.balanceDue ?? invoice.total)}<span className="block text-xs font-normal text-slate-400">balance</span></p></div><div className="my-4 grid grid-cols-2 gap-3 text-sm"><div><p className="text-xs text-slate-400">Due</p><p className="text-slate-700">{invoice.dueDate || "Not set"}</p></div><div><label className="text-xs text-slate-400" htmlFor={`mobile-status-${invoice.id}`}>Status</label><select id={`mobile-status-${invoice.id}`} className="input-dark mt-1 min-h-11 w-full rounded-lg px-2 text-xs" value={invoice.status || "draft"} disabled={updatingStatus === invoice.id} onChange={(event) => changeStatus(invoice, event.target.value)}>{STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div></div>{actions(invoice, true)}</article>)}</div>
          <div className="hidden overflow-x-auto md:block"><table className="w-full min-w-[980px] text-left text-sm"><thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500"><tr><th className="px-4 py-3">Invoice</th><th className="px-4 py-3">Client</th><th className="px-4 py-3">Due</th><th className="px-4 py-3">Status</th><th className="px-4 py-3 text-right">Total</th><th className="px-4 py-3 text-right">Balance</th><th className="px-4 py-3 text-right">Manage</th></tr></thead><tbody>{filtered.map((invoice) => <tr key={invoice.id} className="border-t border-slate-100"><td className="px-4 py-3 font-semibold text-slate-700">{invoice.invoiceNumber}</td><td className="px-4 py-3 text-slate-700">{invoiceClient(invoice)}</td><td className="px-4 py-3 text-slate-500">{invoice.dueDate}</td><td className="px-4 py-3"><select aria-label={`Status for ${invoice.invoiceNumber}`} className="input-dark min-h-11 rounded-lg px-2 text-xs" value={invoice.status || "draft"} disabled={updatingStatus === invoice.id} onChange={(event) => changeStatus(invoice, event.target.value)}>{STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></td><td className="px-4 py-3 text-right font-semibold text-slate-700">{money(invoice.total)}</td><td className="px-4 py-3 text-right font-bold text-orange-600">{money(invoice.balanceDue ?? invoice.total)}</td><td className="px-4 py-3">{actions(invoice, true)}</td></tr>)}</tbody></table></div>
        </>}
      </section>
      {invoiceRecords.hasMore && <button className="min-h-11 text-blue-700 underline" onClick={invoiceRecords.loadMore}>Load more invoices</button>}
      {printDocument && <Dialog title="Print invoice PDF" onClose={() => setPrintDocument(null)}>
        <div className="mt-4 space-y-3">
          <p>Open the PDF, then use your browser’s print or share menu.</p>
          <div className="flex flex-wrap gap-4">
            <a className="inline-flex min-h-11 items-center underline" href={printDocument.url} target="_blank" rel="noopener">Open PDF</a>
            <a className="inline-flex min-h-11 items-center underline" href={printDocument.url} download={printDocument.filename}>Download PDF</a>
          </div>
        </div>
      </Dialog>}
      {emailAttachment && <Dialog title="Email invoice PDF" onClose={() => { if (!sending) setEmailAttachment(null); }}>
        <div className="mt-4 space-y-3">
          {emailAttachment.recipient && <p>Recipient: {emailAttachment.recipient}</p>}
          <p>Attachment: {emailAttachment.file.name}</p>
          <p>Subject: {emailAttachment.subject}</p>
          <p className="whitespace-pre-line">{emailAttachment.body}</p>
          {emailAttachment.canSend && emailAttachment.recipient && <button type="button" disabled={sending} onClick={sendInvoiceEmail}>{sending ? "Sending…" : "Send invoice email"}</button>}
          {navigator.share && navigator.canShare?.({ files: [emailAttachment.file] }) &&
            <><p>Choose Mail or Gmail, then enter the recipient and confirm the PDF is attached.</p>
            <button type="button" disabled={sharing || sending} onClick={shareInvoice}>Share PDF</button></>}
          <p>For a prefilled draft, download the PDF, open the draft, and attach the downloaded file.</p>
          <div className="flex flex-wrap items-center gap-4">
            <button type="button" onClick={downloadInvoiceAttachment}>Download PDF</button>
            <a className="underline" href={"mailto:" + encodeURIComponent(emailAttachment.recipient).replace("%40", "@") + "?subject=" + encodeURIComponent(emailAttachment.subject) + "&body=" + encodeURIComponent(emailAttachment.body)}>Open email draft</a>
          </div>
          {message && <p role="status">{message}</p>}
        </div>
      </Dialog>}
      {preview && <Dialog title={preview.title} onClose={() => setPreview(null)}>
        <iframe title={preview.title} srcDoc={preview.html} sandbox="" className="mt-4 h-[65vh] w-full rounded-lg border border-slate-200 bg-white" />
      </Dialog>}
      {editing && <InvoiceModal invoice={editing.id ? editing : null} number={nextNumber} contacts={contacts} onClose={() => setEditing(null)} onSaved={setMessage} />}
      {quickPayment && <InvoiceQuickPayment invoice={quickPayment.invoice} targetStatus={quickPayment.targetStatus} onClose={() => setQuickPayment(null)} onSaved={setMessage} />}
    </div>
  );
}
