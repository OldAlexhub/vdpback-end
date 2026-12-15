# Holiday calculation performance

Local changes prepared December 15, 2026. Deployment requires the user's code review and explicit approval.

Previously, Holiday calculation used the general statement preview path for each provider. It repeatedly resolved the division directory, calculation catalog/revisions, adjustment identities and full cycle calculation inputs. Missing synchronized queries could initiate live SQL/API reads. An unrelated in-flight snapshot could also delay the run. The UI could display `0 / 0` without identifying preparation or queueing.

Holiday runs now prepare one selected-cycle context. The canonical snapshot, identity links and large calculation inputs are reused across that run, then released. Provider and independent-operator payees with reported service in the selected cycle are recalculated, including incomplete service with actual clocks. Each uses its own dated contracted target and route windows. Recipients without cycle service are skipped. The existing calculation engine still determines amounts and reduces only required holiday hours; worked hours, trips and core revenue remain unchanged.

The source-sync stored-only scope reads completed project feeds without joining upstream work, starting imports or falling back to live sources. Missing/corrupt feeds, including failures caught by optional-input handlers, reject the calculation before its draft can be saved. The prior draft remains stored and the response asks for an explicit Sync now before retrying. Required fuel benchmarks now also pass through the project sync rather than an untracked network read; a benchmark not previously synchronized needs Sync now once.

The queue distinguishes waiting, loading stored cycle data and the current recipient. Completion reports actual updated/unchanged counts, holiday reductions and pending holiday inputs. Reopening a running holiday calculation preserves that progress and prevents duplicate submissions. Existing holiday revision checks, accounting review invalidation, serialized saves and fixed released/approved bodies are retained.

## Code

- `statement-routes.js`: one holiday context per cycle; stored-only validation before each save.
- `domain/warehouse-service.js`: prepared cycle and shared successful reads; bypass live snapshot waits for stored-only requests.
- `domain/source-sync.js`: stored-only scope with failures propagated even when optional handlers catch them.
- `../client/src/StatementQueue.js`: progress and duplicate-submit protection after reopening.

## Verification

- 355 backend tests passed, including blocked live reads, missing stored inputs, independent-operator holiday targets, warehouse transition sections and preservation of prior drafts/releases.
- 165 frontend tests passed; production frontend build compiled.
- Local fixture benchmark: shared calculation-input and identity reads fall from 12 each to one each for 12 providers.
- `../output/holiday-performance.json` records timing and repeated-cycle memory measurements using fake adapters and the real bounded calculation worker. These are controlled local results, not production latency measurements.
- No deployment, source import, live database mutation or hosting-plan change was performed.
