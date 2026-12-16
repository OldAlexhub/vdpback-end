import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { projectMongoConfig } from '../db/project-mongo-config.js';
import { planUsersOnlyReset, applyUsersOnlyReset, resetFingerprint } from '../db/finance-users-reset.js';

dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
let client, stage = 'configuration';

async function privateDirectory() {
  const parent = fileURLToPath(new URL('../../output/finance-users-reset/', import.meta.url));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  return mkdtemp(join(parent, 'accounts-'));
}

// Some Windows-mounted workspaces do not enforce ACLs. Protect account exports
// with CurrentUser DPAPI, passing bytes over stdin rather than command arguments.
async function accountBytes(bytes, decrypt = false) {
  if (process.platform !== 'win32') return bytes;
  const method = decrypt ? 'Unprotect' : 'Protect';
  const command = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "
    + "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); "
    + `$result=[Security.Cryptography.ProtectedData]::${method}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); `
    + '[Console]::Out.Write([Convert]::ToBase64String($result))';
  const output = await new Promise((resolve, reject) => {
    const child = execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command],
      { windowsHide: true, timeout: 15000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => error ? reject(new Error('Windows account-backup protection failed.')) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(bytes.toString('base64'));
  });
  return Buffer.from(output.trim(), 'base64');
}

try {
  const apply = process.argv.includes('--apply'), importsStopped = process.argv.includes('--imports-stopped');
  const discard = process.argv.includes('--discard-non-user-data');
  const at = process.argv.indexOf('--expected-fingerprint');
  const expected = at < 0 ? null : process.argv[at + 1];
  if (apply && (!importsStopped || !discard || !/^[a-f\d]{64}$/.test(expected || ''))) {
    throw Object.assign(new Error('Apply requires --imports-stopped --discard-non-user-data --expected-fingerprint from the reviewed preview.'), { code: 'FINANCE_RESET_BLOCKED' });
  }
  const config = projectMongoConfig({ uri: process.env.MONGO_URL_PROJECT_DATABASE, databaseName: process.env.MONGO_PROJECT_DATABASE,
    sourceUri: process.env.MONGO_URL_READ_ONLY, sourceDatabaseName: process.env.MONGO_READ_ONLY_DATABASE });
  client = new mongoose.mongo.MongoClient(config.uri, { appName: 'CompassFinance-users-reset', maxPoolSize: 1,
    serverSelectionTimeoutMS: 15000, socketTimeoutMS: 120000, compressors: ['zlib'], zlibCompressionLevel: 1 });
  stage = 'project connection'; await client.connect();
  const db = client.db(config.databaseName);
  stage = 'account and collection preview';
  const plan = await planUsersOnlyReset(db);
  if (apply && expected !== plan.sourceFingerprint) throw Object.assign(new Error('Finance accounts or collection counts changed. Review a fresh preview.'), { code: 'FINANCE_RESET_BLOCKED' });
  stage = 'private account backup';
  const directory = await privateDirectory(), backupPath = join(directory, process.platform === 'win32' ? 'users.dpapi' : 'users.json');
  const backup = { format: 'finance-user-export-v1', databaseName: config.databaseName, createdAt: new Date().toISOString(),
    fingerprint: resetFingerprint(plan.users), users: plan.users };
  const handle = await open(backupPath, 'wx', 0o600);
  try { await handle.writeFile(await accountBytes(Buffer.from(JSON.stringify(backup)))); await handle.sync(); } finally { await handle.close(); }
  const verifyBackup = async () => {
    const saved = JSON.parse((await accountBytes(await readFile(backupPath), true)).toString('utf8'));
    if (saved.databaseName !== config.databaseName || resetFingerprint(saved.users) !== saved.fingerprint || saved.fingerprint !== backup.fingerprint) throw new Error('Account backup verification failed.');
    return saved.users;
  };
  await verifyBackup();
  await writeFile(join(directory, 'preview.json'), JSON.stringify(plan.preview, null, 2), { mode: 0o600 });
  // No account identities, hashes, connection strings or provider links in logs.
  console.log(JSON.stringify({ mode: apply ? 'users-only reset' : 'read-only preview; database unchanged', users: plan.preview.users,
    roles: plan.preview.roles, clear: plan.preview.clear, sourceFingerprint: plan.sourceFingerprint, backupDirectory: directory, accountBackupVerified: true }));
  if (apply) {
    stage = 'users-only reset';
    const result = await applyUsersOnlyReset(db, plan, { importsStopped, confirmDiscard: discard, verifyBackup,
      onProgress: progress => console.log(JSON.stringify(progress)) });
    await writeFile(join(directory, 'applied.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
    console.log(JSON.stringify(result));
  }
} catch (error) {
  console.error(error.code === 'FINANCE_RESET_BLOCKED' ? error.message : `Finance users-only reset stopped during ${stage} (${error.name}). Keep the account export and inspect the current state before retrying.`);
  process.exitCode = 1;
} finally { await client?.close(); }
