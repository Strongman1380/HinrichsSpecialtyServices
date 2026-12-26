# Hinrichs Specialty Services CRM

React and Vite provide the administrator interface. Firebase Authentication protects access, Firestore stores CRM records, and Firebase Cloud Functions handle the API and finance operations. The production interface is served from the Hostinger website at `/crm/`; Firebase Hosting remains the API origin.

## Local development

Use Node 22. Run `npm ci` and `npm run dev` in this directory. Run `npm ci` in `functions/` before working on backend code. The parent website repository owns the release build and the emulator, unit, and browser test commands.

`npm run build:hostinger` writes the CRM assets to the parent website's `dist/crm/`. The parent website build must run first because it clears `dist/`. Firebase web configuration in `src/firebase-public-config.json` is public client configuration. Keep private environment values out of Git.

## Invoices

The invoice editor supports selectable services, editable rates, custom items, comments, and an optional courtesy discount. It prepares invoice text and HTML for the administrator's mail app. Saving or previewing an invoice does not send email. Existing invoices and payment balances are preserved by backend validation.

Power Apps integration is planned work; it is not part of the deployed CRM workflow.

## Release safety

Direct Firebase deployment commands in this checkout are guarded. The coordinated release must verify production source and configuration, acquire a shared lease, create and test a durable recovery snapshot, deploy only the approved finance function, and publish the reviewed CRM assets under the same lease. Do not use the broad Firebase command or publish the frontend independently.
