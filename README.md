# Compass Finance API

Run `npm install`, then `npm run dev` from this directory. The local API listens on `http://127.0.0.1:4000`. Render production uses `0.0.0.0:$PORT`; see [Render deployment](../RENDER.md).

Startup logs identify each required project-database, account, calendar, settings and session step, including a warning if a step takes more than 15 seconds. Existing project metadata and the initialized administrator are checked without taking the global write lock. The API opens its listener after those required checks; optional warehouse-dependent contract/fuel setup then runs before automatic statements. A slow warehouse cannot block sign-in or saved-statement access. Verify `/api/health` from an actual production-mode startup before describing a deployment fix as ready; build success and isolated query timings are insufficient.

Configuration and local setup are documented in [the project README](../README.md). `server/.env.example` lists the supported settings. The fake project database is stored in `data/project-demo.json`; source divisions are read separately through `db/source-divisions.js`, using `MONGO_URL_READ_ONLY` and the explicit `MONGO_READ_ONLY_DATABASE` setting.

Endpoints:

- `GET /api/health` — app name, health and storage mode.
- `GET /api/auth/session` — the current session or `user: null`.
- `GET /api/staff/divisions/:divisionId/profiles/:kind/:recordId/contracts` — profile contract owners, completeness and dated forms; kind is `providers` or `operators`. Optional `on` and authorized `owner` select a date and contract scope.
- Engine/agreement version writes accept either `providerId` or an eligible independent `operatorId`. Profile saves preserve the selected style through `terms.profileContract`.
- Statement options include typed `payees`; previews and saves use `payeeType=operator` for independent operators. Grouping providers cannot receive new consolidated drafts.
- `GET /api/staff/divisions/:divisionId/calculation-engine/fuel-prices?benchmark=EMM_EPMR_PTE_SCA_DPG&from=2026-11-16&to=2026-11-29` — staff-only published EIA observations for the selected weeks. Only allowlisted benchmarks and a maximum one-year date range are accepted.
- `POST /api/auth/login` — username, password, and `staff` or `provider` role.
- `POST /api/auth/logout` — destroys the session.
- `GET /api/portal/:role` — requires a signed-in account with that role.
- `GET /api/staff/divisions` — staff-only, projected source divisions reused from the project-owned hourly sync, naturally sorted by code. Returns a refresh timestamp. Source failures produce a generic 503 without driver details or credentials.
- `GET /api/staff/pay-cycles?year=2026` — staff-only shared calendar; automatically generates and persists missing cycles in the project database. Omitting the year uses the current America/New_York calendar year. All divisions use the same records.
- `GET /api/staff/pay-cycles/source` — staff-only access to the original 2026 source PDF.

The shared rule is in `domain/pay-cycles.js`. Source PDF dates are independently recorded in `test/fixtures/vendor-payment-schedule-2026.json` with a SHA-256 fingerprint. Rule generation never connects to the source MongoDB database.

Run `npm test` for the storage and authentication integration tests. Tests use isolated temporary data and never load the real `.env` file.

## Contracting API

Staff routes under `/api/staff/divisions/:divisionId/contracting` expose the canonical payee setup queue, `/templates` (GET and raw PDF POST, 10 MB limit), `/templates/:id/review` (POST), template PDFs, `/contracts` (POST), contract details, document PDFs, withdrawal and document countersigning. Template reviews append versions. The JSON limit for contracting/signing is 2 MB; existing APIs retain their prior limit.

`/api/contract-sign/:token` and its document PDF/sign routes are private bearer-link views, with no staff/session requirement and no other profile or warehouse data. The client route is `/contract-sign/:token`. Signatures require explicit consent, the current contract version and the correct document order. Staff endpoints retain session authentication, division checks and cross-site write rejection.

`server/contracting` adapts the provided app's PDF parsing, field validation and stamping code. Bundled document hashes are allowlisted in `bundled-documents.json`; the reference app is not a runtime dependency. New agreement templates get scoped finance definitions; schedule assignments pin their matching agreement ID. All mutations, completion snapshots and profile revisions share the serialized project write queue. Test with fake adapters and temporary project stores only.

## Accounts and settings

`/api/staff/users` manages accounts with `users.manage`; `/api/staff/settings` manages the signing-video policy with `settings.manage`. Updates require a current version. Staff have explicit feature permissions and all-division or selected-division scope. The protected bootstrap administrator retains full access. Account changes revoke older sessions.

`POST /api/staff/divisions/:divisionId/providers/:providerId/account` resolves a unique Orion provider ID from read-only canonical source links, creating or linking a project-owned login. `GET /api/provider/profile` returns only that account's verified linked profiles; it does not expose staff drafts. Missing or ambiguous Orion identities block account creation.

New accounts and administrative password resets use hashed `12345678` with a mandatory password-change gate. `POST /api/auth/change-password` replaces it and regenerates the session; later self-service changes require the current password. Existing accounts and contracts remain intact. Video settings persist in the project database; old client environment values migrate only once at startup.

## Lease deductions

Statements read projected Orion bronze lease history through the read-only SQL facade. Provider lift-lease totals and independent-operator lease amounts are separate weekly charges. Exact source IDs, canonical division membership and source operating locations resolve ownership. Full covered weeks are deducted automatically; missing/conflicting records, multi-service allocations and partial weeks have specific review reasons. No vehicle-count multiplier or duplicate group/individual deduction is applied. Saved statements retain their original evidence and totals.

Standard statement targets read published scheduled revenue hours and dated deployment baselines from the existing warehouse, including assigned duties without trip uploads. Exact dated Orion operator assignments fill provider attribution where needed. Independent operators receive their own duty targets. Duplicates, extra/off duties and current-roster substitutions are excluded; genuine gaps identify the affected date and duty. TUI remains clipped to scheduled login/logout windows, and Uber continues to use its separate weekly supply commitments. Saved statement versions retain their original calculations.

## Source sync and responsiveness

Production saves consumed Mongo/Orion projected source records in `MONGO_URL_PROJECT_DATABASE` only. The source credentials remain read-only. Query manifests reference immutable content-addressed record versions: unchanged records are reused; changed/new records append versions; a complete manifest is published atomically. Failures retain the last complete feed. No source connection can create collections, indexes or records.

Sync runs hourly while the API is running and catches up at startup. `GET /api/staff/source-sync` reports status; `POST` starts a coalesced refresh and immediately returns 202. Both require `settings.manage`. Settings shows last success, failures and Sync now. Queries populate on first use, then read the saved copy. Explicit statement refresh/review/release rechecks source inputs and persists changes before calculation. Historical statements retain their original values.

Account mutations use scoped project transactions so they do not load PDFs or statement bodies. A single worker handles CPU-heavy snapshots and calculations; the HTTP loop remains available for account requests. Settings > Users > Edit account supports adding/removing division access, with immediate session revocation.

Render must remain running for uninterrupted hourly sync and background statements. Free instances may sleep; use an always-on service plan when continuous scheduling is required.

## Memory budget

Statement queues read only the selected division/cycle. Opening a VDP fetches its immutable ID, while saves and accounting checks read the recipient's version stream under the project transaction lock. The first queue read adds compact search/summary metadata to older project records; subsequent refreshes use that metadata. Saved VDP JSON, hashes, amounts, version order and review/release history remain unchanged. Read-only initialization (`initialize: false`) never populates metadata. This avoids downloading every division's full statement history inside each MongoDB transaction.

VDP issues describe inputs needed for reported service or actual financial records. Unworked roster/schedule entries do not create missing-clock records or blanket weekly-coverage errors. Reported work still requires its applicable rates, mileage and actual clocks; the contracted weekly target remains fixed. Empty cycles are excluded from the actionable queue, while genuine adjustments/lease charges and all historical versions remain available. Queue summary metadata is versioned so older cached summaries pick up this rule without rewriting saved VDPs.

Keep the deployed bookkeeping API lightweight. The source cache retains at most 2 MiB of encoded small reads (128 KiB per result); larger results stay in project MongoDB. Derived reporting keeps at most three histories / 8 MiB of encoded results, enough for the measured 4.7 MiB Division 3 history without reloading it per payee. Oversized results bypass the cache without evicting smaller histories. Trip/adjustment detail is bounded. Encoded size is an eviction budget, not a claim about actual heap usage. Source reads and snapshot/statement jobs have bounded concurrency.

The calculation worker uses transferable BSON buffers, has a 128 MiB old-generation heap budget and is retired when idle or after 20 jobs. It does not import Mongoose or database clients. `npm start` gives the main isolate a 128 MiB old-generation budget and 4 MiB semi-spaces, leaving room for the worker, buffers and native libraries within a 512 MiB service. These heap settings are not total RSS limits; verify sustained live usage after deployment.

`node --max-old-space-size=128 --max-semi-space-size=4 scripts/memory-smoke.js` exercises 36 full histories / 43,200 synthetic rows using the production module graph without connecting to databases. It is also run by the test suite. Stored source records, historical statements and calculations remain complete; eviction only removes disposable RAM copies.
