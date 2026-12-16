# Division 13 Sync now

**Sync now** rereads published Compass data using the existing `compass_api` and `compass_key` settings. The optional Pivit import bridge can request a new collection before that read. Leave `FINANCE_PIVIT_SYNC_KEY` unset to use the published-data workflow.

To enable the optional import bridge, configure matching server settings on Finance and its existing Compass backend. Deployment requires code review and explicit approval.

| Server | Variable | Value |
| --- | --- | --- |
| Compass backend | `FINANCE_PIVIT_SYNC_KEY` | A new dedicated random secret of at least 32 characters |
| Finance backend | `FINANCE_PIVIT_SYNC_KEY` | The same secret |
| Finance backend | `compass_api` / `COMPASS_API` | The existing Compass performance HTTPS address also supplies the refresh origin |
| Finance backend | `COMPASS_API_URL` | Optional explicit refresh origin override; an invalid override fails closed |

Do not put the secret in the frontend, reuse the Pivit API key, or grant Finance write access to the warehouse. This uses the existing Compass Pivit credentials and importer.

The performance token (`compass_key` / `COMPASS_KEY`) authorizes published-data reads. For new collections, set the dedicated refresh key on both backends. Render reads its own environment settings. Keep secret values in server configuration. An invalid configured key, rejected credential, missing bridge, or failed publication produces a specific warning. Finance still attempts to reread published data if the import request fails.

On a Division 13 VDP, **Sync now** recalculates that payee from refreshed source data. When the import bridge is enabled, it first requests the selected cycle's dates and waits for Compass to publish. The queue's button recalculates the whole cycle. The open VDP remains visible. Changed draft contents invalidate stale review. Released and approved bodies stay fixed. Repeated requests coalesce.

The private Compass routes are `POST /api/integrations/finance/pivit-sync` and `POST /api/integrations/finance/pivit-sync/status`. They require `X-Finance-Sync-Key`; status also requires the signed request ticket. Only Division 13 and up to 14 supported service dates are accepted. Collection still uses Compass's existing worker lease, completeness checks, identity matching and publication transaction. Failed or blocked imports preserve previously published data.

After deployment, open a Division 13 VDP and choose **Sync now**. Verify **Syncing data…** and the completion result. If the import bridge is enabled, **Refreshing Pivit…** appears first. If the data did not change, the saved VDP version should remain the same. Review and release stay separate actions.
