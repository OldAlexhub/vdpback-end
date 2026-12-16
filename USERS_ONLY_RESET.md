# Users-only reset in the same project database

The user selected a clean restart of Finance storage. Keep the existing project database and transition only its users into `compass_finance_users`. Clear all other recognized Finance collections. The new build initializes its configuration/calendar and rereads Division 13 from the existing read-only Compass and warehouse sources.

This replaces the full-history migration plan. It does not create another database, copy old statements, or retain old source-cache versions. After the reset, normal protections for new statements, contracts and audit history still apply. Nothing is automatically deleted on application startup.

## What rereading can restore

Available source operations, canonical provider/operator/vehicle relationships, toll transactions, Orion financial/lease records and Compass master history can be imported again. Missing source history stays missing. A partial historical toll feed does not become complete simply because its cache was cleared.

Finance-only contract amendments, manually entered terms, holiday selections, reviews, approvals, questions and saved statements/invoices are deliberately cleared in this one-time reset. They cannot be recovered through warehouse ingestion. Provider account links are preserved, but access still depends on the canonical source identities and enabled Division 13 scope.

## Prepared and verified

On December 15, a read-only preview found **4 accounts (3 staff, 1 provider)**. An exact private export was written, flushed and read back successfully. It preserves IDs, password hashes, permissions, scopes, provider links, account/auth versions and password-change flags. No credentials are printed in previews or logs. Old sessions are not retained, so users sign in again with their existing credentials.

The preview found these collections to clear:

| Collection | Documents at preview |
| --- | ---: |
| `compass_finance_sessions` | 5 |
| `compass_finance_source_feeds` | 1,887 |
| `compass_finance_source_records` | 276,267 |
| `compass_finance_source_sync` | 1 |
| `compass_finance_state` | 1,637 |

Preview/export location: `../output/finance-users-reset/accounts-RqmcaK/`. `users.dpapi` is encrypted with Windows CurrentUser DPAPI and was decrypted/verified byte-for-byte; its plaintext predecessor was removed. Restore/decrypt it under the same Windows account on this machine. This protection does not rely on the workspace filesystem supporting ACLs. On non-Windows systems the script uses a private directory and a mode-0600 `users.json`. The public preview contains counts and fingerprints only. The project database has **not** been reset or written by this preview.

## Run the reset

Preview and durably export users, without database writes:

```powershell
node scripts/reset-finance-users.js
```

The script uses only the validated `MONGO_URL_PROJECT_DATABASE` connection and refuses source/system databases, unknown collections/views, conflicting accounts or missing active staff access. It never connects to or writes through the source database URL. It retains all account fields exactly rather than recreating accounts or passwords.

After code review, stop every Finance API/import instance and keep the old build stopped. Generate a fresh preview if account data or collection counts have changed. Apply the reviewed fingerprint:

```powershell
node scripts/reset-finance-users.js --apply --imports-stopped --discard-non-user-data --expected-fingerprint <preview-fingerprint>
```

Apply verifies the account export again, inserts/verifies native users before clearing other collections, creates an incomplete-reset marker, clears only recognized Finance collections, verifies accounts and the remaining collection inventory, then activates the new native layout. An interrupted clear retains accounts and a marker that blocks the new runtime from starting. Keep the backend stopped on any error and inspect the private export/current collections before retrying. Do not start the old build afterward: it uses the discarded legacy storage.

Production deployment remains subject to the user's explicit approval. Start only the reviewed native-model build; its central allowlist is still `DIV_13`. The Free plan and division-selection page remain unchanged. Do not add this destructive command to Render's start/build command or automatic deployments.

## Tests

`node --test test/finance-users-reset.test.js` uses a fake project Mongo adapter. It verifies password compatibility, exact access/link preservation, removal of non-user data, required stop/discard flags, durable backup verification, stale-account detection, unknown-collection rejection, conflicting native accounts, and safe failure during collection removal. No test writes to source or production databases.

All **386 server tests passed** after adding the reset. The revised Windows export command also verified an encrypted account backup end to end in read-only preview mode.

## Production cutover outcome

The approved reset completed on December 15 Eastern time. The apply run verified all four accounts before clearing the five legacy collections. Its encrypted backup and result are in `../output/finance-users-reset/accounts-V20nja/`. The database now uses `collections-v2`. Render deployed `e9090a3`, and `/api/health` returned 200 with `current_results` retention. A live staff sign-in and session check passed. The staff division directory returned only `DIV_13`. A temporary database validator blocked legacy startup while Render switched builds, and a subsequent database check confirmed the legacy collections were absent.

The first Division 13 sync completed at 7:51 p.m. Eastern with zero source or statement errors. The Nov. 30–Dec. 13 run processed all 12 recipients and returned five visible rows in the staff VDP queue.
