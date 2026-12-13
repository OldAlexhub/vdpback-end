import { createHash } from 'node:crypto';

export const sqlConfigured = env => Boolean((env.SQL_ENDPOINT || env.SQL_endpoint)?.trim());

function target(env) {
  return {
    server: (env.SQL_ENDPOINT || env.SQL_endpoint)?.trim(),
    database: env.database?.trim(),
  };
}

// Endpoint changes must not label an earlier endpoint's saved feed as current.
// Only an opaque configuration fingerprint enters project sync, never secrets.
export function sqlSourceNamespace(env, name) {
  const identity = [target(env), env.tenant_ID, env.Application_client_ID];
  return `${name}:endpoint-v1:${createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 20)}`;
}

// Pools and the authentication token live for one bounded facade operation.
// This module exposes no query/write method to routes or domain calculations.
export function createReadOnlySqlConnections({ env, sqlModule, fetchImpl = fetch, appName }) {
  const pools = new Map();
  let token;
  async function authenticate() {
    if (['tenant_ID', 'Application_client_ID', 'Value_ID'].some(key => !env[key])) throw new Error('SQL source is not configured.');
    const response = await fetchImpl(`https://login.microsoftonline.com/${env.tenant_ID}/oauth2/v2.0/token`, {
      method: 'POST', signal: AbortSignal.timeout(20000),
      body: new URLSearchParams({ client_id: env.Application_client_ID, client_secret: env.Value_ID,
        grant_type: 'client_credentials', scope: 'https://database.windows.net/.default' }),
    });
    if (!response.ok) throw new Error('SQL authentication unavailable.');
    const value = (await response.json()).access_token;
    if (!value) throw new Error('SQL authentication unavailable.');
    return value;
  }
  return {
    async get() {
      const settings = target(env), key = JSON.stringify(settings);
      if (!settings.server || !settings.database) throw new Error('SQL source is not configured.');
      if (!pools.has(key)) pools.set(key, (async () => {
        token ||= authenticate();
        const pool = new sqlModule.ConnectionPool({ ...settings,
          authentication: { type: 'azure-active-directory-access-token', options: { token: await token } },
          options: { encrypt: true, trustServerCertificate: false, readOnlyIntent: true, appName },
          connectionTimeout: 20000, requestTimeout: 45000, pool: { max: 1, min: 0 },
        });
        try { return await pool.connect(); }
        catch { await pool.close().catch(() => {}); throw new Error('SQL source unavailable.'); }
      })());
      return pools.get(key);
    },
    async close() {
      for (const pending of pools.values()) {
        try { await (await pending).close(); } catch { /* Do not expose driver details. */ }
      }
    },
  };
}
