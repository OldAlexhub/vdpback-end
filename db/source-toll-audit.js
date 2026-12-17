// Diagnostic SELECTs only. Tables must be present in the inspected catalog and
// match these fixed feed families. Never project account balances or locations.
const transactionTable = name => /^(?:sunpass\.(?:bronze_sunpass_transactions|silver_sunpass_transactions|sunpass_tolls_daily_sunpass_transaction_transactions_transaction_csv_report_\d{1,2}_\d{1,2}_\d{4}|fastrat_tolls_daily_fastrak_transactions_transaction_csv_report_\d{1,2}_\d{1,2}_\d{4}(?:_to_\d{1,2}_\d{1,2}_\d{4})?)|fastrak\.(?:bronze_fastrak_transactions|silver_fastrak_transactions|fastrak_transactions_transaction_csv_report_\d{1,2}_\d{1,2}_\d{4})|api\.vw_(?:sunpass|fastrak)_transactions)$/.test(name);
const registrationTable = name => /^(?:sunpass\.(?:bronze_sunpass_transponder|silver_sunpass_transponder|sunpass_tolls_daily_sunpass_transponder_my_transponder_speed_csv_report_\d{1,2}_\d{1,2}_\d{4})|api\.vw_sunpass_transponder)$/.test(name);
const normalized = expression => `UPPER(REPLACE(REPLACE(LTRIM(RTRIM(${expression})),' ',''),'-',''))`;
const key = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function auditTollImports(pool, sql, catalogs, { period, vehiclePlates, vehicleCodes, vehicleTags = [], vehicleVins = [], checkPostingCoverage = false }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period?.from) || !/^\d{4}-\d{2}-\d{2}$/.test(period?.to) || period.from > period.to) throw new Error('Choose a valid toll audit period.');
  const tables = catalogs.flatMap(({ catalog, rows }) => [...new Set(rows.map(row => `${row.TABLE_SCHEMA}.${row.TABLE_NAME}`))].map(name => ({ name,
    table: (catalog === 'DWH_LH.INFORMATION_SCHEMA.COLUMNS' ? 'DWH_LH.' : '') + name })));
  const plates = [...new Set(vehiclePlates.map(key).filter(Boolean))], units = [...new Set(vehicleCodes.map(key).filter(Boolean))];
  const transponders = new Set(), registrations = [], reports = [];
  function requestFor(values = []) {
    if (values.length > 1000) throw new Error('Toll audit scope exceeds the diagnostic limit.');
    const request = pool.request();
    request.input('from', sql.Date, new Date(period.from + 'T00:00:00Z'));
    request.input('to', sql.Date, new Date(period.to + 'T00:00:00Z'));
    const params = values.map((value, i) => { request.input(`key${i}`, sql.VarChar(128), value); return `@key${i}`; });
    return { request, parameters: params.length ? params.join(',') : 'NULL' };
  }
  // Feed-wide counts detect changes in the coverage of late postings without
  // retrieving transactions for vehicles outside the audit.
  const postingCoverage = [];
  if (checkPostingCoverage && tables.some(row => row.table === 'DWH_LH.sunpass.bronze_sunpass_transactions')) {
    const result = await requestFor().request.query(`SELECT TOP (10001) CONVERT(varchar(10),[day],23) AS [date],
        CONVERT(varchar(10),imported,23) AS imported, COUNT_BIG(*) AS transactions,
        SUM(CASE WHEN DATEDIFF(day,[day],posted)>1 THEN 1 ELSE 0 END) AS late,
        MAX(DATEDIFF(day,[day],posted)) AS max_delay
      FROM (SELECT TRY_CONVERT(date,transaction_date,101) AS [day], TRY_CONVERT(date,posted_date,101) AS posted,
        TRY_CONVERT(date,ingested_at) AS imported,
        ROW_NUMBER() OVER (PARTITION BY transaction_number ORDER BY ingested_at DESC,master_loaded_at DESC) AS latest_rank
        FROM DWH_LH.sunpass.bronze_sunpass_transactions) ranked
      WHERE latest_rank=1 AND [day] BETWEEN DATEADD(day,-7,@from) AND DATEADD(day,7,@to)
      GROUP BY [day],imported ORDER BY [day],imported`);
    if (result.recordset.length > 10000) throw new Error('Toll posting coverage limit exceeded.');
    postingCoverage.push(...result.recordset);
  }
  for (const { name, table } of tables.filter(row => registrationTable(row.name))) {
    const { request, parameters } = requestFor([...plates.map(value => 'plate:' + value), ...units.map(value => 'unit:' + value)]);
    const rows = (await request.query(`SELECT TOP (10001) transponder_number,associated_plate,friendly_name,transponder_status,ingested_at
      FROM ${table} WHERE CONCAT('plate:',${normalized('associated_plate')}) IN (${parameters}) OR CONCAT('unit:',${normalized('friendly_name')}) IN (${parameters})`)).recordset;
    if (rows.length > 10000) throw new Error('Toll audit registration limit exceeded.');
    for (const row of rows) if (row.transponder_number) transponders.add(key(row.transponder_number));
    registrations.push({ table, rows });
  }
  for (const { name, table } of tables.filter(row => transactionTable(row.name))) {
    const sunpass = name.includes('sunpass_transaction'), date = 'TRY_CONVERT(date,transaction_date,101)';
    const coverage = (await requestFor().request.query(`SELECT COUNT_BIG(*) AS imported_rows,
      CONVERT(varchar(10),MIN(${date}),23) AS first_date,CONVERT(varchar(10),MAX(${date}),23) AS last_date,
      SUM(CASE WHEN ${date} BETWEEN @from AND @to THEN 1 ELSE 0 END) AS period_rows FROM ${table}`)).recordset[0];
    const identifiers = [...new Set([...plates, ...(sunpass ? [...transponders] : vehicleTags.map(key).filter(Boolean))])];
    const { request, parameters } = requestFor(identifiers), column = sunpass ? 'transponder_license_plate' : 'toll_tag_plate';
    const stateSuffix = `RIGHT(UPPER(LTRIM(RTRIM(${column}))),3) IN ('-AL','-AK','-AZ','-AR','-CA','-CO','-CT','-DE','-FL','-GA','-HI','-ID','-IL','-IN','-IA','-KS','-KY','-LA','-ME','-MD','-MA','-MI','-MN','-MS','-MO','-MT','-NE','-NV','-NH','-NJ','-NM','-NY','-NC','-ND','-OH','-OK','-OR','-PA','-RI','-SC','-SD','-TN','-TX','-UT','-VT','-VA','-WA','-WV','-WI','-WY','-DC')`;
    const match = `${normalized(column)} IN (${parameters})${sunpass ? '' : ` OR (${stateSuffix} AND ${normalized(`LEFT(LTRIM(RTRIM(${column})),CASE WHEN LEN(LTRIM(RTRIM(${column})))>3 THEN LEN(LTRIM(RTRIM(${column})))-3 ELSE 0 END)`)} IN (${parameters}))`}`;
    const fields = sunpass ? 'transaction_number,transponder_license_plate,agency_name,descrption_plaza,amount' : 'toll_tag_plate,entry_date_time,entry_plaza,entry_lane,exit_plaza,exit_lane,debit,credit';
    const rows = (await request.query(`SELECT TOP (10001) CONVERT(varchar(10),${date},23) AS [date],transaction_time,posted_date,${fields},ingested_at
      FROM ${table} WHERE ${date} BETWEEN @from AND @to AND (${match})`)).recordset;
    if (rows.length > 10000) throw new Error('Toll audit transaction limit exceeded.');
    reports.push({ table, family: sunpass ? 'SunPass' : 'FasTrak', coverage, rows });
  }
  const telemetry = [];
  for (const table of ['samsara.brz_tolls_samsara_trip_history', 'DWH_LH.samsara.brz_tolls_samsara_trip_history']) {
    if (!tables.some(row => row.table === table)) continue;
    const { request, parameters } = requestFor(vehicleVins.map(key).filter(Boolean));
    const rows = (await request.query(`SELECT COUNT_BIG(*) AS matched_vehicle_trips,
      MIN(start_time) AS first_start,MAX(start_time) AS last_start FROM ${table} WHERE ${normalized('vin')} IN (${parameters})`)).recordset;
    // A trip on a vehicle can explain a missing duty. It does not establish a
    // payee or a toll. Keep only the vehicle and date for this diagnostic.
    const days = vehicleVins.length ? (await requestFor(vehicleVins.map(key).filter(Boolean)).request.query(`SELECT TOP (10001)
      vin, CONVERT(varchar(10),TRY_CONVERT(date,start_time),23) AS [date], COUNT_BIG(*) AS records
      FROM ${table} WHERE ${normalized('vin')} IN (${parameters})
        AND TRY_CONVERT(date,start_time) BETWEEN @from AND @to
      GROUP BY vin, TRY_CONVERT(date,start_time)`)).recordset : [];
    if (days.length > 10000) throw new Error('Toll audit vehicle-day limit exceeded.');
    telemetry.push({ table, coverage: rows[0], days, containsTollAmounts: false });
  }
  return { period, registrations, reports, telemetry, ...(checkPostingCoverage ? { postingCoverage } : {}) };
}
