# Finance models and Monday targets — review draft

**Current cutover decision:** the user has replaced the full-history migration below with a users-only reset in the same project database. Use [USERS_ONLY_RESET.md](USERS_ONLY_RESET.md). Preserve accounts; discard other existing Finance data and reread Division 13 from available sources. The full-history migration section below is a historical alternative, not the selected reset procedure.

This change is local and has not been deployed or applied to production. The earlier cleanup was stopped without deleting records. On December 15 at 21:00 UTC, the existing Free-plan Division 13 backend was resumed under the earlier pause-and-resume approval after the user reported the login connection error; its health endpoint returned 200 OK. The existing deployment remains `c5ba7053bd8fa59e02b7be614522d210c5f6e193`, with no new deployment. Stop API/import instances again before an approved migration and regenerate the preview if data changes. The new build refuses to start against unmigrated legacy accounting storage.

## Native project models

Business fields are native MongoDB fields, with stable IDs and small `__finance` metadata. They are no longer encoded as JSON strings in one generic state collection. All names below start with `compass_finance_`.

| Collections | Retention |
| --- | --- |
| `users`, `account_events`, `sessions` | Accounts, account audit and existing expiring sessions |
| `contracts`, `contract_templates`, `contract_revisions` | Agreements and dated terms/amendments, including same-date corrections |
| `statements`, `statement_heads` | One current draft per typed payee/division/cycle; released/approved bodies stay fixed |
| `statement_reviews`, `statement_review_invalidations`, `statement_releases`, `statement_recalls`, `statement_approvals`, `statement_questions` | Accounting/provider workflow audit |
| `toll_evidence`, `holiday_calculations` | Compact transaction evidence and audited holiday selections |
| `invoices`, `invoice_index`, `invoice_heads` | Existing immutable invoice history |
| `settings`, `calculation_library`, `pay_cycles`, `pay_cycle_policy`, `setup_flags` | Current configuration and shared calendar |
| `cache_feeds`, `cache_bodies`, `cache_status` | Current projected query/report result only; compressed bodies replaced atomically |
| `metadata` | Explicit layout marker and transaction revision |

Statement list reads use indexed division/cycle/payee metadata and compact summaries. A scoped write cannot replace another selected stream's record. Changed draft contents invalidate accounting review. The existing draft ID is reused; its update counter does not create another stored body. A release remains a fixed record, and a subsequent correction can have one current draft.

The source cache retains projected inputs needed to reproduce displayed calculations, including unworked master assignments that establish required hours. Failed refreshes retain the last complete result. Identical results do not rewrite bodies. Changed results replace stable chunks within a transaction; surplus chunks are deleted in that transaction. Decoding validates hashes, sizes and bounded decompression. Division 13 eligibility still governs ingestion and reconciliation. Historical master and Contracting evidence needed for dated calculations remains available; replacing a query result does not flatten that history into today's values.

## Compass weekly rule

For each Monday, use the latest master revision whose `effectiveAt` (or `recordedAt` when no effective timestamp exists) is at or before 00:00 in the division's timezone. A source snapshot recorded shortly afterward with an explicit midnight effective time applies at that effective time. Later daily changes wait until the next Monday. Current master values never fill missing historical ownership.

For a provider, take the latest effective `weeklyContractedHours` from Compass Provider Assignments (`GET /api/provider-ownership?division=…`) at the Monday cutoff. Match the exact division and provider ID. The published total already incorporates Compass break rules. Use it unchanged, including changes to paid breaks without a route revision. Keep the dated master for ownership checks and holiday weights. If the feed cannot be checked, retain the previous draft. Independent operators have no individual provider feed and use only their own canonical Compass duties with Compass’s dated route break settings. Group totals are never allocated to operators.

Provider financials and new or recalculated VDPs use these Compass Monday hours as the weekly target. Staff can update signed hours in Profile setup before Compass assigns routes. A complete Monday snapshot with no assignment shows **Awaiting Compass assignment**. Compare a single effective signed value with Compass. A dated amendment replaces the reference starting that Monday, and a draft correction applies only to its recipient and week. The original proof stays in the audit history. A mismatch is a review warning. Missing source history and conflicting ownership remain separate issues. Without an authorized correction for a single draft recipient and week, missing Monday hours leave the target unresolved. Signed rates and incentive terms still apply.

Statements retain the signed, Compass and applied hours, Monday cutoff, revision evidence and any recorded override. Differences appear in the statement and accounting queue for review. Selected holidays reduce the applied target by the dated schedule's daily share without removing worked hours, trips or core earnings. Released and approved statements keep their original calculations.

### Division 13 route amendments

In Contracting → Profile setup, choose **Amend Schedule A routes**, select the effective Monday and load the dated provider schedule. Enter the complete set of contract windows in division time and give a reason or reference. Leave weekly hours blank to retain the existing entry. Entering hours records a dated reference for comparison in the same revision. Refresh affected drafts to see the new calculation.

The provider’s `contract_hours` history tracks hours and windows independently. A route change stays with its Schedule A revision until another route change or a new Schedule A revision takes effect. An hours change lasts until the next hours change. The statement stores the applicable window revision ID separately so a correction can invalidate a stale review even when the target stays the same. The original signature evidence, Compass daily duties, actual clocks and holiday weights remain intact.

Read-only Compass verification on December 15 found these gross master windows for Melinio:

| Monday | Gross hours | Master sequence |
| --- | ---: | ---: |
| November 16, 2026 | 300 | 59 |
| November 23, 2026 | 250 | 106 |
| November 30, 2026 | 250 | 128 |
| December 7, 2026 | 250 | 135 |
| December 14, 2026 | 250 | 145 |

Compass Provider Assignments publishes 242.5 weekly hours for Melinio from November 23. With two of five equal weekdays excluded, the holiday target is 145.5 hours.

## Review and migration

From `server`, preview only:

```powershell
node scripts/migrate-finance-models.js
```

The preview lists exact target IDs/fingerprints and byte counts in `../output/finance-model-review/migration-preview.json`. It consolidates superseded unreleased drafts and preserves compact toll evidence. It preserves every other accounting model and stops on an unknown model or unresolved statement stream.

The December 15 read-only preview completed against 1,637 existing accounting documents. It proposes 1,060 native documents: statement bodies decrease from 1,016 to 453, consolidating 563 superseded draft copies. The new documents total 40,668,806 BSON bytes before indexes; this is a target estimate, not reclaimed production storage. The four accounts, 58 Contracting revisions, released/approved workflow, invoice and remaining audit records are retained. Compact toll evidence grows from 10 to 14 streams as evidence is retained from superseded drafts. No migration or deletion was performed.

Only after code review and explicit migration/deployment approval, with all Finance API/import instances stopped:

```powershell
node scripts/migrate-finance-models.js --apply --imports-stopped --expected-fingerprint <reviewed-sha256>
```

Apply requires the same reviewed source fingerprint through `--expected-fingerprint` (see script usage). It backs up every original accounting document to a restricted local EJSON JSONL file, flushes the backup, copies native records, verifies exact round trips, rechecks the original database, builds indexes, and activates the schema marker last. Existing target data is never overwritten. Preserve the backup securely: it includes account password hashes and accounting information.

Legacy `state` and `source_*` collections remain intact for rollback. Consequently this migration alone does **not** reclaim their database space; temporary storage increases during the copy. Removing those collections requires a separately reviewed, backed-up cleanup after native storage is accepted. Do not drop collections manually. Cache refill is scoped to Division 13; required historical toll evidence is retained in statements/toll evidence before any later cache cleanup.

If a copy or verification fails, keep the backend stopped. Partial native collections are not activated, and a rerun refuses to overwrite them. Inspect the exact preview and backup before recovering; there is no automatic destructive rollback. Before new writes, the old build can still read untouched legacy state. After new native writes, restarting the old build would ignore those writes and requires explicit reconciliation first.

The local demo adapter and its existing project file remain supported. Source database connections remain read-only. The system does not execute payments.
