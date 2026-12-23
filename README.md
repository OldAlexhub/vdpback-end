# Compass Finance API

The standard divisions share bookkeeping, performance, Contracting and VDP APIs. Only Division 13 supports invoicing. Source access is read-only. The dedicated project database owns accounts, current drafts, fixed accounting records and caches. Finance never moves funds.

## Run and verify

Use Node.js 22 or newer. Configure from `.env.example` without overwriting an existing `.env`, then run `npm ci` and `npm run dev`. The local API listens on `127.0.0.1:4000`; production uses `0.0.0.0:$PORT`. `npm start` sets a 192 MiB old-generation heap and 4 MiB semi-spaces. These settings do not limit total RSS.

`npm test` uses fake source adapters and isolated temporary stores; it never loads the real `.env`. The memory smoke checks exercise the production module graph with synthetic data. Health is exposed at `GET /api/health`; `GET /api/auth/session` returns the current session or `user: null`.

Startup logs each required project, account, calendar, settings and session step. The API listener opens before optional warehouse-backed setup and automatic statements so warehouse latency cannot block sign-in or saved statements. The Free service can sleep; retain the user's selected Free plan.

## Module map

| Area | Modules |
| --- | --- |
| Runtime and HTTP | `server.js`, `startup.js`, `runtime-config.js`, `app.js`, `*-routes.js` |
| Enabled divisions | `domain/workspace-scope.js` (non-Uber service in 3, 5, 6, 7, 10 and 13) |
| Project domain operations | `db/project-database.js`, `db/statement-workflow.js`, `db/invoice-store.js` |
| Native Mongo storage | `db/finance-models.js`, `db/mongo-finance-models.js` |
| Connection protection | `db/project-mongo-config.js` (shared source/project separation checks) |
| Current projected cache | `db/current-source-cache.js`, `db/source-codec.js`, `domain/source-sync.js` |
| Read-only sources | `db/source-divisions.js`, `db/source-warehouse.js`, SQL/Orion and Compass facades in `db/source-*.js` |
| Report calculation | `domain/warehouse-service.js`, `domain/warehouse-compute.js`, worker modules |
| Weekly targets and holidays | `domain/compass-weekly-hours.js`, `domain/division13-contract-hours.js`, `domain/contract-hours-amendments.js`, `domain/statement-holidays.js` |
| Toll evidence | `domain/retained-tolls.js`, source finance/adjustment modules |
| Accounts and sessions | `auth/`, scoped project account storage |
| Signing and PDFs | `contracting/`, reviewed document allowlists |
| Migration/maintenance | `db/finance-model-migration.js`, `scripts/`, legacy codecs/adapters described below |

## Data behavior

All project writes use `MONGO_URL_PROJECT_DATABASE`. `MONGO_URL_READ_ONLY` with explicit `MONGO_READ_ONLY_DATABASE` is source-only. SQL uses the single configured `SQL_endpoint`/`SQL_ENDPOINT` with projected, parameterized reads and no old-endpoint fallback. Compass credentials stay server-only. Never run migrations or tests against source connections.

New native storage uses named collections, indexed scope metadata, one current draft per typed payee/division/cycle and transactional replacement of current consumed cache bodies. Released/approved statements, invoices, contract revisions and audits remain fixed. Unchanged results are reused; failed refreshes retain completed results. See [FINANCE_MODELS.md](FINANCE_MODELS.md) for the model inventory, Monday target policy and guarded migration.

`domain/source-sync.js` schedules reconciliation at 18:00 and 00:00 America/New_York. Its minute timer checks the schedule; it does not reread sources every minute. Enabled division feed roots and their shared dependencies govern manual/scheduled reconciliation. Login, screen reads and normal polling reuse stored results. SQL work has its own bounded lane and CPU-heavy calculation uses a worker.

Division 13 financials and staff and provider VDPs read the dated weekly total from Compass Provider Assignments at Monday midnight in the division timezone. Compass already accounts for breaks. The total stays fixed through Sunday. Profile amendments update the signed hours for comparison from their effective Monday. An authorized draft correction applies to one recipient and week. Holiday recalculation uses the saved route weights, preserving worked hours. The manual Pivit sync bridge remains separate.

## Compatibility retained until migration

`mongo-project-state.js` and `source-sync-store.js` are legacy database adapters retained for explicit maintenance and verification. The native runtime no longer imports them merely to use serialization or connection validation. `project-state-codec.js` preserves the old JSON layout for migration; `source-feed-codec.js` preserves old feed manifests. Encoding and identity hashes are unchanged. Old adapter exports remain compatible with existing local review tools.

Do not delete these compatibility modules, local `data/`, reviewed `Documents/` originals, or evidence in `output/` as unused code. An existing legacy project is not automatically migrated at startup. Migration/compaction/cleanup commands are operational tools, not development startup tasks. Their backup, comparison, verification and stop-instance requirements still apply.

## Division 3 and retired divisions

Staff need access to both programs for the shared ADA and GoLink queue. Current warehouse eligibility groups matching Compass providers for display only. Each service keeps its own Schedule A and accounting history.

For Divisions 8 and 11, run `node scripts/retire-division-defaults.js` for a read-only preview. Only the four unchanged, unreferenced default schedules qualify. After review and approval with every Finance process stopped, use `node scripts/retire-division-defaults.js --apply --imports-stopped <reviewed-fingerprint> <new-private-backup-path>`. The script verifies a private library backup and rechecks the original library in the project transaction. It leaves shared directory caches and accounting history intact. Resume only the reviewed build that excludes both divisions.

## Workflow references

The shared calendar (`domain/pay-cycles.js`) supplies biweekly Monday-to-Sunday statement periods and external remittance references. Tests pin the 29 published 2026 rows and continued schedule; no calendar UI or funds execution is needed.

The SignNow editions in the digital forms library include DART provider and owner-operator schedules, both CCCTA / One Seat variants, DDOT provider and extended schedules, and TriMet day and night schedules. Divisions 8 and 11 are excluded from imports, templates and calculations. The master fuel policy is a reference. The supplied schedules do not activate payee rates. Unassigned service stays visible and unpriced. Missing service classifications, unresolved incentive eligibility and missing dated terms remain review items.

Contracting retains initial setup for existing providers, dated revisions and hours amendments, template reviews, signing links and audited signatures. Account/permission changes invalidate old sessions. Division guards apply to direct staff/provider/signing routes, not just navigation. Provider performance does not require statement delivery.

The selected production cutover is a [users-only reset in the same database](USERS_ONLY_RESET.md), replacing the earlier full-history migration. Preserve accounts, clear other existing Finance data, then reread available Division 13 sources using the new build. This is an explicit one-time operation; ordinary runtime retention rules remain in force afterward.

See [product rules](../AGENTS.md), [cleanup notes](CLEANUP.md) and [deployment configuration](../RENDER.md). Code changes stay local until the user reviews and explicitly approves deployment. A successful test/build is not permission to push or deploy.
