# Division 13 cleanup review — December 15, 2026

This cleanup is local for code review. It does not push, deploy, migrate, delete database records, or change hosting. The division-selection landing page stays in place for future divisions; `domain/workspace-scope.js` continues to enable only `DIV_13`.

## Removed or simplified

- Removed the unreachable client `Statements.js` builder, its polling hook and obsolete screen tests. The active `StatementQueue.js` workflow remains. Moved seven still-relevant shared document tests into `StatementDocument.test.js`.
- Removed the unreachable standalone Payment schedule component, its styles/test fixture/tests, and the unused `UberContractReference.js` component. The server calendar and shared statement/contract calculations remain.
- Removed Create React App logos/favicon, the no-op `reportWebVitals()` call, its helper and the unused `web-vitals` dependency. Kept Compass/Transit branding. Removed 47 CSS selectors used only by retired screens.
- Split portal/signing/document entry screens and staff settings/workspace sections into on-demand client chunks. Loading/error boundaries keep section navigation usable and offer reload recovery. The asset-list contract badge no longer imports the full profile editor.
- Separated shared project connection validation into `db/project-mongo-config.js`, legacy state serialization into `db/project-state-codec.js`, and legacy feed encoding into `db/source-feed-codec.js`. Pure source hashing/encoding lives in `db/source-codec.js`. Current runtime imports no longer pull in legacy Mongo adapters just for these helpers. Values, hashes and migration checks are unchanged.
- Replaced outdated root/server/client README instructions with the current Division 13 workflow, storage boundaries, module ownership and reconciliation schedule.

Automatic approval review rejected removal of empty scaffold folders with “blocked by policy.” Those empty folders were left in place; no database cleanup was attempted.

## Intentionally retained

| Area | Why it stays |
| --- | --- |
| Division-selection page and generic division layout | Explicitly requested for later division-by-division expansion |
| Shared calendar | Supplies every statement's cycle, submission date and external remittance reference |
| Initial provider profile setup, contracting and signing | Existing-provider population and dated terms remain required |
| Division 13 invoicing | Still an authorized bookkeeping feature; invoice history is immutable |
| Generic statement renderers, Uber calculations and source readers | Existing saved bodies, compatibility, shared code and later divisions; retention does not enable paused ingestion/routes |
| Legacy Mongo adapters and compatibility exports | Required for explicit maintenance, old-layout verification and local review tools until migration is approved |
| Native model migration and guarded cleanup scripts | An operational cutover is still required; startup must not silently convert or drop old collections |
| `server/data/`, `Documents/`, `output/` and investigation artifacts | Local project data, reviewed original templates, migration previews, toll evidence and audit work are not disposable source code |

Do not re-enable divisions by changing only a client menu. Review `workspace-scope.js`, canonical source links, weekly target policy, source feed dependencies, direct-route authorization, calculation rules and saved-body compatibility together. Follow existing backup/verification requirements for any later database cleanup. Historical masters and dated Contracting amendments are still needed even though current drafts and disposable source caches no longer accumulate versions.

## Validation

- Server: all 381 tests passed, including source/project protection, legacy/native codecs, guarded migration, current-cache storage, weekly targets, holidays, tolls and division restrictions.
- Client: 158 retained/new tests verified across 27 suites. The full run had one synchronous division-opening assertion fail after introducing on-demand loading; its eight-test suite then passed with the assertion awaiting the screen. Seven document tests remain covered after removing the obsolete builder suite. Two new boundary tests cover loading and failure recovery.
- Production client build compiled successfully. Gzip entry JavaScript decreased from **135.03 kB to 75.20 kB** (about 44%); entry CSS decreased from **18.82 kB to 4.30 kB**. Remaining screen code loads when used. This measures initial bundle size, not live API latency or the Free service's idle wake-up time.
- Local import audit found no missing modules and no unused client runtime modules. The server entry graph excludes the two intentionally retained legacy adapters; the calculation worker remains loaded through its explicit Worker URL.
- Logs: `../tmp/cleanup-server-tests.log`, `../tmp/cleanup-client-tests.log`, `../tmp/cleanup-client-retest.log`, `../tmp/cleanup-client-build.log`. The build emits the existing toolchain's `fs.F_OK` deprecation warning; no build or lint error occurred. The queue test suite also logs React `act()` warnings without failing.

See [FINANCE_MODELS.md](FINANCE_MODELS.md) for pending storage migration and Monday contracted-hours review, and [product rules](../AGENTS.md) for retained calculation/audit requirements. Cleanup is not evidence that the reported Ellen/CBJ toll difference has reconciled.
