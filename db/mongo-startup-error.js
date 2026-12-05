// Driver messages can contain connection strings and credentials. Classify
// them internally, then log only fixed text and the startup stage.
export function projectMongoStartupError(error, stage) {
  const errors = [], pending = [error], seen = new Set();
  while (pending.length && errors.length < 30) {
    const current = pending.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current); errors.push(current);
    pending.push(current.cause, current.reason);
    if (current.servers instanceof Map) for (const server of current.servers.values()) pending.push(server.error);
  }
  const hasCode = (...codes) => errors.some(item => codes.includes(item.code));
  const hasName = (...names) => errors.some(item => names.includes(item.name));
  let code = 'MONGO_STARTUP', guidance = 'Check project credentials, network access and replica-set/Atlas transaction support.';
  if (hasCode(18) || errors.some(item => item.code === 8000 && /auth/i.test(item.message || ''))) {
    code = 'MONGO_AUTH'; guidance = 'Authentication failed. Check the project database user, password encoding and authSource in MONGO_URL_PROJECT_DATABASE.';
  } else if (hasCode(13)) {
    code = 'MONGO_PERMISSIONS'; guidance = 'The project database user lacks permission for this operation. Check read/write and index permissions on MONGO_PROJECT_DATABASE.';
  } else if (hasName('MongoParseError', 'MongoInvalidArgumentError') || stage === 'connection configuration') {
    code = 'MONGO_URI'; guidance = 'Invalid project connection settings. Check MONGO_URL_PROJECT_DATABASE and percent-encode special characters in its credentials.';
  } else if (hasCode('ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'EAI_AGAIN')) {
    code = 'MONGO_DNS'; guidance = 'MongoDB DNS lookup failed. Check the cluster hostname and SRV records in MONGO_URL_PROJECT_DATABASE.';
  } else if (hasCode('ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR')) {
    code = 'MONGO_TLS_ALERT'; guidance = 'MongoDB returned TLS alert internal error. First check Atlas Network Access for all Render service outbound IP ranges, then cluster/TLS configuration. Keep certificate verification enabled.';
  } else if (errors.some(item => /^(ERR_SSL_|ERR_TLS_|CERT_)/.test(String(item.code || ''))) || hasCode('UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN')) {
    code = 'MONGO_TLS'; guidance = 'MongoDB TLS negotiation failed. Check the cluster certificate and supported Node/driver versions; keep certificate verification enabled.';
  } else if (hasCode(20, 263)) {
    code = 'MONGO_TRANSACTIONS'; guidance = 'MongoDB rejected the transaction operation. Use an Atlas cluster or replica set with transaction support.';
  } else if (hasCode(85, 86)) {
    code = 'MONGO_INDEX'; guidance = 'An existing project index conflicts with the required index. Review the project index definitions before changing them.';
  } else if (hasName('MongoServerSelectionError', 'MongoNetworkError', 'MongoNetworkTimeoutError') || hasCode('ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET')) {
    code = 'MONGO_NETWORK'; guidance = 'Cannot reach a usable MongoDB server. Check Atlas Network Access for the Render service outbound IP ranges, cluster availability and firewall rules.';
  }
  const allowedStages = ['connection configuration', 'connection', 'project initialization', 'project index', 'transaction read', 'session index'];
  const safeStage = allowedStages.includes(stage) ? stage : 'startup';
  const result = new Error(`Cannot open the project MongoDB database [${code}; ${safeStage}]. ${guidance} No source database is used as a fallback.`);
  result.name = 'ProjectMongoStartupError'; result.code = code; result.stage = safeStage;
  return result;
}
