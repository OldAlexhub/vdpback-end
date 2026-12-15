# Enable Division 13 Sync now

Keep these changes local until the user has reviewed the code and explicitly approved deployment. Activation then requires the matching Compass backend bridge from `D:/bigstar/BigStar Mega Project - Automation/server` and this Finance backend.

Configure these server environment variables:

| Server | Variable | Value |
| --- | --- | --- |
| Compass backend | `FINANCE_PIVIT_SYNC_KEY` | A new dedicated random secret of at least 32 characters |
| Finance backend | `FINANCE_PIVIT_SYNC_KEY` | The same secret |
| Finance backend | `compass_api` / `COMPASS_API` | The existing Compass performance HTTPS address also supplies the refresh origin |
| Finance backend | `COMPASS_API_URL` | Optional explicit refresh origin override; an invalid override fails closed |

Do not put the secret in the frontend, reuse the Pivit API key, or grant Finance write access to the warehouse. This uses the existing Compass Pivit credentials and importer.

The read-only performance token (`compass_key` / `COMPASS_KEY`) does not authorize an import. The dedicated refresh key must be provisioned on **both** backends; local `.env` changes do not configure Render. Never copy secret values into this document or a commit. Missing address/key, rejected credentials, a missing bridge and failed publication produce distinct messages. A failed import reports that the published-data refresh will be attempted; it does not claim that the subsequent warehouse read succeeded.

On a Division 13 VDP, **Sync now** requests the selected cycle's dates, waits for Compass publication, reads the refreshed warehouse data, and recalculates that payee. The queue's button recalculates the whole cycle. The open VDP remains visible. The single stored draft updates and invalidates stale review when its content changes; released/approved bodies stay fixed. Repeated requests coalesce; an automatic calculation cannot swallow a forced refresh.

The private Compass routes are `POST /api/integrations/finance/pivit-sync` and `POST /api/integrations/finance/pivit-sync/status`. They require `X-Finance-Sync-Key`; status also requires the signed request ticket. Only Division 13 and up to 14 supported service dates are accepted. Collection still uses Compass's existing worker lease, completeness checks, identity matching and publication transaction. Failed or blocked imports preserve previously published data.

After deployment, open a Division 13 VDP and choose **Sync now**. Verify **Refreshing Pivit…**, followed by **Syncing data…**, then the completion result. If the data did not change, the saved VDP version should remain the same. If collection fails, its result must be shown while published warehouse data still refreshes. Review and release stay separate actions.
