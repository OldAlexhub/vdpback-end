# Enable Division 13 Sync now

Deploy the matching Compass backend changes from `D:/bigstar/BigStar Mega Project - Automation/server` first, then this Finance backend and its frontend.

Configure these server environment variables:

| Server | Variable | Value |
| --- | --- | --- |
| Compass backend | `FINANCE_PIVIT_SYNC_KEY` | A new dedicated random secret of at least 32 characters |
| Finance backend | `FINANCE_PIVIT_SYNC_KEY` | The same secret |
| Finance backend | `COMPASS_API_URL` | The deployed Compass backend HTTPS origin |

Do not put the secret in the frontend, reuse the Pivit API key, or grant Finance write access to the warehouse. This uses the existing Compass Pivit credentials and importer.

On a Division 13 VDP, **Sync now** requests the selected cycle's dates, waits for Compass publication, reads the refreshed warehouse data, and recalculates that payee. The queue's button recalculates the whole cycle. The open VDP remains visible and saved versions remain unchanged. Repeated requests coalesce; an automatic calculation cannot swallow a forced refresh.

The private Compass routes are `POST /api/integrations/finance/pivit-sync` and `POST /api/integrations/finance/pivit-sync/status`. They require `X-Finance-Sync-Key`; status also requires the signed request ticket. Only Division 13 and up to 14 supported service dates are accepted. Collection still uses Compass's existing worker lease, completeness checks, identity matching and publication transaction. Failed or blocked imports preserve previously published data.

After deployment, open a Division 13 VDP and choose **Sync now**. Verify **Refreshing Pivit…**, followed by **Syncing data…**, then the completion result. If the data did not change, the saved VDP version should remain the same. If collection fails, its result must be shown while published warehouse data still refreshes. Review and release stay separate actions.
