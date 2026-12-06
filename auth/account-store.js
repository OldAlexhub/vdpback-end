import { randomUUID } from 'node:crypto';
import { hashPassword, verifyPassword } from './passwords.js';
import { publicUser, validateStaff } from './access.js';
import { RevisionError } from '../domain/calculation-revisions.js';

export const TEMPORARY_PASSWORD = '12345678';
const fail = (message, status = 400) => { throw new RevisionError(message, status); };
const accountView = (user) => ({ ...publicUser(user), version: user.version || 1, links: structuredClone(user.links || []), createdAt: user.createdAt });
const audit = (data, actor, action, target, now) => [...(data.accountEvents || []), { actorId: actor.id, action, targetId: target, at: now.toISOString() }];

export function accountStore(read, update) {
  return {
    async listAccounts() { return (await read()).users.map(accountView); },
    async createStaffAccount(input, actor, now) {
      const username = typeof input.username === 'string' ? input.username.trim().toLowerCase() : '';
      if (!/^[a-z0-9][a-z0-9._-]{2,99}$/.test(username)) fail('Use 3–100 letters, numbers, dots, underscores or hyphens for the username.');
      const settings = validateStaff(input), passwordHash = await hashPassword(TEMPORARY_PASSWORD); let saved;
      await update(async (data) => {
        if (data.users.some((user) => user.role === 'staff' && user.username === username)) fail('This staff username already exists.', 409);
        saved = { id: randomUUID(), username, role: 'staff', ...settings, passwordHash, mustChangePassword: true, authVersion: 1, version: 1, createdAt: now.toISOString() };
        return { ...data, users: [...data.users, saved], accountEvents: audit(data, actor, 'staff_created', saved.id, now) };
      }); return accountView(saved);
    },
    async updateAccount(id, input, actor, now) {
      let saved;
      await update((data) => {
        const old = data.users.find((user) => user.id === id); if (!old) fail('Account not found.', 404);
        if (old.owner) fail('The primary administrator keeps full access.');
        if ((old.version || 1) !== input.expectedVersion) fail('This account changed. Refresh and try again.', 409);
        if (old.id === actor.id) fail('Use another administrator to change your own access.');
        const changes = old.role === 'staff' ? validateStaff(input) : typeof input.active === 'boolean' ? { active: input.active } : fail('Choose the account status.');
        saved = { ...old, ...changes, authVersion: (old.authVersion || 0) + 1, version: (old.version || 1) + 1 };
        return { ...data, users: data.users.map((user) => user.id === id ? saved : user), accountEvents: audit(data, actor, 'access_updated', id, now) };
      }); return accountView(saved);
    },
    async resetAccountPassword(id, expectedVersion, actor, now) {
      let saved;
      await update(async (data) => {
        const old = data.users.find((user) => user.id === id); if (!old) fail('Account not found.', 404);
        if (old.owner || old.id === actor.id) fail('Change your own password from account settings.');
        if ((old.version || 1) !== expectedVersion) fail('This account changed. Refresh and try again.', 409);
        saved = { ...old, passwordHash: await hashPassword(TEMPORARY_PASSWORD), mustChangePassword: true, authVersion: (old.authVersion || 0) + 1, version: (old.version || 1) + 1 };
        return { ...data, users: data.users.map((user) => user.id === id ? saved : user), accountEvents: audit(data, actor, 'password_reset', id, now) };
      }); return accountView(saved);
    },
    async changePassword(actor, input, now) {
      let saved;
      const password = input.password;
      if (typeof password !== 'string' || password.length < 8 || password.length > 256 || password === TEMPORARY_PASSWORD) fail('Choose a new password of 8–256 characters, different from the temporary password.');
      await update(async (data) => {
        const old = data.users.find((user) => user.id === actor.id);
        if (!old || old.active === false || (old.authVersion || 0) !== actor.authVersion) fail('Please sign in again.', 401);
        if (!old.mustChangePassword && (typeof input.currentPassword !== 'string' || !await verifyPassword(input.currentPassword, old.passwordHash))) fail('Your current password is incorrect.');
        if (await verifyPassword(password, old.passwordHash)) fail('Choose a different password.');
        saved = { ...old, passwordHash: await hashPassword(password), mustChangePassword: false, authVersion: (old.authVersion || 0) + 1, version: (old.version || 1) + 1 };
        return { ...data, users: data.users.map((user) => user.id === old.id ? saved : user), accountEvents: audit(data, actor, 'password_changed', old.id, now) };
      }); return publicUser(saved);
    },
    async providerAccount(link) {
      const user = (await read()).users.find((row) => row.role === 'provider' && row.links?.some((entry) => entry.divisionId === link.divisionId && entry.providerId === link.providerId));
      return user ? accountView(user) : null;
    },
    async createProviderAccount(identity, actor, now) {
      let saved, created = false;
      if (!identity.orionId || typeof identity.providerNumber !== 'string' || !/^\d{1,20}$/.test(identity.providerNumber)) fail('A verified Orion provider number is required for this division.');
      await update(async (data) => {
        const duplicate = data.users.find((user) => user.role === 'provider' && user.links?.some((link) => link.divisionId === identity.divisionId && link.providerId === identity.providerId));
        if (duplicate) { saved = duplicate; return data; }
        const username = identity.providerNumber;
        const old = data.users.find((user) => user.role === 'provider' && user.username === username);
        if (old && old.orionId !== identity.orionId) fail('This username belongs to a different Orion identity.', 409);
        const link = { divisionId: identity.divisionId, providerId: identity.providerId, providerName: identity.name };
        if (old) saved = { ...old, links: [...old.links, link], version: (old.version || 1) + 1, authVersion: (old.authVersion || 0) + 1 };
        else { created = true; saved = { id: randomUUID(), username, displayName: identity.name, role: 'provider', orionId: identity.orionId, providerNumber: identity.providerNumber, links: [link], active: true, passwordHash: await hashPassword(TEMPORARY_PASSWORD), mustChangePassword: true, authVersion: 1, version: 1, createdAt: now.toISOString() }; }
        return { ...data, users: old ? data.users.map((user) => user.id === old.id ? saved : user) : [...data.users, saved], accountEvents: audit(data, actor, created ? 'provider_created' : 'provider_linked', saved.id, now) };
      }); return { account: accountView(saved), created };
    },
  };
}
