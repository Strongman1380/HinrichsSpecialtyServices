import { useEffect, useState } from "react";
import { adminRequest } from "../api";

const endpoint = "/api/invoice-payment-settings";
const field = "w-full rounded-md border border-slate-300 px-3 py-2";
const secondary = "rounded-md border border-slate-300 px-3 py-2 text-sm font-semibold disabled:opacity-40";
const offline = new Set(["stripe", "check", "cash", "wire"]);

async function prepareQr(file) {
  if (!["image/png", "image/jpeg"].includes(file.type) || file.size > 8_000_000) {
    throw new Error("Choose a PNG or JPEG under 8 MB.");
  }
  const source = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const factor = Math.min(1, 400 / Math.max(source.width, source.height));
    canvas.width = Math.max(1, Math.round(source.width * factor));
    canvas.height = Math.max(1, Math.round(source.height * factor));
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const qr = canvas.toDataURL("image/png");
    if (qr.length > 64_022) throw new Error("Crop to the QR code with its white border and upload again.");
    return qr;
  } finally {
    source.close();
  }
}

function Method({ method, position, count, disabled, checkoutConfigured, update, move, error }) {
  const { id, label, enabled, verified, invoice, handle, url, instructions, qr, generateQr } = method;
  const updateDetails = values => update({ ...values, verified: false });
  return (
    <details className="rounded-lg border border-slate-200 bg-white">
      <summary className="cursor-pointer px-4 py-3 font-semibold text-slate-800">
        {label}<span className="ml-2 text-sm font-normal text-slate-600">{enabled ? invoice && verified ? "On invoices" : "Enabled" : "Disabled"}</span>
      </summary>
      <fieldset disabled={disabled} className="space-y-3 border-t border-slate-200 p-4 text-sm">
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <label><input type="checkbox" checked={enabled} onChange={event => update({ enabled: event.target.checked })} /> Enabled</label>
          {id !== "wire" && <label><input type="checkbox" checked={invoice} onChange={event => update({ invoice: event.target.checked })} /> Show on invoices</label>}
          <label><input type="checkbox" checked={verified} onChange={event => update({ verified: event.target.checked })} /> I verified these business payment details</label>
        </div>

        {id === "stripe" && <p className="text-slate-600">{checkoutConfigured ? "Checkout links are generated for each issued invoice." : "Set the CRM checkout origin before enabling Stripe on invoices."}</p>}
        {id === "wire" && <p className="text-slate-600">Share wire instructions directly with the customer.</p>}
        {id === "other" && <label className="block">Method name<input className={field} value={label} maxLength={48} onChange={event => updateDetails({ label: event.target.value })} /></label>}

        {!offline.has(id) && <>
          {id !== "ach" && <label className="block">Customer-facing handle<input className={field} value={handle} maxLength={100} onChange={event => updateDetails({ handle: event.target.value })} /></label>}
          <label className="block">{id === "ach" ? "Hosted bank payment URL" : "Official payment URL"}<input className={field} type="url" value={url} maxLength={500} onChange={event => updateDetails({ url: event.target.value })} /></label>
          {id !== "ach" && <label className="block">Official QR image (PNG or JPEG)
            <input className="mt-1 block max-w-full" type="file" accept="image/png,image/jpeg" onChange={async event => {
              const input = event.currentTarget;
              if (!input.files[0]) return;
              try { updateDetails({ qr: await prepareQr(input.files[0]), generateQr: false }); }
              catch (failure) { error(failure.message || "QR image could not be opened."); }
              finally { input.value = ""; }
            }} />
            <span className="mt-1 block text-slate-600">Crop to the code and keep its white border. Scan it to confirm the recipient.</span>
          </label>}
          {qr ? (
            <div className="flex items-start gap-3">
              <img src={qr} alt={`${label} QR`} className="size-24 object-contain" />
              <button className={secondary} type="button" onClick={() => updateDetails({ qr: "" })}>Remove QR</button>
            </div>
          ) : (
            <label><input type="checkbox" checked={generateQr} disabled={!url} onChange={event => updateDetails({ generateQr: event.target.checked })} /> Generate QR from payment URL</label>
          )}
        </>}

        {id !== "wire" && (
          <label className="block">{id === "check" ? "Payable-to name and mailing address" : "Customer-facing instructions"}
            <textarea className={field} rows={2} maxLength={500} value={instructions} onChange={event => updateDetails({ instructions: event.target.value })} />
          </label>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" className={secondary} disabled={position === 0} onClick={() => move(position, -1)} aria-label={`Move ${label} up`}>Move up</button>
          <button type="button" className={secondary} disabled={position === count - 1} onClick={() => move(position, 1)} aria-label={`Move ${label} down`}>Move down</button>
        </div>
      </fieldset>
    </details>
  );
}

function PaymentPreview({ paymentOptions }) {
  const rows = paymentOptions.methods;
  const ordered = [...rows].sort((a, b) => Number(b.id === "stripe") - Number(a.id === "stripe"));
  return (
    <section aria-label="Invoice payment preview" className="space-y-3 rounded-lg border border-slate-200 bg-white p-4">
      <h3 className="font-semibold">How to Pay</h3>
      {ordered.length ? (
        <ul className="grid gap-4 sm:grid-cols-2">
          {ordered.map(method => (
            <li key={method.id} className="min-w-0 space-y-1 text-sm">
              <strong>{method.label}</strong>
              {method.id === paymentOptions.preferred && <span className="ml-2 text-slate-600">Preferred</span>}
              {method.handle && <p className="break-words">{method.handle}</p>}
              {method.id === "stripe" && <p>Link and QR appear on the issued invoice.</p>}
              {method.url && <p className="break-all text-blue-800">{method.url}</p>}
              {method.instructions && <p className="whitespace-pre-wrap">{method.instructions}</p>}
              {method.qr && <img src={method.qr} className="size-24 object-contain" alt={`${method.label} QR`} />}
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-slate-600">No verified payment methods selected for invoices.</p>}
    </section>
  );
}

export default function InvoicePaymentSettings() {
  const [settings, setSettings] = useState(null);
  const [preview, setPreview] = useState(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);

  async function request(action, payload = {}) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const result = await adminRequest(endpoint, { action, ...payload });
      if (result.settings) setSettings(result.settings);
      if (result.paymentOptions) setPreview(result.paymentOptions);
      if (action === "save") setStatus("Payment methods saved.");
    } catch (failure) {
      setError(failure.message || "Payment settings could not be loaded or saved.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void request("get"); }, []);

  function edit(change) {
    setSettings(current => ({ ...current, ...change(current) }));
    setPreview(null);
    setStatus("");
    setError("");
  }

  function move(position, offset) {
    edit(current => {
      const methods = [...current.methods];
      const destination = position + offset;
      [methods[position], methods[destination]] = [methods[destination], methods[position]];
      return { methods };
    });
  }

  const data = settings && { methods: settings.methods, preferred: settings.preferred };
  return (
    <section className="card-dark space-y-4 rounded-xl p-6" aria-busy={busy}>
      <div>
        <h2 className="font-semibold text-slate-800">Payment Methods</h2>
        <p className="mt-1 text-sm text-slate-600">Use business payment details customers are allowed to see. Record confirmed payments in the ledger.</p>
      </div>
      {error && <p role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-900">{error}</p>}
      {status && <p role="status" className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-900">{status}</p>}
      {settings ? (
        <form className="space-y-4" onSubmit={event => { event.preventDefault(); void request("save", { data, expectedVersion: settings.version }); }}>
          <label className="block text-sm">
            Preferred method
            <select className={field} value={settings.preferred} disabled={busy} onChange={event => {
              const preferred = event.target.value;
              edit(() => ({ preferred }));
            }}>
              <option value="">First available method</option>
              {settings.methods.filter(method => method.id !== "wire").map(method => <option key={method.id} value={method.id}>{method.label}</option>)}
            </select>
            <span className="text-slate-600">Stripe is first when shown on an invoice.</span>
          </label>
          <div className="space-y-2">
            {settings.methods.map((method, position) => (
              <Method key={method.id} method={method} position={position} count={settings.methods.length} disabled={busy}
                checkoutConfigured={settings.checkoutConfigured} move={move} error={setError}
                update={values => edit(current => ({ methods: current.methods.map(row => row.id === method.id ? { ...row, ...values } : row) }))} />
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={busy} className="rounded-md bg-blue-800 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Save payment methods</button>
            <button type="button" className={secondary} disabled={busy} onClick={() => request("preview", { data })}>Preview invoice payment section</button>
          </div>
        </form>
      ) : busy ? <p role="status" className="text-sm">Loading payment methods…</p> :
        <button type="button" className={secondary} onClick={() => request("get")}>Retry loading payment methods</button>}
      {preview && <PaymentPreview paymentOptions={preview} />}
    </section>
  );
}
