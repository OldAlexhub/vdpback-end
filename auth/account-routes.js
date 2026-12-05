import { publicUser, PERMISSIONS } from './access.js';
import { RevisionError } from '../domain/calculation-revisions.js';
import { reportingPeriod } from '../domain/warehouse-performance.js';
import { isIndependentGroup } from '../domain/payees.js';
import { youtubeId } from '../contracting/intro-video.js';

export function registerAccountRoutes(app, { database, divisionDirectory, warehouse, now, refreshSession }) {
  const wrap = (handler) => async (req, res) => { try { await handler(req, res); } catch (error) { res.status(error instanceof RevisionError ? error.status : 503).json({ message: error instanceof RevisionError ? error.message : 'Account settings are temporarily unavailable. Please try again.' }); } };
  const divisions = async () => divisionDirectory ? divisionDirectory.listDivisions() : [];
  async function checkDivisions(input) { if (input.divisionIds != null) { const all = await divisions(); if (!Array.isArray(input.divisionIds) || input.divisionIds.some((id) => !all.some((row) => row.id === id))) throw new RevisionError('Choose divisions from the directory.'); } }
  app.post('/api/auth/change-password', wrap(async (req, res) => {
    if (!req.session.user) throw new RevisionError('Please sign in.', 401);
    const user = await database.changePassword(req.session.user, req.body, now());
    await refreshSession(req, user); res.json({ user });
  }));
  app.get('/api/staff/users', wrap(async (req, res) => res.json({ users: await database.listAccounts(), permissions: PERMISSIONS, divisions: await divisions() })));
  app.post('/api/staff/users', wrap(async (req, res) => { await checkDivisions(req.body); res.status(201).json(await database.createStaffAccount(req.body, req.session.user, now())); }));
  app.patch('/api/staff/users/:id', wrap(async (req, res) => { if (req.body.divisionIds !== undefined) await checkDivisions(req.body); res.json(await database.updateAccount(req.params.id, req.body, req.session.user, now())); }));
  app.post('/api/staff/users/:id/reset-password', wrap(async (req, res) => res.json(await database.resetAccountPassword(req.params.id, req.body.expectedVersion, req.session.user, now()))));
  app.get('/api/staff/settings', wrap(async (req, res) => res.json(await database.getSettings() || { version: 1, introVideo: { enabled: false, required: false, videoId: null } })));
  app.put('/api/staff/settings', wrap(async (req, res) => {
    const video = req.body.introVideo;
    if (!video || typeof video.enabled !== 'boolean' || typeof video.required !== 'boolean') throw new RevisionError('Choose whether to show and require the introduction.');
    const videoId = youtubeId(typeof video.url === 'string' ? video.url : video.videoId || '');
    if ((video.enabled || video.url) && !videoId) throw new RevisionError('Enter a valid YouTube video URL.');
    res.json(await database.saveSettings({ introVideo: { enabled: video.enabled, required: video.required, videoId } }, req.body.expectedVersion, req.session.user, now()));
  }));
  async function provider(req) {
    const { divisionId, providerId } = req.params;
    if (![divisionId, providerId].every((id) => /^[a-f\d]{24}$/.test(id))) throw new RevisionError('Choose a valid provider profile.');
    const division = (await divisions()).find((row) => row.id === divisionId);
    if (!division) throw new RevisionError('Division not found.', 404);
    const identity = await warehouse.providerIdentity(divisionId, providerId, reportingPeriod({}, now(), division.serviceType));
    if (!identity) throw new RevisionError('Provider not found in this division.', 404);
    if (isIndependentGroup(identity.name, division.code)) throw new RevisionError('This Big Star record groups independent operators and does not receive a shared provider login.');
    return identity;
  }
  const accountPath = '/api/staff/divisions/:divisionId/providers/:providerId/account';
  app.get(accountPath, wrap(async (req, res) => { const identity = await provider(req); res.json({ identity, account: await database.providerAccount(identity) }); }));
  app.post(accountPath, wrap(async (req, res) => { const identity = await provider(req); if (!identity.orionId || !identity.providerNumber) throw new RevisionError(identity.issue || 'The provider number is not available for this division.'); res.status(201).json(await database.createProviderAccount(identity, req.session.user, now())); }));
  app.get('/api/provider/profile', wrap(async (req, res) => {
    const user = await database.findUser(req.session.user.username, 'provider');
    const all = await divisions(), profiles = [];
    for (const link of user.links || []) {
      const division = all.find((row) => row.id === link.divisionId); if (!division) continue;
      const directory = await warehouse.directory(division.id, reportingPeriod({}, now(), division.serviceType));
      const profile = directory?.providers.find((row) => row.id === link.providerId);
      if (profile && !isIndependentGroup(profile.name, division.code)) profiles.push({ division: { id: division.id, name: division.name, code: division.code }, provider: { id: profile.id, name: profile.name, providerNumber: user.providerNumber || (/^\d+$/.test(user.username) ? user.username : null) } });
    }
    res.json({ user: publicUser(user), profiles });
  }));
}
