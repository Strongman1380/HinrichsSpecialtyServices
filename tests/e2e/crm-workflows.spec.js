import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const requireFunctions = createRequire(require.resolve('../../HSP CRM/functions/package.json'));
const { initializeApp } = requireFunctions('firebase-admin/app');
const { getAuth } = requireFunctions('firebase-admin/auth');
const { getFirestore, FieldValue } = requireFunctions('firebase-admin/firestore');
const { execute: finance } = require('../../HSP CRM/functions/handlers/finance');
const { execute: operations } = require('../../HSP CRM/functions/handlers/operations');
const { execute: invoicePaymentSettings } = require('../../HSP CRM/functions/handlers/invoice-payment-settings');
test.describe.configure({ mode: 'serial' });
test.skip(process.env.VITE_USE_EMULATORS !== 'true', 'Run test:workflows with local Firebase emulators.');
let db, app;
const contactId = 'workflow-client';
const crmPath = path => `${process.env.CRM_WORKFLOW_BASE_PATH ?? '/crm'}${path}`;
test.beforeAll(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST?.startsWith('127.0.0.1:') || !process.env.FIREBASE_AUTH_EMULATOR_HOST?.startsWith('127.0.0.1:')) throw new Error('Local emulators required.');
  app = initializeApp({ projectId: 'demo-hsst' }, 'ui-workflows'); db = getFirestore(app);
  if (!process.env.HSST_EMULATOR_PASSWORD) throw new Error('Use npm run test:workflows to generate isolated test credentials.');
  await getAuth(app).createUser({ uid: 'UJjwxRbDcBTt2zukR9fl3MjkKur2', email: 'bhinrichs1380@gmail.com', emailVerified: true, password: process.env.HSST_EMULATOR_PASSWORD });
  await db.collection('contacts').doc(contactId).set({ firstName: 'Workflow', lastName: 'Client', email: 'workflow@example.test', status: 'client', archivedAt: null, createdAt: FieldValue.serverTimestamp(), version: 0 });
});
test.beforeEach(async ({ page }) => {
  await page.route('https://**/*', route => route.abort());
  for (const [endpoint, handler] of [['finance', finance], ['operations', operations]]) {
    await page.route(`**/api/${endpoint}`, async route => {
      try { const result = await handler(db, { uid: 'UJjwxRbDcBTt2zukR9fl3MjkKur2' }, route.request().postDataJSON()); await route.fulfill({ status: 200, json: result }); }
      catch (error) { await route.fulfill({ status: error.status || 500, json: { error: error.message } }); }
    });
  }
  await page.route('**/api/summary', route => route.fulfill({ json: { integrations: { campaignSending: false }, stats: { activeClients: 1, unreconciled: 0, outstanding: 0, monthPaid: 0 }, tasks: [], overdue: [], followups: [], capacity: [], recentPayments: [] } }));
  await page.goto(crmPath('/login'));
  await page.getByLabel('Email Address', { exact: true }).fill('bhinrichs1380@gmail.com');
  await page.getByLabel('Password', { exact: true }).fill(process.env.HSST_EMULATOR_PASSWORD);
  await page.getByRole('button', { name: 'Access Dashboard' }).click();
  await expect(page.getByRole('heading', { name: 'Today’s workspace' })).toBeVisible();
});
test('creates an invoice and payment, archives and restores both, and reconciles an archived-invoice reversal', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto(crmPath('/invoices'));
  await page.getByRole('button', { name: 'New invoice', exact: true }).click();
  await page.getByLabel('CRM client').selectOption(contactId);
  await page.getByLabel('Add service').selectOption({ label: 'Website Care/Build - $150.00' });
  await page.getByRole('button', { name: /Save|Create invoice/ }).last().click();
  await expect(page.getByText('Invoice created.', { exact: true })).toBeVisible();
  const invoice = (await db.collection('invoices').where('contactId', '==', contactId).get()).docs[0];
  expect(invoice.data().total).toBe(150);
  await page.goto(crmPath('/payments'));
  await page.getByRole('button', { name: 'Log payment', exact: true }).click();
  await page.getByRole('combobox', { name: 'Client required', exact: true }).selectOption(contactId);
  await page.getByRole('combobox', { name: 'Invoice (optional)', exact: true }).selectOption(invoice.id);
  await page.getByLabel('Amount', { exact: true }).fill('200');
  await page.getByRole('button', { name: 'Save payment', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect.poll(async () => (await invoice.ref.get()).data().creditAmount).toBe(50);
  page.once('dialog', dialog => dialog.accept('Archive regression'));
  await page.getByRole('button', { name: 'Archive payment from Workflow Client', exact: true }).click();
  await page.getByText('Show archived payments', { exact: false }).click();
  await expect(page.getByRole('button', { name: 'Restore payment from Workflow Client', exact: true })).toBeVisible();
  expect((await invoice.ref.get()).data().amountPaid).toBe(200);
  const payment = (await db.collection('payments').where('invoiceId', '==', invoice.id).get()).docs[0];
  page.once('dialog', dialog => dialog.accept('Restore regression'));
  await page.getByRole('button', { name: 'Restore payment from Workflow Client', exact: true }).click();
  await expect.poll(async () => (await payment.ref.get()).data().archivedAt).toBeNull();
  expect((await invoice.ref.get()).data()).toMatchObject({ amountPaid: 200, creditAmount: 50 });

  // Create the negative adjustment that previously made a reversal impossible.
  await page.goto(crmPath('/invoices'));
  await page.getByRole('button', { name: `Edit ${invoice.data().invoiceNumber}`, exact: true }).click();
  let editor = page.getByRole('dialog');
  await editor.getByRole('checkbox', { name: 'Apply a verified balance correction' }).check();
  await editor.getByLabel('Amount paid correction', { exact: true }).fill('50');
  await editor.getByLabel('Correction reason', { exact: true }).fill('Verified receipt includes a duplicate adjustment');
  await editor.getByRole('button', { name: 'Save invoice', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await invoice.ref.get()).data()).toMatchObject({ amountPaid: 50, adjustmentCents: -15000 });
  page.once('dialog', dialog => dialog.accept('Archive invoice regression'));
  await page.getByRole('button', { name: `Archive ${invoice.data().invoiceNumber}`, exact: true }).click();
  await page.getByRole('button', { name: 'Show archived invoices', exact: true }).click();
  await expect(page.getByRole('button', { name: `Restore ${invoice.data().invoiceNumber}`, exact: true })).toBeVisible();
  expect((await invoice.ref.get()).data()).toMatchObject({ amountPaid: 50, balanceDue: 100 });

  await page.goto(crmPath('/payments'));
  await page.getByRole('button', { name: 'Edit payment from Workflow Client', exact: true }).click();
  editor = page.getByRole('dialog');
  await expect(editor.getByRole('combobox', { name: 'Invoice (optional)', exact: true })).toHaveValue(invoice.id);
  await editor.getByRole('combobox', { name: 'Status', exact: true }).selectOption('reversed');
  await editor.getByRole('button', { name: 'Save payment', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('negative balance adjustment');
  expect((await payment.ref.get()).data().status).toBe('received');
  expect((await invoice.ref.get()).data()).toMatchObject({ amountPaid: 50, adjustmentCents: -15000 });
  await editor.getByRole('checkbox', { name: 'Reconcile this invoice with the payment correction' }).check();
  await editor.getByLabel('Verified amount paid after this change').fill('0');
  await editor.getByLabel('Reconciliation reason', { exact: true }).fill('Returned receipt; remove the overlapping adjustment');
  await editor.getByRole('button', { name: 'Save payment', exact: true }).click();
  await expect(editor).toHaveCount(0);
  expect((await payment.ref.get()).data()).toMatchObject({ status: 'reversed', invoiceId: invoice.id });
  expect((await invoice.ref.get()).data()).toMatchObject({ amountPaid: 0, balanceDue: 150, adjustmentCents: 0 });

  await page.goto(crmPath('/invoices'));
  await page.getByRole('button', { name: 'Show archived invoices', exact: true }).click();
  page.once('dialog', dialog => dialog.accept('Restore invoice regression'));
  await page.getByRole('button', { name: `Restore ${invoice.data().invoiceNumber}`, exact: true }).click();
  await expect.poll(async () => (await invoice.ref.get()).data().archivedAt).toBeNull();
  expect((await invoice.ref.get()).data()).toMatchObject({ amountPaid: 0, balanceDue: 150, invoiceNumber: invoice.data().invoiceNumber });
  const actions = (await db.collection('activity').where('contactId', '==', contactId).get()).docs.map(doc => doc.data().action);
  expect(actions).toEqual(expect.arrayContaining(['payment.archive', 'payment.restore', 'invoice.archive', 'invoice.restore', 'payment.reverse', 'invoice.reconcile']));
});
test('updates invoice status from the list and records payments without opening the invoice editor', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto(crmPath('/invoices'));

  async function createInvoice() {
    const before = new Set((await db.collection('invoices').get()).docs.map(snapshot => snapshot.id));
    await page.getByRole('button', { name: 'New invoice', exact: true }).click();
    await page.getByLabel('CRM client').selectOption(contactId);
    await page.getByLabel('Add service').selectOption({ label: 'Website Care/Build - $150.00' });
    await page.getByRole('button', { name: /Save|Create invoice/ }).last().click();
    await expect(page.getByText('Invoice created.', { exact: true })).toBeVisible();
    return (await db.collection('invoices').get()).docs.find(snapshot => !before.has(snapshot.id));
  }

  const paidInvoice = await createInvoice();
  expect(paidInvoice).toBeTruthy();
  const paidStatus = page.getByRole('combobox', { name: `Status for ${paidInvoice.data().invoiceNumber}` });
  await paidStatus.selectOption('sent');
  await expect(paidStatus).toHaveValue('sent');
  await paidStatus.selectOption('paid');
  const finalPayment = page.getByRole('dialog', { name: 'Record final payment' });
  await expect(finalPayment).toBeVisible();
  await finalPayment.getByRole('button', { name: 'Cancel' }).click();
  await expect(paidStatus).toHaveValue('sent');
  expect((await db.collection('payments').where('invoiceId', '==', paidInvoice.id).get()).size).toBe(0);
  await paidStatus.selectOption('paid');
  await expect(finalPayment.getByLabel('Amount received')).toHaveValue('150.00');
  await finalPayment.getByLabel('Method').selectOption('zelle');
  await finalPayment.getByLabel('Reference or confirmation').fill('Direct invoice dropdown payment');
  await finalPayment.getByRole('button', { name: 'Record payment' }).click();
  await expect(finalPayment).toHaveCount(0);
  await expect(paidStatus).toHaveValue('paid');
  await expect.poll(async () => (await paidInvoice.ref.get()).data().balanceDue).toBe(0);
  const linked = await db.collection('payments').where('invoiceId', '==', paidInvoice.id).get();
  expect(linked.size).toBe(1);
  expect(linked.docs[0].data()).toMatchObject({ amount: 150, method: 'zelle', status: 'received' });

  const partialInvoice = await createInvoice();
  expect(partialInvoice).toBeTruthy();
  const partialStatus = page.getByRole('combobox', { name: `Status for ${partialInvoice.data().invoiceNumber}` });
  await partialStatus.selectOption('partially_paid');
  const partialPayment = page.getByRole('dialog', { name: 'Record partial payment' });
  await partialPayment.getByLabel('Amount received').fill('50');
  await partialPayment.getByRole('button', { name: 'Record payment' }).click();
  await expect(partialPayment).toHaveCount(0);
  await expect(partialStatus).toHaveValue('partially_paid');
  await expect.poll(async () => (await partialInvoice.ref.get()).data().balanceDue).toBe(100);

  const changedInvoice = await createInvoice();
  await page.getByRole('combobox', { name: `Status for ${changedInvoice.data().invoiceNumber}` }).selectOption('paid');
  const stalePayment = page.getByRole('dialog', { name: 'Record final payment' });
  await changedInvoice.ref.update({ version: FieldValue.increment(1) });
  await stalePayment.getByRole('button', { name: 'Record payment' }).click();
  await expect(stalePayment.getByRole('alert')).toContainText('record changed');
  expect((await db.collection('payments').where('invoiceId', '==', changedInvoice.id).get()).size).toBe(0);
});

test('manages anniversary hours, tasks, and persistent drafts', async ({ page }) => {
  await page.goto(crmPath(`/clients/${contactId}`));
  await page.getByLabel('Original service start date').fill('2026-01-31');
  await page.getByRole('button', { name: 'Save anniversary' }).click();
  await expect(page.getByText('Saved.', { exact: true })).toBeVisible();
  await page.getByLabel('Task', { exact: true }).fill('Update service page');
  await page.getByRole('button', { name: 'Add task', exact: true }).click();
  await expect(page.getByText('Update service page', { exact: true })).toBeVisible();
  await page.getByLabel('Work date', { exact: true }).fill('2026-02-28');
  await page.getByLabel('Minutes', { exact: true }).fill('60');
  await page.getByLabel('Work performed').fill('Page improvements');
  await page.getByRole('button', { name: 'Log time', exact: true }).click();
  await expect(page.getByText('Page improvements', { exact: true })).toBeVisible();
  await page.goto(crmPath('/email'));
  await page.getByRole('button', { name: 'New draft' }).click();
  await page.getByLabel('Subject', { exact: true }).fill('Saved campaign draft');
  await page.getByLabel('Message', { exact: true }).fill('Not sent during testing.');
  await page.getByRole('button', { name: 'Save draft', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Saved campaign draft' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send campaign', exact: true })).toBeDisabled();
});
test('supports mobile keyboard navigation, dialog dismissal, and logout', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  const drawer = page.getByRole('dialog', { name: 'Navigation', exact: true });
  await expect(drawer).toBeVisible();
  await page.keyboard.press('Shift+Tab');
  await expect(drawer.getByRole('button', { name: 'Sign out' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open navigation', exact: true })).toBeFocused();
  await page.goto(crmPath('/invoices'));
  await page.getByRole('button', { name: 'New invoice', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
  await drawer.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Access Dashboard' })).toBeVisible();
});

test('previews verified invoice payment methods and reloads saved settings', async ({ page }) => {
  await page.route('**/api/invoice-payment-settings', async route => {
    try {
      const result = await invoicePaymentSettings(db, { uid: app.name }, route.request().postDataJSON(), 'https://billing.example.test');
      await route.fulfill({ json: result });
    } catch (error) {
      await route.fulfill({ status: error.status || 500, json: { error: error.message } });
    }
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(crmPath('/settings'));
  await expect(page.getByRole('heading', { name: 'Payment Methods' })).toBeVisible();
  await page.locator('summary').filter({ hasText: 'Pay online' }).click();
  const stripe = page.locator('details').filter({ hasText: 'Pay online' });
  await stripe.getByLabel('Enabled', { exact: true }).check();
  await page.getByRole('button', { name: 'Preview invoice payment section' }).click();
  await expect(page.getByRole('alert')).toHaveText('Verify Pay online before showing it on invoices.');
  await stripe.getByLabel('I verified these business payment details').check();

  await page.locator('summary').filter({ hasText: 'Venmo' }).click();
  const venmo = page.locator('details').filter({ hasText: 'Venmo' });
  await venmo.getByLabel('Enabled', { exact: true }).check();
  await venmo.getByLabel('Customer-facing handle').fill('@ExampleBusiness');
  await venmo.getByLabel('Official payment URL').fill('https://venmo.com/u/ExampleBusiness');
  await venmo.getByLabel('Generate QR from payment URL').check();
  await venmo.getByLabel('I verified these business payment details').check();

  await page.getByRole('button', { name: 'Preview invoice payment section' }).click();
  const preview = page.getByRole('region', { name: 'Invoice payment preview' });
  await expect(preview.getByRole('listitem')).toHaveCount(2);
  await expect(preview.getByRole('listitem').first()).toContainText('Pay online');
  await expect(preview.getByRole('img', { name: 'Venmo QR' })).toBeVisible();
  await page.getByRole('button', { name: 'Save payment methods' }).click();
  await expect(page.getByText('Payment methods saved.')).toBeVisible();
  await page.reload();
  await page.locator('summary').filter({ hasText: 'Venmo' }).click();
  await expect(venmo.getByLabel('Customer-facing handle')).toHaveValue('@ExampleBusiness');
  await expect(venmo.getByLabel('I verified these business payment details')).toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
test('creates an itemized local support invoice with discount and comments', async ({ page }) => {
  await page.goto(crmPath('/invoices'));
  await page.getByRole('button', { name: 'New invoice', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('CRM client').selectOption(contactId);
  const services = editor.getByLabel('Add service');
  await services.selectOption({ label: 'Printer troubleshooting, wireless pairing and computer connectivity - $50.00' });
  await services.selectOption({ label: 'Document troubleshooting and submission assistance - $25.00' });
  await services.selectOption({ label: 'Mobile app setup, photo uploads and instruction - $50.00' });
  await editor.getByLabel('Rate', { exact: true }).first().fill('45');
  await expect(editor).toContainText('$120.00');
  await editor.getByLabel('Rate', { exact: true }).first().fill('50');
  await editor.getByRole('button', { name: 'Add custom item' }).click();
  await editor.getByLabel('Description', { exact: true }).last().fill('Custom support');
  await editor.getByLabel('Rate', { exact: true }).last().fill('0');
  await editor.getByLabel('Courtesy discount ($)').fill('126');
  await editor.getByRole('button', { name: 'Save invoice', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('Discount cannot exceed subtotal.');
  await editor.getByLabel('Courtesy discount ($)').fill('50');
  await editor.getByLabel('Comments, notes and terms').fill('Example work completed.');
  await expect(editor).toContainText('$125.00');
  await expect(editor).toContainText('$75.00');
  await editor.screenshot({ path: '/tmp/hsst-invoice-editor-review.png' });
  await editor.getByRole('button', { name: 'Save invoice', exact: true }).click();
  await expect(editor).toHaveCount(0);
  const records = await db.collection('invoices').where('contactId', '==', contactId).get();
  const record = records.docs.find(doc => doc.data().notes === 'Example work completed.');
  const invoice = record?.data();
  expect(invoice).toMatchObject({ subtotal: 125, discount: 50, total: 75, balanceDue: 75, notes: 'Example work completed.' });
  expect(invoice.items).toHaveLength(4);

});
test('rejects invalid rates, tax, and hourly time before saving', async ({ page }) => {
  await page.goto(crmPath('/invoices'));
  await page.getByRole('button', { name: 'New invoice', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabel('CRM client').selectOption(contactId);
  await editor.getByLabel('Add service').selectOption({ label: 'Printer troubleshooting, wireless pairing and computer connectivity - $50.00' });
  const rate = editor.getByLabel('Rate', { exact: true });
  await rate.evaluate(input => input.removeAttribute('min'));
  await rate.fill('-5');
  await editor.getByRole('button', { name: 'Save invoice', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('Each rate must be a valid amount');
  await rate.fill('50');
  const tax = editor.getByLabel('Tax percent');
  await tax.evaluate(input => input.removeAttribute('min'));
  await tax.fill('-1');
  await editor.getByRole('button', { name: 'Save invoice', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('Tax must be between 0 and 100 percent.');
  await tax.fill('0');
  await editor.getByLabel('Add service').selectOption({ label: 'Grant Writing - $30.00/hr' });
  await editor.getByLabel('Hours').fill('0');
  const minutes = editor.getByLabel('Minutes');
  await minutes.evaluate(input => input.removeAttribute('max'));
  await minutes.fill('60');
  await editor.getByRole('button', { name: 'Save invoice', exact: true }).click();
  await expect(editor.getByRole('alert')).toContainText('Check hourly time');
});
test.afterAll(async () => { await db?.terminate(); await app?.delete(); });

test('dashboard switches views and reorders live queues without moving records', async ({ page }) => {
  const headings = page.locator('.lane-title h2');
  await expect(headings).toHaveText(['Follow-ups due', 'Upcoming work', 'Service hours', 'Billing']);
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await page.getByRole('button', { name: /Move Upcoming work/ }).press('Enter');
  await expect(headings.first()).toHaveText('Upcoming work');
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await page.getByRole('button', { name: /Move Upcoming work/ }).dragTo(headings.nth(1));
  await expect(headings.first()).toHaveText('Follow-ups due');
  await expect(page.getByRole('region', { name: 'Recent payments' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Overdue invoices' })).toBeVisible();
});

test('shares the mobile invoice PDF with embedded payment QR and leaves status alone', async ({ page }) => {
  const { toDataURL } = requireFunctions('qrcode');
  const url = 'https://venmo.com/u/example';
  await db.collection('invoices').doc('workflow-pdf').set({
    invoiceNumber: 'INV-PDF-TEST', clientName: 'Workflow Client', clientEmail: 'workflow@example.test',
    contactId, accountingVersion: 2, version: 1, status: 'draft', createdAt: FieldValue.serverTimestamp(),
    subtotal: 100, discount: 25, total: 75, balanceDue: 75,
    items: [{ description: 'Web support', qty: 1, rate: 100 }],
    paymentOptions: { preferred: 'venmo', methods: [{ id: 'venmo', label: 'Venmo', url, qr: await toDataURL(url, { width: 300 }) }] },
  });
  let sent = null;
  await page.route('**/api/send-invoice', async route => {
    const body = route.request().postDataJSON();
    if (body.action === 'send') {
      sent = body;
      await route.fulfill({ json: { success: true } });
    } else {
      await route.fulfill({ json: { subject: 'Invoice INV-PDF-TEST from HSST', canSend: true } });
    }
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: ({ files }) => files.length === 1 });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async ({ files: [file], text }) => {
        const raw = await file.text();
        window.sharedInvoice = { text, name: file.name, type: file.type, pdf: raw.startsWith('%PDF-'), image: /\/Subtype \/Image\s*\/Width 300\b/.test(raw), link: raw.includes('https://venmo.com/u/example') };
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(crmPath('/invoices'));
  await page.route('**/api/invoice-payment-settings', route => {
    expect(route.request().postDataJSON()).toMatchObject({ action: 'prepare', id: 'workflow-pdf' });
    return route.fulfill({ json: { success: true } });
  });
  await page.getByRole('button', { name: 'Print INV-PDF-TEST', exact: true }).click();
  const print = page.getByRole('dialog', { name: 'Print invoice PDF' });
  const href = await print.getByRole('link', { name: 'Open PDF' }).getAttribute('href');
  const printPdf = await page.evaluate(async url => {
    const response = await fetch(url);
    return { type: response.headers.get('content-type'), body: await response.text() };
  }, href);
  expect(printPdf.type).toBe('application/pdf');
  expect(printPdf.body).toMatch(/\/Subtype \/Image\s*\/Width 300\b/);
  expect(printPdf.body).toContain(url);
  await print.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: /Prepare email.*INV-PDF-TEST/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Email invoice PDF' });
  await expect(dialog).toContainText('workflow@example.test');
  const draft = dialog.getByRole('link', { name: 'Open email draft' });
  await expect(draft).toHaveAttribute('href', /^mailto:workflow@example.test\?/);
  const draftBody = new URL(await draft.getAttribute('href')).searchParams.get('body');
  expect(draftBody).toContain('Hi Workflow Client,');
  expect(draftBody).toContain('I’ve attached invoice INV-PDF-TEST.');
  expect(draftBody).toContain('If you have any questions, just reply to this email.');
  expect(draftBody).toContain('Thanks,\nBrandon\nHinrichs Specialty Services and Technology');
  await dialog.getByRole('button', { name: 'Share PDF' }).click();
  await expect.poll(() => page.evaluate(() => window.sharedInvoice)).toEqual({
    text: draftBody, name: 'Invoice-INV-PDF-TEST.pdf', type: 'application/pdf', pdf: true, image: true, link: true,
  });
  const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download PDF' }).click()]);
  expect(download.suggestedFilename()).toBe('Invoice-INV-PDF-TEST.pdf');
  expect(sent).toBeNull();
  await dialog.getByRole('button', { name: 'Send invoice email' }).click();
  await expect(dialog).toBeHidden();
  expect(sent).toMatchObject({ action: 'send', invoiceId: 'workflow-pdf', version: 1, recipient: 'workflow@example.test' });
  expect(Buffer.from(sent.pdf, 'base64').toString('latin1')).toContain('https://venmo.com/u/example');
  expect((await db.collection('invoices').doc('workflow-pdf').get()).data().status).toBe('draft');
});

test('finds client profiles alphabetically and shows complete client billing', async ({ page }) => {
  await db.collection('contacts').doc('billing-z').set({ firstName: 'Zoe', lastName: 'Billing' });
  await db.collection('contacts').doc('billing-a').set({ firstName: 'Amelia', lastName: 'Billing' });
  await db.collection('invoices').doc('billing-invoice').set({
    invoiceNumber: 'INV-BILLING-TEST', clientName: 'Amelia Billing', clientId: 'billing-a',
    accountingVersion: 2, status: 'partially_paid', total: 100, amountPaid: 35, balanceDue: 65,
  });
  await db.collection('payments').doc('billing-received').set({ contactId: 'billing-a', status: 'received', amount: 35 });
  await db.collection('payments').doc('billing-pending').set({ contactId: 'billing-a', status: 'pending', amount: 20 });
  await page.goto(crmPath('/invoices'));
  await page.getByRole('searchbox', { name: 'Search clients or invoices' }).fill('billing');
  const profiles = page.getByRole('region', { name: 'Find clients and invoices' }).getByRole('list');
  await expect(profiles.getByRole('link')).toHaveText(['Amelia Billing', 'Zoe Billing']);
  await page.getByLabel('Client order').selectOption('za');
  await expect(profiles.getByRole('link')).toHaveText(['Zoe Billing', 'Amelia Billing']);
  await profiles.getByRole('link', { name: 'Amelia Billing' }).click();
  const totals = page.getByRole('region', { name: 'Client billing summary' });
  await expect(totals).toContainText('Payments received$35.00');
  await expect(totals).toContainText('Outstanding balance$65.00');
  await expect(page.getByRole('region', { name: 'Invoices', exact: true })).toContainText('INV-BILLING-TEST');
  await page.getByRole('link', { name: 'Manage this client’s invoices' }).click();
  await expect(page.getByText('INV-BILLING-TEST', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open client profile' })).toHaveAttribute('href', /\/clients\/billing-a$/);
});
