import sql from 'mssql';
import { createReadOnlySqlConnections } from './source-sql.js';
import { auditTollImports } from './source-toll-audit.js';

// A separate, SELECT-only facade for the existing SQL warehouse. Credentials,
// tokens and connection pools never leave this module. No source writes.
export function createOrionFinanceSource({ env, fetchImpl = fetch, sqlModule = sql }) {
  return Object.freeze({
    async auditTollImports(selection) {
      const catalogs = await this.inspectTollSources();
      const connections = createReadOnlySqlConnections({ env, fetchImpl, sqlModule, appName: 'CompassFinance-read-only-toll-import-audit' });
      try { return await auditTollImports(await connections.get(), sqlModule, catalogs, selection); }
      finally { await connections.close(); }
    },
    // Explicit read-only diagnostics, never part of routine synchronization.
    async inspectTollSources() {
      const connections = createReadOnlySqlConnections({ env, fetchImpl, sqlModule, appName: 'CompassFinance-read-only-toll-catalog' });
      try {
        const pool = await connections.get(), catalogs = [];
        for (const catalog of ['INFORMATION_SCHEMA.COLUMNS', 'DWH_LH.INFORMATION_SCHEMA.COLUMNS']) {
          const request = pool.request();
          const terms = ['toll', 'sunpass', 'fastrak', 'fastrack', 'ntta', 'txtag', 'ezpass', 'ez_pass', 'eztag', 'ez_tag', 'ctrma', 'hctra', 'txdot', 'bancpass', 'platepass', 'bestpass', 'prepass', 'verra', 'viaplus', 'transcore'];
          const filters = terms.map((term, index) => { request.input(`term${index}`, sqlModule.VarChar(32), `%${term}%`); return `TABLE_NAME LIKE @term${index} OR TABLE_SCHEMA LIKE @term${index}`; });
          const rows = (await request.query(`SELECT TOP (4000) TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME,DATA_TYPE FROM ${catalog}
            WHERE (${filters.join(' OR ')} OR COLUMN_NAME LIKE '%toll%' OR COLUMN_NAME LIKE '%plaza%'
              OR COLUMN_NAME IN ('fleet_match_status','is_within_start_end_time','transaction_number','expenseAmount','expense_amount','debit','credit'))
            ORDER BY TABLE_SCHEMA,TABLE_NAME,ORDINAL_POSITION`)).recordset;
          if (rows.length >= 4000) throw new Error('Toll catalog exceeds the diagnostic limit.');
          catalogs.push({ catalog, rows });
        }
        return catalogs;
      } finally { await connections.close(); }
    },
    async load({ operatorIds, vehicleIds, period, uberDriverIds = [], divisionCode, vehicleCodes = [], vehiclePlates = [], includeLeaseReferences = false, leaseProviderIds = [], leaseOperatorIds = [], includeLeaseCharges = false, includeSunpassCoverage = false, retainedTransactionIds = [] }) {
      const connections = createReadOnlySqlConnections({ env, fetchImpl, sqlModule, appName: 'CompassFinance-read-only-adjustments' });
      try {
        let viewCatalog;
        async function hasView(name) {
          if (!viewCatalog) viewCatalog = (async () => {
            const request = (await connections.get()).request();
            request.input('schema', sqlModule.VarChar(32), 'api');
            const names = ['vw_tolls_sunpass', 'vw_div5_tolls_fastrack', 'vw_brz_div2_tolls', 'vw_brz_div3_tolls', 'vw_brz_div12_tolls'];
            const params = names.map((value, index) => { request.input(`view${index}`, sqlModule.VarChar(64), value); return `@view${index}`; });
            const rows = (await request.query(`SELECT TABLE_NAME FROM INFORMATION_SCHEMA.VIEWS
              WHERE TABLE_SCHEMA=@schema AND TABLE_NAME IN (${params.join(',')})`)).recordset;
            return new Set(rows.map(row => row.TABLE_NAME));
          })();
          return (await viewCatalog).has(name);
        }
        async function read(ids, query, aggregate = false) {
          if (!ids.length && !aggregate) return [];
          if (ids.length > 1000) throw new Error();
          const request = (await connections.get()).request();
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
        async function readBatches(ids, query) {
          const unique = [...new Set(ids)], result = new Map();
          for (let offset = 0; offset < unique.length; offset += 500) {
            for (const row of await read(unique.slice(offset, offset + 500), query)) result.set(JSON.stringify(row), row);
            if (result.size > 10000) throw new Error();
          }
          return [...result.values()];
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
        const tollVehicles = await read(vehicleIds, `WITH latest AS (
          SELECT id,plate,tollPass,request_date,ingestion_date,
            DENSE_RANK() OVER (PARTITION BY id,request_date ORDER BY ingestion_date DESC) AS latest_rank
          FROM DWH_LH.orion.bronze_orion_fleetlist
        ) SELECT TOP (10001) id,plate,tollPass,request_date,ingestion_date FROM latest WHERE latest_rank=1 AND id IN (/*ids*/)`);
        let tollAssignments;
        if (divisionCode === 'DIV_13' && includeSunpassCoverage && vehicleCodes.length) {
          try {
            // Follow the fleet ID across unit changes. Filtering to the old
            // unit first would let a superseded assignment continue forever.
            tollAssignments = await read(vehicleCodes, `WITH latest AS (
              SELECT id,unitID,plate,divisionID,provider,isArchived,request_date,ingestion_date,
                DENSE_RANK() OVER (PARTITION BY id,request_date ORDER BY ingestion_date DESC) AS latest_rank
              FROM DWH_LH.orion.bronze_orion_fleetlist
            ), candidates AS (
              SELECT DISTINCT id FROM latest WHERE latest_rank=1 AND TRY_CONVERT(date,request_date)<=@to
                AND LEFT(unitID,CHARINDEX(' ',unitID+' ')-1) IN (/*ids*/)
            ) SELECT TOP (10001) id,unitID,plate,divisionID,provider,isArchived,request_date,ingestion_date
              FROM latest WHERE latest_rank=1 AND TRY_CONVERT(date,request_date)<=@to
                AND id IN (SELECT id FROM candidates)`);
          } catch { /* Unavailable ownership must not hide dated duty matches. */ }
        }
        const legacySunpassAvailable = vehicleIds.length || includeSunpassCoverage ? await hasView('vw_tolls_sunpass') : null;
        const tolls = legacySunpassAvailable ? await read(vehicleIds, `SELECT TOP (10001) division_id, fleet_id, transaction_number, row_key,
          CONVERT(varchar(10),transaction_date,23) AS [date], CONVERT(varchar(8),transaction_time,108) AS transaction_time,
          transponder_license_plate, driver, debit, description_plaza,
          is_within_start_end_time, fleet_match_status, created_at
          FROM api.vw_tolls_sunpass WHERE transaction_date BETWEEN @from AND @to AND fleet_id IN (/*ids*/)`) : [];
        // The published API/silver feeds lag the bronze imports. Read the fixed
        // bronze history on this same endpoint and rank before scope filtering.
        // The daily feeds have no operational division ID or driver/time-match
        // flags. Scope by canonical vehicle identifiers, retain all registration
        // versions for matching candidates, and never interpret import periods
        // as dated transponder assignments.
        const plateKey = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const unitKey = value => String(value || '').trim().toUpperCase();
        const plateValues = [...vehiclePlates,...tollVehicles.map(row=>row.plate)];
        const vehicleKeys = [...vehicleCodes.map(unitKey).filter(Boolean).map(value => `unit:${value}`),
          ...plateValues.map(plateKey).filter(Boolean).map(value => `plate:${value}`)];
        const sunpassTransponders = await readBatches(vehicleKeys, `WITH candidates AS (
          SELECT DISTINCT transponder_number FROM DWH_LH.sunpass.bronze_sunpass_transponder
          WHERE CONCAT('unit:',UPPER(LTRIM(RTRIM(friendly_name)))) IN (/*ids*/)
             OR CONCAT('plate:',UPPER(REPLACE(REPLACE(LTRIM(RTRIM(associated_plate)),' ',''),'-',''))) IN (/*ids*/)
        ) SELECT TOP (10001) t.transponder_number,t.associated_plate,t.friendly_name,t.transponder_status,
          t.ingested_at,t.master_loaded_at FROM DWH_LH.sunpass.bronze_sunpass_transponder t
          INNER JOIN candidates c ON t.transponder_number=c.transponder_number`);
        const transactionKeys = [...sunpassTransponders.map(row => String(row.transponder_number || '').trim()).filter(Boolean).map(value => `transponder:${value}`),
          ...plateValues.map(plateKey).filter(Boolean).map(value => `plate:${value}`),
          ...[...tolls.map(row => row.transaction_number), ...retainedTransactionIds].map(value => String(value || '').trim()).filter(Boolean).map(value => `transaction:${value}`)];
        const sunpassTransactions = await readBatches(transactionKeys, `WITH latest AS (
          SELECT transaction_number,transaction_date,transaction_time,posted_date,transponder_license_plate,
            amount,descrption_plaza,ingested_at,master_loaded_at,
            DENSE_RANK() OVER (PARTITION BY transaction_number ORDER BY ingested_at DESC,master_loaded_at DESC) AS latest_rank
          FROM DWH_LH.sunpass.bronze_sunpass_transactions
        ) SELECT TOP (10001) transaction_number,CONVERT(varchar(10),TRY_CONVERT(date,transaction_date,101),23) AS [date],
          transaction_time,CONVERT(varchar(10),TRY_CONVERT(date,posted_date,101),23) AS posted_date,
          transponder_license_plate,amount,descrption_plaza,ingested_at,master_loaded_at
          FROM latest WHERE latest_rank=1 AND (
            ((TRY_CONVERT(date,transaction_date,101) BETWEEN @from AND @to
              OR (TRY_CONVERT(date,transaction_date,101) IS NULL AND TRY_CONVERT(date,posted_date,101) BETWEEN @from AND @to))
             AND (CONCAT('transponder:',LTRIM(RTRIM(transponder_license_plate))) IN (/*ids*/)
               OR CONCAT('plate:',UPPER(REPLACE(REPLACE(LTRIM(RTRIM(transponder_license_plate)),' ',''),'-',''))) IN (/*ids*/)))
            OR CONCAT('transaction:',LTRIM(RTRIM(transaction_number))) IN (/*ids*/))`);
        // Fastrak currently identifies a vehicle, not its driver. Include these
        // as review candidates; do not turn today's vehicle assignment into a charge.
        const legacyFastrakAvailable = vehicleIds.length ? await hasView('vw_div5_tolls_fastrack') : null;
        const fastrak = legacyFastrakAvailable ? await read(vehicleIds, `SELECT TOP (10001) division_id, fleet_id, row_key,
          CONVERT(varchar(10),transaction_date,23) AS [date],CONVERT(varchar(8),transaction_time,108) AS transaction_time,
          toll_tag_plate,entry_date_time,entry_plaza,entry_lane,exit_lane,debit,credit,exit_plaza,created_at
          FROM api.vw_div5_tolls_fastrack WHERE transaction_date BETWEEN @from AND @to AND fleet_id IN (/*ids*/)`) : [];
        const fastrakKeys = [...vehiclePlates,...tollVehicles.map(row=>row.plate),...tollVehicles.map(row=>row.tollPass),...fastrak.map(row=>row.toll_tag_plate)]
          .map(plateKey).filter(Boolean);
        const fastrakTransactions = await readBatches(fastrakKeys, `WITH latest AS (
          SELECT posted_date,transaction_date,transaction_time,toll_tag_plate,entry_date_time,entry_plaza,entry_lane,
            exit_plaza,exit_lane,debit,credit,ingested_at,master_loaded_at,
            DENSE_RANK() OVER (PARTITION BY transaction_date,transaction_time,toll_tag_plate,entry_date_time,entry_plaza,entry_lane,exit_plaza,exit_lane
              ORDER BY ingested_at DESC,master_loaded_at DESC) AS latest_rank
          FROM DWH_LH.fastrak.bronze_fastrak_transactions
        ) SELECT TOP (10001) CONVERT(varchar(10),TRY_CONVERT(date,transaction_date,101),23) AS [date],transaction_time,
          CONVERT(varchar(10),TRY_CONVERT(date,posted_date,101),23) AS posted_date,toll_tag_plate,
          entry_date_time,entry_plaza,entry_lane,exit_plaza,exit_lane,debit,credit,ingested_at,master_loaded_at
          FROM latest WHERE latest_rank=1 AND TRY_CONVERT(date,transaction_date,101) BETWEEN @from AND @to
          AND (UPPER(REPLACE(REPLACE(LTRIM(RTRIM(toll_tag_plate)),' ',''),'-','')) IN (/*ids*/)
            OR (RIGHT(UPPER(LTRIM(RTRIM(toll_tag_plate))),3) IN ('-AL','-AK','-AZ','-AR','-CA','-CO','-CT','-DE','-FL','-GA','-HI','-ID','-IL','-IN','-IA','-KS','-KY','-LA','-ME','-MD','-MA','-MI','-MN','-MS','-MO','-MT','-NE','-NV','-NH','-NJ','-NM','-NY','-NC','-ND','-OH','-OK','-OR','-PA','-RI','-SC','-SD','-TN','-TX','-UT','-VT','-VA','-WA','-WV','-WI','-WY','-DC')
              AND UPPER(REPLACE(REPLACE(LEFT(LTRIM(RTRIM(toll_tag_plate)),CASE WHEN LEN(LTRIM(RTRIM(toll_tag_plate)))>3 THEN LEN(LTRIM(RTRIM(toll_tag_plate)))-3 ELSE 0 END),' ',''),'-','')) IN (/*ids*/)))`);
        // Uber refunds are DRIVER report-period credits, not vehicle toll costs.
        // Table names are a fixed allowlist. Do not mix DIV_3U with ADA/GoLink.
        const uberTollTable = { DIV_2: 'api.vw_brz_div2_tolls', DIV_3U: 'api.vw_brz_div3_tolls', DIV_12: 'api.vw_brz_div12_tolls' }[divisionCode];
        const uberTollSourceAvailable = Boolean(uberTollTable) && await hasView(uberTollTable.slice(4));
        const uberTolls = uberTollSourceAvailable ? await read(uberDriverIds, `WITH latest AS (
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
              SELECT id,divisionID AS division_id,unitID AS unit_id,leaseAmount AS lease_amount,
                inDate AS in_date,outDate AS out_date,isArchived AS is_archived,ingestion_date,
                DENSE_RANK() OVER (PARTITION BY id ORDER BY ingestion_date DESC) AS latest_rank
              FROM DWH_LH.orion.bronze_orion_fleetlist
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
        // Optional feed-wide freshness evidence for read-only diagnostics. Only
        // dates and distinct transaction counts leave this aggregate query.
        const sunpassCoverage = includeSunpassCoverage ? [...await read([], `WITH latest AS (
          SELECT transaction_number,transaction_date,posted_date,ingested_at,master_loaded_at,
            DENSE_RANK() OVER (PARTITION BY transaction_number ORDER BY ingested_at DESC,master_loaded_at DESC) AS latest_rank
          FROM DWH_LH.sunpass.bronze_sunpass_transactions
        ) SELECT 'DWH_LH.sunpass.bronze_sunpass_transactions' AS feed,
          CONVERT(varchar(10),MIN(TRY_CONVERT(date,transaction_date,101)),23) AS first_transaction_date,
          CONVERT(varchar(10),MAX(TRY_CONVERT(date,transaction_date,101)),23) AS latest_transaction_date,
          CONVERT(varchar(10),MAX(TRY_CONVERT(date,posted_date,101)),23) AS latest_posted_date,
          MAX(TRY_CONVERT(datetime2,ingested_at)) AS latest_import,
          COUNT(DISTINCT CASE WHEN TRY_CONVERT(date,transaction_date,101) BETWEEN @from AND @to THEN transaction_number END) AS period_transactions,
          CONVERT(varchar(10),MIN(CASE WHEN TRY_CONVERT(date,transaction_date,101) BETWEEN @from AND @to THEN TRY_CONVERT(date,transaction_date,101) END),23) AS period_first_date,
          CONVERT(varchar(10),MAX(CASE WHEN TRY_CONVERT(date,transaction_date,101) BETWEEN @from AND @to THEN TRY_CONVERT(date,transaction_date,101) END),23) AS period_last_date
          FROM latest WHERE latest_rank=1`, true), ...legacySunpassAvailable ? await read([], `SELECT 'api.vw_tolls_sunpass' AS feed,
          CONVERT(varchar(10),MAX(transaction_date),23) AS latest_transaction_date,
          NULL AS latest_posted_date,MAX(TRY_CONVERT(datetime2,created_at)) AS latest_import,
          COUNT(DISTINCT CASE WHEN transaction_date BETWEEN @from AND @to THEN transaction_number END) AS period_transactions,
          CONVERT(varchar(10),MIN(CASE WHEN transaction_date BETWEEN @from AND @to THEN transaction_date END),23) AS period_first_date,
          CONVERT(varchar(10),MAX(CASE WHEN transaction_date BETWEEN @from AND @to THEN transaction_date END),23) AS period_last_date
          FROM api.vw_tolls_sunpass`, true) : []] : undefined;
        const sourceNotices = [
          ...(legacySunpassAvailable === false ? ['SunPass transactions come from the current warehouse imports. Historical driver/time matching is not published on this endpoint; unresolved matches remain separate from verified amounts.'] : []),
          ...(legacyFastrakAvailable === false ? ['FasTrak transactions come from the current warehouse imports. Historical matching is not published on this endpoint; unresolved matches remain separate from verified amounts.'] : []),
        ];
        return { orion, tolls, sunpassTransactions, sunpassTransponders, tollVehicles, ...(tollAssignments ? { tollAssignments } : {}), fastrak, fastrakTransactions, uberTolls, uberTollSourceAvailable,
          feedAvailability: { legacySunpass: legacySunpassAvailable, legacyFastrak: legacyFastrakAvailable }, sourceNotices,
          leaseReferences, leaseReferencesAvailable, leaseCharges, ...(sunpassCoverage ? { sunpassCoverage } : {}), readAt: new Date().toISOString() };
      } catch {
        throw new Error('Orion financial records are unavailable. Please try again shortly.');
      } finally { await connections.close(); }
    },
  });
}
