import sql from 'mssql';

// Reads only provider registration / eligibility snapshots, without bringing contact,
// tax, address or bank fields into Finance. No SQL write methods are exposed.
export function createOrionContractsSource({ env, fetchImpl = fetch, sqlModule = sql }) {
  async function read(providerIds, query, message) {
      if (!providerIds.length) return [];
      if (providerIds.length > 1000 || ['tenant_ID', 'Application_client_ID', 'Value_ID', 'SQL_endpoint', 'database'].some((key) => !env[key])) throw new Error(message);
      let pool;
      try {
        const response = await fetchImpl(`https://login.microsoftonline.com/${env.tenant_ID}/oauth2/v2.0/token`, { method: 'POST', signal: AbortSignal.timeout(20000),
          body: new URLSearchParams({ client_id: env.Application_client_ID, client_secret: env.Value_ID, grant_type: 'client_credentials', scope: 'https://database.windows.net/.default' }) });
        if (!response.ok) throw new Error();
        const token = await response.json();
        pool = await new sqlModule.ConnectionPool({ server: env.SQL_endpoint, database: env.database,
          authentication: { type: 'azure-active-directory-access-token', options: { token: token.access_token } },
          options: { encrypt: true, trustServerCertificate: false, readOnlyIntent: true, appName: 'CompassFinance-read-only-contract-hours' },
          connectionTimeout: 20000, requestTimeout: 45000, pool: { max: 1, min: 0 } }).connect();
        const request = pool.request();
        const parameters = providerIds.map((value, index) => { request.input(`provider${index}`, sqlModule.VarChar(128), value); return `@provider${index}`; }).join(',');
        const rows = (await request.query(query.replaceAll('/*providers*/', parameters))).recordset;
        if (rows.length > 10000) throw new Error();
        return rows;
      } catch { throw new Error(message); }
      finally { await pool?.close(); }
  }
  return Object.freeze({
    async loadProviderRegistrations(providerIds) {
      // Rank complete provider snapshots first. Never retain an old location or
      // eligibility after the same source registration changes in Orion.
      return read(providerIds, `WITH latest AS (
        SELECT providerId, providerNumber, divisionId, eligibilities, request_date, ingestion_date,
          DENSE_RANK() OVER(PARTITION BY providerId ORDER BY TRY_CONVERT(date,request_date) DESC, ingestion_date DESC) AS latest_rank
        FROM DWH_LH.orion.bronze_orion_providerslists WHERE providerId IN (/*providers*/)
      ) SELECT TOP (10001) providerId, providerNumber, divisionId, eligibilities, request_date, ingestion_date
        FROM latest WHERE latest_rank=1`, 'Orion provider registrations unavailable.');
    },
    async loadContractHours(providerIds) {
        // All eligibility rows in the latest provider snapshot travel together;
        // a deleted eligibility cannot survive from an earlier provider import.
        return read(providerIds, `WITH latest AS (
          SELECT providerId, eligibility_id, eligibility_title, eligibility_description, eligibility_division_id,
            eligibility_contract_hours, eligibility_operator_id, eligibility_fleet_id, isArchived, ingestion_date,
            DENSE_RANK() OVER(PARTITION BY providerId ORDER BY ingestion_date DESC) AS latest_rank
          FROM DWH_LH.orion.bronze_orion_provider_eligibilities WHERE providerId IN (/*providers*/)
        ) SELECT TOP (10001) providerId, eligibility_id, eligibility_title, eligibility_description, eligibility_division_id,
          eligibility_contract_hours, eligibility_operator_id, eligibility_fleet_id, isArchived, ingestion_date
          FROM latest WHERE latest_rank=1`, 'Orion contract hours unavailable.');
    },
  });
}
