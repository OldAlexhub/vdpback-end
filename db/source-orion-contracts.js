import sql from 'mssql';
import { createReadOnlySqlConnections } from './source-sql.js';

// Reads only provider registration / eligibility snapshots, without bringing contact,
// tax, address or bank fields into Finance. No SQL write methods are exposed.
export function createOrionContractsSource({ env, fetchImpl = fetch, sqlModule = sql }) {
  async function read(providerIds, query, message) {
      if (!providerIds.length) return [];
      if (providerIds.length > 1000) throw new Error(message);
      const connections = createReadOnlySqlConnections({ env, fetchImpl, sqlModule, appName: 'CompassFinance-read-only-contract-hours' });
      try {
        const pool = await connections.get();
        const request = pool.request();
        const parameters = providerIds.map((value, index) => { request.input(`provider${index}`, sqlModule.VarChar(128), value); return `@provider${index}`; }).join(',');
        const rows = (await request.query(query.replaceAll('/*providers*/', parameters))).recordset;
        if (rows.length > 10000) throw new Error();
        return rows;
      } catch { throw new Error(message); }
      finally { await connections.close(); }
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
