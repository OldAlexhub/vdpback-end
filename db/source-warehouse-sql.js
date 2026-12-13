import sql from 'mssql';
import { createReadOnlySqlConnections } from './source-sql.js';

const rosterQueries = Object.freeze({
  operators: { table: 'DWH_LH.compass.bronze_compass_operators',
    columns: '_id,name,division__id,provider__id,employeeId,mobile,eligibilities,active,mergedInto,updatedAt,ingested_at' },
  vehicles: { table: 'DWH_LH.compass.bronze_compass_vehicles',
    columns: '_id,code,division__id,provider__id,vin,year,make,model,plate,active,mergedInto,uberVehicleUuid,updatedAt,ingested_at' },
});
const canonicalId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);

// Only canonical roster projections are enabled. Performance, Pivit details,
// master revisions, and safety/feedback remain on the complete Compass path.
export function createSqlWarehouseSource({ env, fetchImpl = fetch, sqlModule = sql }) {
  return Object.freeze({
    async loadRoster({ kind, divisionId, ids }) {
      const spec = rosterQueries[kind];
      if (!spec || Boolean(divisionId) === Boolean(ids) || divisionId && !canonicalId(divisionId)
        || ids && (!Array.isArray(ids) || ids.length > 500 || ids.some(value => !canonicalId(value)))) throw new Error('Invalid warehouse roster scope.');
      if (ids && !ids.length) return [];
      const connections = createReadOnlySqlConnections({ env, fetchImpl, sqlModule, appName: 'CompassFinance-read-only-rosters' });
      try {
        const request = (await connections.get()).request();
        let scope;
        if (divisionId) { request.input('division', sqlModule.VarChar(24), divisionId); scope = 'division__id=@division'; }
        else {
          const params = [...new Set(ids)].map((value, index) => { request.input(`id${index}`, sqlModule.VarChar(24), value); return `@id${index}`; });
          scope = `_id IN (${params.join(',')})`;
        }
        // Rank globally before division/ID filtering. A move to another
        // division must supersede the earlier roster observation.
        const rows = (await request.query(`WITH latest AS (
          SELECT ${spec.columns}, DENSE_RANK() OVER (PARTITION BY _id
            ORDER BY TRY_CONVERT(datetimeoffset,ingested_at) DESC,TRY_CONVERT(datetimeoffset,updatedAt) DESC) AS latest_rank
          FROM ${spec.table}
        ) SELECT TOP (10001) ${spec.columns} FROM latest WHERE latest_rank=1 AND ${scope}`)).recordset;
        if (rows.length > 10000) throw new Error();
        return rows;
      } catch { throw new Error('SQL warehouse roster is unavailable.'); }
      finally { await connections.close(); }
    },
  });
}
