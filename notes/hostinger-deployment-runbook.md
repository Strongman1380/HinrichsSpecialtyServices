# Production release hold and recovery

Production website and CRM frontend are served from Hostinger `public_html`; Firebase `hsp-crm` serves CRM APIs. The legacy GitHub release and rollback workflows are held because their FTPS and broad Firebase commands cannot share the private SSH lease or limit writes to invoice targets. Direct package and Hostinger CLI deployment commands fail closed. A green validation run does not mean production changed.

## Current operator record

The protected release record is outside Git. It pins the finance source generation and configuration, website release manifest, reviewed candidate archive, target-by-target old and new hashes, encrypted off-host webroot snapshot, and backup key stored separately. Do not copy backup contents, keys, or customer data into GitHub logs or this repository.

The 25 December 2026 snapshot was made with GNU tar `--acls --xattrs --numeric-owner`, downloaded through host-key-checked SSH, encrypted with AES-256-GCM, decrypted and hash-checked, and restored into a private server directory. A `rsync -aHAXn --checksum --itemize-changes` comparison found no byte or metadata differences. A private mutation and tar recovery test also passed. Refresh this snapshot under the shared lease immediately before any release.

## Recovery gate

1. Stop writes. Inspect the private production lease and owner marker. Never remove or take over an ambiguous lock. Confirm the active GitHub workflow run and current finance generation.
2. Verify the encrypted off-host archive and separate key from the protected operator record. Decrypt into a private directory, check its pinned SHA-256, transfer it by host-key-checked SSH, and extract it into an isolated private directory with `tar --acls --xattrs --same-permissions -xpf`.
3. Compare isolated restore with the pinned baseline using `rsync -aHAXn --checksum --itemize-changes`. Stop if any byte, ACL, xattr, owner, group, mode, timestamp, hidden file, or empty directory differs.
4. Before public recovery, compare the entire current webroot with the baseline plus recorded owned release operations. Stop if any unrelated path drifted. For each newly added release file, verify its recorded new hash, then remove only that owned file and any empty directory created by the release. Restore the original webroot archive over `public_html` under the same lease, then verify the complete tree and public routes. Retain the archive and lock if any outcome is uncertain.
5. Keep the additive, discount-aware finance backend if invoices could have been saved with discounts. Never reverse Firestore data or relax rules as part of static recovery. Reconcile backend and frontend before editing resumes.

Do not dispatch the legacy rollback workflow as a recovery attempt. Do not run `npm run deploy:firebase`, `npm run deploy:hostinger`, or direct FTPS release commands. Only a separately reviewed scoped process may lift this hold.
