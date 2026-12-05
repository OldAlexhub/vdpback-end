import sql from 'mssql';

// A separate, SELECT-only facade for the existing SQL warehouse. Credentials,
// tokens and connection pools never leave this module. No source writes.
export function createOrionFinanceSource({ env, fetchImpl = fetch, sqlModule = sql }) {
  const required = ['tenant_ID', 'Application_client_ID', 'Value_ID', 'SQL_endpoint', 'database'];
  return Object.freeze({
    async load({ operatorIds, vehicleIds, period, uberDriverIds = [], divisionCode, vehicleCodes = [], includeLeaseReferences = false, leaseProviderIds = [], leaseOperatorIds = [], includeLeaseCharges = false }) {
      if (required.some((key) => !env[key])) throw new Error('Orion financial records are not configured.');
      let pool;
      try {
        const response = await fetchImpl(`https://login.microsoftonline.com/${env.tenant_ID}/oauth2/v2.0/token`, {
          method: 'POST', signal: AbortSignal.timeout(20000),
          body: new URLSearchParams({ client_id: env.Application_client_ID, client_secret: env.Value_ID, grant_type: 'client_credentials', scope: 'https://database.windows.net/.default' }),
        });
        if (!response.ok) throw new Error();
        const token = await response.json();
        pool = await new sqlModule.ConnectionPool({
          server: env.SQL_endpoint, database: env.database,
          authentication: { type: 'azure-active-directory-access-token', options: { token: token.access_token } },
          options: { encrypt: true, trustServerCertificate: false, readOnlyIntent: true, appName: 'CompassFinance-read-only-adjustments' },
          connectionTimeout: 20000, requestTimeout: 45000, pool: { max: 1, min: 0 },
        }).connect();
        async function read(ids, query) {
          if (!ids.length) return [];
          if (ids.length > 1000) throw new Error();
          const request = pool.request();
          request.input('from', sqlModule.Date, new Date(`${period.from}T00:00:00Z`));
          request.input('to', sqlModule.Date, new Date(`${period.to}T00:00:00Z`));
          request.input('divisionCode', sqlModule.VarChar(128), divisionCode || '');
          request.input('sourceDivision', sqlModule.VarChar(128), { DIV_2: '2 - IL', DIV_3: '3 - TX', DIV_3GL: '3 - TX', DIV_3U: '3 - TX', DIV_5: '5 - CA', DIV_6: '6 - FL', DIV_7: '7 - MI', DIV_8: '8 - OH', DIV_10: '10 - OR', DIV_10U: '10 - OR', DIV_11: '11 - GA', DIV_12: '12 - PA', DIV_13: '13 - ATX', DIV_14: '14 - KTX' }[divisionCode] || '');
          request.input('leaseDivision', sqlModule.VarChar(128), divisionCode === 'DIV_13' ? 'LL - 11' : divisionCode || '');
          const parameters = ids.map((value, index) => { request.input(`id${index}`, sqlModule.VarChar(128), value); return `@id${index}`; }).join(',');
          const rows = (await request.query(query.replaceAll('/*ids*/', parameters))).recordset;
          if (rows.length > 10000) throw new Error();
          return rows;
        }
        // Rank BEFORE filtering date, operator and archive state: a correction
        // that moves or archives a record must supersede its older import.
        // The api view is date-limited and silver currently lags this source.
        const orion = await read(operatorIds, `WITH latest AS (
          SELECT id, [date], operatorId, referenceOperatorId, performanceType, bonusType, bonusAmount,
            fineType, fineAmount, expenseType, expenseAmount, commentText, performanceDetails,
            isArchived, isProcessed, ingestion_date,
            DENSE_RANK() OVER (PARTITION BY id ORDER BY ingestion_date DESC) AS latest_rank
          FROM DWH_LH.orion.bronze_orion_providerperformance
        ) SELECT TOP (10001) id, CONVERT(varchar(10), TRY_CONVERT(date,[date]),23) AS [date],
          operatorId, referenceOperatorId, performanceType, bonusType, bonusAmount, fineType, fineAmount,
          expenseType, expenseAmount, commentText, performanceDetails, isArchived, isProcessed, ingestion_date
          FROM latest WHERE latest_rank=1 AND TRY_CONVERT(date,[date]) BETWEEN @from AND @to
          AND (referenceOperatorId IN (/*ids*/) OR operatorId IN (/*ids*/))`);
        const tolls = await read(vehicleIds, `SELECT TOP (10001) division_id, fleet_id, transaction_number, row_key,
          CONVERT(varchar(10),transaction_date,23) AS [date], driver, debit, description_plaza,
          is_within_start_end_time, fleet_match_status, created_at
          FROM api.vw_tolls_sunpass WHERE transaction_date BETWEEN @from AND @to AND fleet_id IN (/*ids*/)`);
        // Fastrak currently identifies a vehicle, not its driver. Include these
        // as review candidates; do not turn today's vehicle assignment into a charge.
        const fastrak = await read(vehicleIds, `SELECT TOP (10001) division_id, fleet_id, row_key,
          CONVERT(varchar(10),transaction_date,23) AS [date], debit, credit, exit_plaza, created_at
          FROM api.vw_div5_tolls_fastrack WHERE transaction_date BETWEEN @from AND @to AND fleet_id IN (/*ids*/)`);
        // Uber refunds are DRIVER report-period credits, not vehicle toll costs.
        // Table names are a fixed allowlist. Do not mix DIV_3U with ADA/GoLink.
        const uberTollTable = { DIV_2: 'api.vw_brz_div2_tolls', DIV_3U: 'api.vw_brz_div3_tolls', DIV_12: 'api.vw_brz_div12_tolls' }[divisionCode];
        const uberTolls = uberTollTable ? await read(uberDriverIds, `WITH latest AS (
          SELECT driver_uuid, div_id, cycle_id, period_start, period_end, refunds_expenses_refunds_toll, ingested_at, master_loaded_at,
            DENSE_RANK() OVER (PARTITION BY div_id, cycle_id, period_start, period_end, driver_uuid ORDER BY ingested_at DESC, master_loaded_at DESC) AS latest_rank
          FROM ${uberTollTable}
        ) SELECT TOP (10001) driver_uuid, div_id, cycle_id,
          CONVERT(varchar(10),TRY_CONVERT(date,period_start),23) AS period_start,
          CONVERT(varchar(10),TRY_CONVERT(date,period_end),23) AS period_end,
          refunds_expenses_refunds_toll AS amount, ingested_at, master_loaded_at
          FROM latest WHERE latest_rank=1 AND driver_uuid IN (/*ids*/)
          AND TRY_CONVERT(date,period_start) <= @to AND TRY_CONVERT(date,period_end) >= @from`) : [];
        let leaseReferences = [], leaseReferencesAvailable = false;
        if (includeLeaseReferences) {
          try {
            leaseReferences = await read(vehicleCodes, `WITH latest AS (
              SELECT division_id, unit_id, lease_amount, in_date, out_date, is_archived, ingestion_date,
                DENSE_RANK() OVER (PARTITION BY unit_id ORDER BY ingestion_date DESC) AS latest_rank
              FROM orion.silver_orion_fleetlist
            ) SELECT TOP (10001) division_id, unit_id, lease_amount, in_date, out_date, ingestion_date
              FROM latest WHERE latest_rank=1 AND ISNULL(is_archived,0)=0
              AND division_id IN (@divisionCode,@sourceDivision,@leaseDivision)
              AND LEFT(unit_id,CHARINDEX(' ',unit_id+' ')-1) IN (/*ids*/)`);
            leaseReferencesAvailable = true;
          } catch { /* Optional lease references must not discard verified adjustments. */ }
        }
        let leaseCharges = { available: false, providers: [], agreements: [], operators: [] };
        if (includeLeaseCharges) {
          try {
            // These are change-history feeds. Keep the source reporting date and
            // revisions so a later rate or ownership change cannot rewrite a
            // previous week's deduction. The API views have a fixed October
            // window and silver is stale; read the projected bronze history.
            const providers = await read(leaseProviderIds, `SELECT TOP (10001) providerId, divisionId, eligibilities, leaseRate, request_date, ingestion_date
              FROM DWH_LH.orion.bronze_orion_providerslists WHERE providerId IN (/*ids*/)`);
            const agreements = await read(leaseProviderIds, `SELECT TOP (10001) providerId, divisionID, leaseAmount, leaseStartDate, leaseEndDate, liftleaseVehicleCount, request_date, ingestion_date
              FROM DWH_LH.orion.bronze_orion_liftlease WHERE providerId IN (/*ids*/)`);
            const operators = await read(leaseOperatorIds, `SELECT TOP (10001) id, divisionID, providerId, eligibilities, leaseAmount, request_date, ingestion_date
              FROM DWH_LH.orion.bronze_orion_operatorslist WHERE id IN (/*ids*/)`);
            leaseCharges = { available: true, providers, agreements, operators };
          } catch { /* Keep verified adjustments if the separate lease feed fails. */ }
        }
        return { orion, tolls, fastrak, uberTolls, uberTollSourceAvailable: Boolean(uberTollTable), leaseReferences, leaseReferencesAvailable, leaseCharges, readAt: new Date().toISOString() };
      } catch {
        throw new Error('Orion financial records are unavailable. Please try again shortly.');
      } finally { await pool?.close(); }
    },
  });
}
