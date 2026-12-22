import { RevisionError } from '../domain/calculation-revisions.js';

export const PERMISSIONS = [
  ['assets.view', 'View assets'], ['contracts.view', 'View contracting'], ['contracts.edit', 'Edit contracting'],
  ['engines.view', 'View calculation engines'], ['engines.edit', 'Edit calculation engines'],
  ['statements.view', 'View statements'], ['statements.edit', 'Save statements'],
  ['statements.review', 'Review VDPs'], ['statements.release', 'Push VDPs to providers'], ['statements.respond', 'Reply to provider questions'],
  ['invoices.view', 'View invoices'], ['invoices.edit', 'Prepare and export invoices'],
  ['users.manage', 'Manage user accounts'], ['settings.manage', 'Manage application settings'],
].map(([id, label]) => ({ id, label }));
export const ALL_PERMISSIONS = PERMISSIONS.map((row) => row.id);
export const permissionsFor = (user) => user?.role === 'staff' ? user.owner ? ALL_PERMISSIONS : user.permissions ?? ALL_PERMISSIONS : [];
export const can = (user, permission) => permissionsFor(user).includes(permission);
export const divisionAllowed = (user, id) => user.divisionIds == null || user.divisionIds.includes(id);
export const publicUser = (user) => ({ id: user.id, username: user.username, displayName: user.displayName, role: user.role,
  permissions: permissionsFor(user), divisionIds: user.divisionIds ?? null, active: user.active !== false,
  mustChangePassword: !!user.mustChangePassword, authVersion: user.authVersion || 0, owner: !!user.owner });

export function validateStaff(input) {
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!displayName || displayName.length > 120) throw new RevisionError('Enter a name up to 120 characters.');
  if (!Array.isArray(input.permissions) || input.permissions.some((value) => !ALL_PERMISSIONS.includes(value))) throw new RevisionError('Choose valid staff permissions.');
  const permissions = [...new Set(input.permissions)];
  for (const section of ['contracts', 'engines', 'statements', 'invoices']) if (permissions.includes(`${section}.edit`) && !permissions.includes(`${section}.view`)) permissions.push(`${section}.view`);
  if (permissions.some(value => ['statements.review', 'statements.release', 'statements.respond'].includes(value)) && !permissions.includes('statements.view')) permissions.push('statements.view');
  const divisionIds = input.divisionIds === null ? null : Array.isArray(input.divisionIds) && input.divisionIds.every((id) => /^[a-f\d]{24}$/.test(id)) ? [...new Set(input.divisionIds)] : undefined;
  if (divisionIds === undefined || (divisionIds && !divisionIds.length)) throw new RevisionError('Choose all divisions or at least one division.');
  if (permissions.includes('users.manage') && divisionIds !== null) throw new RevisionError('User administrators need access to all divisions.');
  if (typeof input.active !== 'boolean') throw new RevisionError('Choose the account status.');
  return { displayName, permissions, divisionIds, active: input.active };
}

export function staffPermission(request) {
  const path = request.originalUrl.split('?')[0], write = !['GET', 'HEAD'].includes(request.method);
  if (/^\/api\/staff\/users(?:\/|$)/.test(path)) return ['users.manage'];
  if (/^\/api\/staff\/settings(?:\/|$)/.test(path)) return ['settings.manage'];
  if (/^\/api\/staff\/source-sync(?:\/|$)/.test(path)) return ['settings.manage'];
  if (/\/providers\/[^/]+\/account$/.test(path)) return ['users.manage'];
  if (path === '/api/staff/divisions') return [];
  if (path.includes('/pay-cycles')) return ['statements.view'];
  if (/\/invoicing(?:\/|$)/.test(path)) return [write || path.endsWith('/export') ? 'invoices.edit' : 'invoices.view'];
  if (write && /\/statement-reviews$/.test(path)) return ['statements.review'];
  if (write && /\/statement-runs$/.test(path)) return ['statements.edit', 'statements.review'];
  if (write && /\/statement-holidays$/.test(path)) return ['statements.edit', 'statements.review'];
  if (write && /\/statement-(?:hours-corrections|adjustments|tickets|standby)$/.test(path)) return ['statements.edit', 'statements.review'];
  if (write && /\/statement-releases(?:\/[^/]+\/(?:recall|reopen))?$/.test(path)) return ['statements.release'];
  if (write && /\/statement-questions(?:\/|$)/.test(path)) return ['statements.respond'];
  if (path.includes('/statement')) return [write ? 'statements.edit' : 'statements.view'];
  if (path.includes('/contracting') || /\/profiles\/[^/]+\/[^/]+\/contracts(?:\/hours)?$/.test(path)) return [write ? 'contracts.edit' : 'contracts.view'];
  if (path.includes('/calculation-engine') || path.includes('/contract-hours')) {
    if (write) return /\/(versions|revisions)$/.test(path) && request.body?.terms?.profileContract === true && (request.body?.providerId || request.body?.operatorId) ? ['contracts.edit', 'engines.edit'] : ['engines.edit'];
    return ['engines.view', 'contracts.view'];
  }
  if (/\/divisions\/[^/]+\/(directory|providers|operators)(\/|$)/.test(path)) return ['assets.view'];
  return null;
}
