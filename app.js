import { ORLANDO } from './db/orlando-fuel.js';
import express from 'express';
import session from 'express-session';
import { verifyPassword } from './auth/passwords.js';
import { fileURLToPath } from 'node:url';
import { currentCalendarDate, FIRST_SCHEDULE_YEAR, LAST_SCHEDULE_YEAR, summarizePayCycles, validateScheduleYear } from './domain/pay-cycles.js';
import { historyStartDate, reportingPeriod } from './domain/warehouse-performance.js';
import { calculationEngineView, readCalculationDocument } from './domain/calculation-engine.js';
import { activeProviderEngine, RevisionError, validateTermsDate } from './domain/calculation-revisions.js';
import { assignmentVerification, contractHoursView } from './domain/contract-hours-amendments.js';
import { compareCompassHours, reviewedScheduleFor } from './domain/division13-contract-hours.js';
import { registerStatementRoutes } from './statement-routes.js';
import { FUEL_BENCHMARKS } from './domain/fuel-rules.js';
import { directoryPayees, isIndependentGroup } from './domain/payees.js';
import { contractStatus, profileOwners, profileStatus } from './domain/profile-contracts.js';
import { registerContractingRoutes } from './contracting/routes.js';
import { publicUser, can, divisionAllowed, staffPermission } from './auth/access.js';
import { registerAccountRoutes } from './auth/account-routes.js';
import { registerSourceSyncRoutes } from './source-sync-routes.js';
import { registerInvoiceRoutes } from './invoice-routes.js';
import { reconcileProviderHandovers } from './domain/provider-handovers.js';
import { originPolicy, untrustedCrossSite } from './auth/request-origin.js';
import { loginThrottle } from './auth/login-throttle.js';
import { SOURCE_RECORD_ENCODING } from './db/source-record-codec.js';
import { scopedDivisionDirectory } from './domain/workspace-scope.js';

const legacySessionName = 'compass_finance.sid';
const sessionAction = (request, action) => new Promise((resolve, reject) => {
  request.session[action]((error) => error ? reject(error) : resolve());
});

function requireStaff(request, response, next) {
  if (!request.session.user) return response.status(401).json({ message: 'Please sign in to continue.' });
  if (request.session.user.role !== 'staff') return response.status(403).json({ message: 'This page is available to staff only.' });
  next();
}

export function createApp({ database, sessionSecret, sessionStore, production = false, allowedOrigins = [], divisionDirectory, warehouse, contractHours, fuelPrices, introVideo, sourceSync, pivitRecollection, enabledDivisionCodes = null, now = () => new Date() }) {
  if (enabledDivisionCodes) divisionDirectory = scopedDivisionDirectory(divisionDirectory, enabledDivisionCodes);
  if (!sessionSecret || sessionSecret.length < 32) {
    throw new Error('SESSION_SECRET must contain at least 32 characters.');
  }
  const app = express();
  if (production && !sessionStore) throw new Error('Production requires persistent session storage.');
  if (production) app.set('trust proxy', 1);
  // Separate the partitioned cookie from legacy unpartitioned sessions: browsers
  // can otherwise send both under one name and select the stale session first.
  const sessionName = production ? '__Host-compass_finance.sid' : legacySessionName;
  const cookieOptions = { path: '/', httpOnly: true, sameSite: production ? 'none' : 'strict', secure: production, ...(production ? { partitioned: true } : {}) };
  const clearSessionCookie = (response) => {
    response.clearCookie(sessionName, cookieOptions);
    if (production) response.clearCookie(legacySessionName, { path: '/', httpOnly: true, sameSite: 'none', secure: true });
  };
  app.disable('x-powered-by');
  app.use('/api', originPolicy(allowedOrigins, production));
  if (production) app.use('/api/auth/login', loginThrottle());
  app.use('/api', (request, response, next) => {
    response.set('Cache-Control', 'no-store');
    response.set('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use((request,response,next) => (request.path.includes('/contracting/') || request.path.includes('/invoicing') || request.path.endsWith('/statement-tickets') || request.path.startsWith('/api/contract-sign/') ? express.json({ limit: '2mb' }) : express.json({ limit: request.path.endsWith('/statement-releases') ? '128kb' : '32kb' }))(request,response,next));
  app.use(session({
    name: sessionName,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    ...(sessionStore ? { store: sessionStore } : {}),
    cookie: { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 },
  }));

  // Reload account access on every request; session copies cannot retain revoked
  // permissions or survive a password reset/deactivation.
  app.use('/api', async (request, response, next) => {
    try {
      const sessionUser = request.session.user;
      if (sessionUser) {
        const current = await database.findUser(sessionUser.username, sessionUser.role);
        if (!current || current.id !== sessionUser.id || current.active === false || (current.authVersion || 0) !== (sessionUser.authVersion || 0)) {
          await sessionAction(request, 'destroy');
          clearSessionCookie(response);
          return response.status(401).json({ message: 'Your account access changed. Please sign in again.' });
        }
        request.session.user = publicUser(current);
      }
      const path = request.originalUrl.split('?')[0].toLowerCase();
      if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && untrustedCrossSite(request)) return response.status(403).json({ message: 'Save changes from Compass Finance.' });
      if (!['GET', 'HEAD'].includes(request.method) && (/^\/api\/(auth\/change-password|staff\/(users|settings))/.test(path) || /\/providers\/[^/]+\/account$/.test(path)) && !request.is('application/json')) return response.status(400).json({ message: 'Send account changes as JSON.' });
      if (request.session.user?.mustChangePassword && !['/api/auth/session', '/api/auth/logout', '/api/auth/change-password', '/api/auth/login', '/api/health'].includes(path) && !path.startsWith('/api/contract-sign/')) return response.status(403).json({ message: 'Change your temporary password before continuing.', code: 'password_change_required' });
      if (path.startsWith('/api/staff/')) {
        const user = request.session.user;
        if (!user) return response.status(401).json({ message: 'Please sign in to continue.' });
        if (user.role !== 'staff') return response.status(403).json({ message: 'This page is available to staff only.' });
        const permission = staffPermission(request);
        if (permission === null || (permission.length && !permission.some((value) => can(user, value)))) return response.status(403).json({ message: 'Your account does not have permission for this action.' });
        const division = path.match(/^\/api\/staff\/divisions\/([^/]+)/)?.[1];
        if (division && !divisionAllowed(user, decodeURIComponent(division).toLowerCase())) return response.status(403).json({ message: 'This division is outside your assigned access.' });
        if (division && enabledDivisionCodes && !(await divisionDirectory.listDivisions()).some(row => row.id === decodeURIComponent(division).toLowerCase())) return response.status(404).json({ message: 'This division is currently paused in Finance.' });
      }
      if (path.startsWith('/api/provider/')) {
        if (!request.session.user) return response.status(401).json({ message: 'Please sign in.' });
        if (request.session.user.role !== 'provider') return response.status(403).json({ message: 'Provider access is required.' });
      }
      next();
    } catch (error) { next(error); }
  });

  const refreshSession = async (request, user) => {
    await sessionAction(request, 'regenerate'); request.session.user = user; await sessionAction(request, 'save');
  };
  registerAccountRoutes(app, { database, divisionDirectory, warehouse, now, refreshSession });
  registerSourceSyncRoutes(app, sourceSync);
  registerInvoiceRoutes(app, { database, divisionDirectory, warehouse, sourceSync, now });

  app.get('/api/health', (request, response) => {
    response.json({ name: 'Compass Finance', status: 'ok', mode: database.mode, sourceRecordEncoding: database.storageLayout === 'collections-v2' ? 'current-gzip-v1' : SOURCE_RECORD_ENCODING,
      ...(database.storageLayout ? { storageLayout: database.storageLayout, sourceRetention: database.storageLayout === 'collections-v2' ? 'current_results' : 'legacy' } : {}) });
  });

  app.get('/api/auth/session', (request, response) => {
    response.json({ user: request.session.user || null, mode: database.mode });
  });

  app.post('/api/auth/login', async (request, response) => {
    const { username, password, role } = request.body || {};
    if (typeof username !== 'string' || !username.trim() || username.length > 100 ||
        typeof password !== 'string' || !password || password.length > 256 ||
        !['staff', 'provider'].includes(role)) {
      return response.status(400).json({ message: 'Choose a portal and enter your username and password.' });
    }
    const user = await database.findUser(username.trim().toLowerCase(), role);
    if (!user || user.active === false || !(await verifyPassword(password, user.passwordHash))) {
      return response.status(401).json({ message: 'The username or password is incorrect for this portal.' });
    }
    await sessionAction(request, 'regenerate');
    request.session.user = publicUser(user);
    await sessionAction(request, 'save');
    if (production) response.clearCookie(legacySessionName, { path: '/', httpOnly: true, sameSite: 'none', secure: true });
    response.json({ user: request.session.user });
  });

  app.post('/api/auth/logout', async (request, response) => {
    await sessionAction(request, 'destroy');
    clearSessionCookie(response);
    response.status(204).end();
  });

  app.get('/api/staff/divisions', async (request, response) => {
    if (!request.session.user) return response.status(401).json({ message: 'Please sign in to continue.' });
    if (request.session.user.role !== 'staff') {
      return response.status(403).json({ message: 'Division access is available to staff only.' });
    }
    try {
      if (!divisionDirectory) throw new Error('Division directory unavailable.');
      const divisions = await divisionDirectory.listDivisions();
      response.json({ divisions: divisions.filter((division) => divisionAllowed(request.session.user, division.id)), refreshedAt: new Date().toISOString() });
    } catch {
      // Never return driver error details or source connection credentials.
      response.status(503).json({ message: 'We could not load the division directory. Please try again shortly.' });
    }
  });

  app.get('/api/portal/:role', (request, response) => {
    const user = request.session.user;
    if (!user) return response.status(401).json({ message: 'Please sign in to continue.' });
    if (user.role !== request.params.role) {
      return response.status(403).json({ message: 'This account does not have access to that portal.' });
    }
    response.json({ user, mode: database.mode, paymentsEnabled: false });
  });

  app.get('/api/staff/pay-cycles/source', requireStaff, (request, response) => {
    response.sendFile(fileURLToPath(new URL('../Documents/2026 Vendor Payment Schedule.pdf', import.meta.url)));
  });

  app.get('/api/staff/pay-cycles', requireStaff, async (request, response) => {
    const asOf = currentCalendarDate(now());
    const input = request.query.year;
    const year = input === undefined ? Math.max(FIRST_SCHEDULE_YEAR, Number(asOf.slice(0, 4)))
      : typeof input === 'string' && /^\d{4}$/.test(input) ? Number(input) : NaN;
    try { validateScheduleYear(year); } catch {
      return response.status(400).json({ message: `Choose a year from ${FIRST_SCHEDULE_YEAR} to ${LAST_SCHEDULE_YEAR}.` });
    }
    try {
      const schedule = await database.getPayCycleSchedule(year);
      response.json({ ...schedule, asOf, summary: summarizePayCycles(schedule.cycles, asOf), firstYear: FIRST_SCHEDULE_YEAR, lastYear: LAST_SCHEDULE_YEAR });
    } catch {
      response.status(503).json({ message: 'The shared payment calendar is unavailable. Please try again shortly.' });
    }
  });

  async function engineProviders(division) {
    const period = reportingPeriod({}, now(), division.serviceType);
    const directory = await warehouse.directory(division.id, period, period);
    if (!directory) throw new RevisionError('Providers are unavailable in this division.', 404);
    await reconcileProviderHandovers(database, division, directory, now());
    return directory.providers.filter((row) => !isIndependentGroup(row.name, division.code)).map(({ id, name }) => ({ id, name }));
  }
  async function providerScope(division, value) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) throw new RevisionError('Choose a valid provider.');
    const providerId = value.toLowerCase();
    if (!(await engineProviders(division)).some((row) => row.id === providerId)) throw new RevisionError('This provider is not available in this division.', 404);
    return providerId;
  }
  async function contractScope(division, input) {
    if (input?.providerId && input?.operatorId) throw new RevisionError('Choose one contract owner.');
    if (!input?.operatorId) return { providerId: await providerScope(division, input?.providerId), operatorId: null };
    if (typeof input.operatorId !== 'string' || !/^[a-f\d]{24}$/i.test(input.operatorId)) throw new RevisionError('Choose a valid operator.');
    const period = reportingPeriod({}, now(), division.serviceType), directory = await warehouse.directory(division.id, period, period);
    const operatorId = input.operatorId.toLowerCase();
    if (!directory || !directoryPayees(directory, division).some((row) => row.type === 'operator' && row.id === operatorId)) throw new RevisionError('This operator does not have an individual contract profile in this division.', 404);
    return { providerId: null, operatorId };
  }
  const calculationRead = (sourceDocument = false) => async (request, response) => {
    const { divisionId, documentId } = request.params;
    if (!/^[a-f\d]{24}$/i.test(divisionId)) return response.status(400).json({ message: 'Choose a valid division.' });
    const today = currentCalendarDate(now());
    let on;
    try { on = validateTermsDate(request.query.on === undefined ? today : request.query.on); }
    catch (error) { return response.status(400).json({ message: error.message }); }
    try {
      const division = (await divisionDirectory.listDivisions()).find((record) => record.id === divisionId.toLowerCase());
      if (!division) return response.status(404).json({ message: 'This division is no longer available.' });
      const library = await database.getCalculationLibrary();
      if (!sourceDocument) {
        const scope = await contractScope(division, request.query);
        return response.json(calculationEngineView(library, division, { revisions: await database.getCalculationRevisions(), on, today, ...scope }));
      }
      const content = await readCalculationDocument(library, division, documentId);
      if (!content) return response.status(404).json({ message: 'This document is not available in the selected division.' });
      response.type('application/pdf').set('Content-Disposition', 'inline').send(content);
    } catch (error) {
      if (error instanceof RevisionError) return response.status(error.status).json({ message: error.message });
      response.status(503).json({ message: sourceDocument ? 'This source document is unavailable or has changed and needs review.' : 'The calculation library is unavailable. Please try again shortly.' });
    }
  };
  app.get('/api/staff/divisions/:divisionId/calculation-engine', requireStaff, calculationRead());
  app.get('/api/staff/divisions/:divisionId/profiles/:kind/:recordId/contracts', requireStaff, async (request, response) => {
    try {
      const { divisionId, recordId, kind } = request.params;
      if (!['providers', 'operators'].includes(kind) || ![divisionId, recordId].every((value) => /^[a-f\d]{24}$/i.test(value))) throw new RevisionError('Choose a valid provider or operator profile.');
      const division = (await divisionDirectory.listDivisions()).find((row) => row.id === divisionId.toLowerCase());
      if (!division) throw new RevisionError('This division is unavailable.', 404);
      const today = currentCalendarDate(now()), on = validateTermsDate(request.query.on || today), period = reportingPeriod({}, now(), division.serviceType);
      const directory = await warehouse.directory(division.id, period, period);
      const context = directory && profileOwners(directory, division, kind, recordId.toLowerCase());
      if (!context) throw new RevisionError('This profile is unavailable in this division.', 404);
      const owner = request.query.owner ? context.owners.find((row) => row.key === request.query.owner) : context.owners[0];
      if (request.query.owner && !owner) throw new RevisionError('Choose a contract owner from this profile.', 404);
      await reconcileProviderHandovers(database, division, directory, now());
      const [library, revisions] = await Promise.all([database.getCalculationLibrary(), database.getCalculationRevisions()]);
      const contracts = owner && database.getContractingState ? (await database.getContractingState()).contracts.filter((row) => row.division.id === division.id && row.payee.id === owner.id && row.payee.type === owner.type).map((row) => ({ id: row.id, number: row.number, status: row.status, effectiveDate: row.effectiveDate, contractor: row.contractor, profileSync: row.profileSync })) : [];
      const compassWeek = owner && division.code === 'DIV_13' ? await warehouse.compassContractWeek?.(division, owner, on, directory) : null;
      const hoursAmendments = owner?.type === 'provider' && division.serviceType !== 'uber'
        ? { ...contractHoursView(revisions, division.id, owner.id, on), timezone: division.timezone } : null;
      const signedSchedule = compassWeek && reviewedScheduleFor(division, owner, on, revisions);
      const comparison = compassWeek && hoursAmendments && compareCompassHours({
        compass: compassWeek, signed: signedSchedule, amendment: hoursAmendments.current,
        profileHours: activeProviderEngine(revisions, division.id, owner.id, on)?.terms.contractCore?.weeklyHours,
      });
      if (comparison) comparison.verification = assignmentVerification(compassWeek, comparison, hoursAmendments);
      response.json({ ...context, contracts, owner: owner || null, status: owner ? contractStatus(library, revisions, division, owner, on) : null,
        ...(compassWeek ? { compassWeek, signedSchedule, comparison } : {}),
        hoursAmendments,
        view: owner ? calculationEngineView(library, division, { revisions, on, today, providerId: owner.type === 'provider' ? owner.id : null, operatorId: owner.type === 'operator' ? owner.id : null }) : null });
    } catch (error) { response.status(error instanceof RevisionError ? error.status : 503).json({ message: error instanceof RevisionError ? error.message : 'Profile contracts are temporarily unavailable.' }); }
  });
  app.post('/api/staff/divisions/:divisionId/profiles/providers/:recordId/contracts/hours', requireStaff, async (request, response) => {
    if (!request.is('application/json') || untrustedCrossSite(request)) return response.status(403).json({ message: 'Save changes from the Compass Finance staff portal.' });
    try {
      const { divisionId, recordId } = request.params;
      if (![divisionId, recordId].every(value => /^[a-f\d]{24}$/i.test(value))) throw new RevisionError('Choose a valid provider profile.');
      const division = (await divisionDirectory.listDivisions()).find(row => row.id === divisionId.toLowerCase());
      if (!division) throw new RevisionError('This division is unavailable.', 404);
      const period = reportingPeriod({}, now(), division.serviceType);
      const directory = await warehouse.directory(division.id, period, period);
      const context = directory && profileOwners(directory, division, 'providers', recordId.toLowerCase());
      const owner = context?.owners.find(row => row.type === 'provider' && row.id === recordId.toLowerCase());
      if (!owner) throw new RevisionError('This provider is unavailable in this division. Group hours cannot be assigned to independent operators.', 404);
      const saved = await database.saveContractHoursAmendment({ division, providerId: owner.id, input: request.body, actor: request.session.user, now: now() });
      response.status(201).json({ revisionId: saved.id, effectiveFrom: saved.effectiveFrom });
    } catch (error) {
      response.status(error instanceof RevisionError ? error.status : 503).json({ message: error instanceof RevisionError ? error.message : 'The amendment could not be saved. Existing history was retained. Please try again.' });
    }
  });
  app.get('/api/staff/divisions/:divisionId/calculation-engine/fuel-prices', requireStaff, async (request, response) => {
    try {
      if (!/^[a-f\d]{24}$/i.test(request.params.divisionId)) throw new RevisionError('Choose a valid division.');
      if (request.query.benchmark !== ORLANDO && !FUEL_BENCHMARKS.some((row) => row.id === request.query.benchmark)) throw new RevisionError('Choose a supported fuel benchmark.');
      const from = validateTermsDate(request.query.from), to = validateTermsDate(request.query.to);
      if (from > to || Date.parse(to) - Date.parse(from) > 370 * 86400000) throw new RevisionError('Choose up to one year of fuel prices.');
      if (!(await divisionDirectory.listDivisions()).some((row) => row.id === request.params.divisionId.toLowerCase())) throw new RevisionError('This division is unavailable.', 404);
      if (!fuelPrices) return response.status(503).json({ message: 'Fuel prices are unavailable.' });
      if (request.query.benchmark === ORLANDO) {
        const div = (await divisionDirectory.listDivisions()).find(row => row.id === request.params.divisionId.toLowerCase());
        if (div?.code !== 'DIV_6' || !fuelPrices.orlando) throw new RevisionError('Orlando prices are unavailable.',404);
        await fuelPrices.orlando.refresh();
        return response.json(await fuelPrices.orlando.load(from,to));
      }
      response.json(await fuelPrices.load(request.query.benchmark, from, to));
    } catch (error) { response.status(error instanceof RevisionError ? error.status : 503).json({ message: error instanceof RevisionError ? error.message : 'Fuel prices are temporarily unavailable.' }); }
  });
  app.post(['/api/staff/divisions/:divisionId/calculation-engine/documents/:documentId/revisions', '/api/staff/divisions/:divisionId/calculation-engine/engines/:documentId/versions', '/api/staff/divisions/:divisionId/calculation-engine/agreements/:documentId/versions'], requireStaff, async (request, response) => {
    const { divisionId, documentId } = request.params;
    if (!/^[a-f\d]{24}$/i.test(divisionId)) return response.status(400).json({ message: 'Choose a valid division.' });
    // Staff writes are JSON requests from this application, never cross-site forms.
    if (!request.is('application/json') || untrustedCrossSite(request)) return response.status(403).json({ message: 'Save changes from the Compass Finance staff portal.' });
    try {
      const division = (await divisionDirectory.listDivisions()).find((record) => record.id === divisionId.toLowerCase());
      if (!division) return response.status(404).json({ message: 'This division is no longer available.' });
      const scope = await contractScope(division, request.body);
      const saved = await database.saveCalculationRevision({ division, documentId, input: { ...request.body, ...scope }, actor: request.session.user, now: now() });
      response.status(201).json({ revisionId: saved.id, effectiveFrom: saved.effectiveFrom });
    } catch (error) {
      if (error instanceof RevisionError) return response.status(error.status).json({ message: error.message });
      response.status(503).json({ message: 'The update could not be saved. Your existing versions were retained. Please try again.' });
    }
  });
  app.get('/api/staff/divisions/:divisionId/calculation-engine/providers', requireStaff, async (request, response) => {
    try {
      if (!/^[a-f\d]{24}$/i.test(request.params.divisionId)) throw new RevisionError('Choose a valid division.');
      const division = (await divisionDirectory.listDivisions()).find((row) => row.id === request.params.divisionId.toLowerCase());
      if (!division) throw new RevisionError('This division is unavailable.', 404);
      response.json({ providers: await engineProviders(division) });
    } catch (error) { response.status(error instanceof RevisionError ? error.status : 503).json({ message: error instanceof RevisionError ? error.message : 'Provider choices are unavailable.' }); }
  });
  app.post('/api/staff/divisions/:divisionId/calculation-engine/engines', requireStaff, async (request, response) => {
    try {
      if (!request.is('application/json') || untrustedCrossSite(request)) throw new RevisionError('Save engines from the staff portal.', 403);
      if (!/^[a-f\d]{24}$/i.test(request.params.divisionId)) throw new RevisionError('Choose a valid division.');
      const division = (await divisionDirectory.listDivisions()).find((row) => row.id === request.params.divisionId.toLowerCase());
      if (!division) throw new RevisionError('This division is unavailable.', 404);
      const engine = await database.createEngine({ division, input: request.body, actor: request.session.user, now: now() });
      response.status(201).json({ id: engine.id, effectiveFrom: engine.effectiveFrom });
    } catch (error) { response.status(error instanceof RevisionError ? error.status : 503).json({ message: error instanceof RevisionError ? error.message : 'The engine could not be created. Existing engines were retained.' }); }
  });
  app.get('/api/staff/divisions/:divisionId/calculation-engine/contract-hours', requireStaff, async (request, response) => {
    const { divisionId } = request.params;
    if (!/^[a-f\d]{24}$/i.test(divisionId)) return response.status(400).json({ message: 'Choose a valid division.' });
    try {
      if (!(await divisionDirectory.listDivisions()).some((division) => division.id === divisionId.toLowerCase())) return response.status(404).json({ message: 'This division is no longer available.' });
      const result = await contractHours.compare(divisionId.toLowerCase());
      if (!result) return response.status(404).json({ message: 'This division is no longer available.' });
      response.json(result);
    } catch { response.status(503).json({ message: 'The contracted-hours comparison is unavailable. Please try again shortly.' }); }
  });
  app.get('/api/staff/divisions/:divisionId/calculation-engine/documents/:documentId', requireStaff, calculationRead(true));

  const warehouseRead = (kind) => async (request, response) => {
    const { divisionId, recordId } = request.params;
    if (![divisionId, ...(recordId ? [recordId] : [])].every((value) => /^[a-f\d]{24}$/i.test(value))) return response.status(400).json({ message: 'Choose a valid division and profile.' });
    const page = request.query.page === undefined ? 1 : typeof request.query.page === 'string' && /^[1-9]\d{0,5}$/.test(request.query.page) ? Number(request.query.page) : NaN;
    if (!Number.isInteger(page)) return response.status(400).json({ message: 'Choose a valid trip page.' });
    const tripReference = request.query.trip;
    if (tripReference !== undefined && (typeof tripReference !== 'string' || !tripReference.length || tripReference.length > 200)) return response.status(400).json({ message: 'Choose a valid trip reference.' });
    try {
      if (!warehouse || !divisionDirectory) throw new Error('Warehouse unavailable.');
      const division = (await divisionDirectory.listDivisions()).find((record) => record.id === divisionId.toLowerCase());
      if (!division) return response.status(404).json({ message: 'This division is no longer available.' });
      const asOf = now();
      let period;
      try { period = reportingPeriod(request.query, asOf, division.serviceType); } catch (error) { return response.status(400).json({ message: error.message }); }
      const fullHistory = reportingPeriod({}, asOf, division.serviceType);
      const readCurrent = async () => kind === 'directory' ? await warehouse.directory(divisionId.toLowerCase(), period, fullHistory)
        : kind === 'adjustments' ? await warehouse.adjustments(divisionId.toLowerCase(), recordId.toLowerCase(), period, fullHistory)
        : kind === 'operator' ? await warehouse.operator(divisionId.toLowerCase(), recordId.toLowerCase(), period, page, fullHistory, tripReference)
          : await warehouse.provider(divisionId.toLowerCase(), recordId.toLowerCase(), period, fullHistory);
      const result = await readCurrent();
      if (!result) return response.status(404).json({ message: 'This division or profile is not available in the selected division.' });
      if (kind !== 'adjustments' && (result.providers?.length || result.operators?.length || result.provider || result.operator)) {
        const directory = kind === 'directory' ? result : await warehouse.directory(division.id, fullHistory, fullHistory);
        if (directory) {
          await reconcileProviderHandovers(database, division, directory, asOf);
          const [library, revisions] = await Promise.all([database.getCalculationLibrary(), database.getCalculationRevisions()]);
          const decorate = (record, type) => ({ ...record, contractStatus: profileStatus(directory, library, revisions, division, type, record.id, currentCalendarDate(asOf)) });
          if (result.providers) result.providers = result.providers.map((row) => decorate(row, 'providers'));
          if (result.operators) result.operators = result.operators.map((row) => decorate(row, 'operators'));
          if (result.provider) result.provider = decorate(result.provider, 'providers');
          if (result.operator) result.operator = decorate(result.operator, 'operators');
        }
      }
      response.json({ ...result, historyStartDate: historyStartDate(division.serviceType), asOf: currentCalendarDate(asOf) });
    } catch {
      response.status(503).json({ message: 'Warehouse data is unavailable. Please try again shortly.' });
    }
  };
  app.get('/api/staff/divisions/:divisionId/directory', requireStaff, warehouseRead('directory'));
  app.get('/api/staff/divisions/:divisionId/providers/:recordId', requireStaff, warehouseRead('provider'));
  app.get('/api/staff/divisions/:divisionId/operators/:recordId', requireStaff, warehouseRead('operator'));
  app.get('/api/staff/divisions/:divisionId/operators/:recordId/adjustments', requireStaff, warehouseRead('adjustments'));

  registerStatementRoutes(app, { requireStaff, database, divisionDirectory, warehouse, sourceSync, pivitRecollection, now });
  registerContractingRoutes(app, { requireStaff, database, divisionDirectory, warehouse, sourceSync, now, introVideo, enabledDivisionCodes });
  app.use('/api', (request, response) => response.status(404).json({ message: 'API route not found.' }));
  app.use((error, request, response, next) => {
    if (response.headersSent) return next(error);
    if (error.type === 'entity.parse.failed') {
      return response.status(400).json({ message: 'The request must contain valid JSON.' });
    }
    if (error.type === 'entity.too.large') {
      return response.status(413).json({ message: 'The request is too large.' });
    }
    // Avoid logging connection strings, passwords, or request bodies.
    console.error('Compass Finance could not complete an API request.');
    response.status(500).json({ message: 'Something went wrong. Please try again.' });
  });
  return app;
}
