// Shared connection validation for native storage and explicit legacy maintenance.
export function projectMongoConfig({ uri, databaseName, sourceUri, sourceDatabaseName }) {
  if (typeof uri !== 'string' || !/^mongodb(?:\+srv)?:\/\//.test(uri)) throw new Error('Set MONGO_URL_PROJECT_DATABASE to the dedicated project MongoDB URL, or demo://compass-finance for local development.');
  if (uri === sourceUri) throw new Error('The project connection must be separate from MONGO_URL_READ_ONLY.');
  const pathName = value => { try { return decodeURIComponent(value.split('?')[0].split('://')[1].split('/').slice(1).join('/')); } catch { return ''; } };
  const selected = databaseName || pathName(uri) || 'compass_finance';
  const protectedNames = ['admin', 'config', 'local', 'bigstar_db', sourceDatabaseName, sourceUri && pathName(sourceUri)].filter(Boolean).map(value => value.toLowerCase());
  if (!/^[a-zA-Z0-9_-]{1,63}$/.test(selected) || protectedNames.includes(selected.toLowerCase())) throw new Error('Choose a dedicated MONGO_PROJECT_DATABASE; source and system databases cannot store Finance data.');
  return { uri, databaseName: selected };
}
