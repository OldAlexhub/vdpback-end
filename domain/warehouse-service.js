import { buildWarehouseSnapshot, operatorTrips, summarizePerformance, id } from './warehouse-performance.js';
import { adjustmentIdentities, buildOperatorAdjustments, buildVehicleTolls, moneyCents } from './operator-adjustments.js';
import { prepareSunpassTolls } from './sunpass-tolls.js';
import { prepareFastrakTolls } from './fastrak-tolls.js';
import { providerStatementData, financialRecordsForOperator } from './provider-statements.js';
import { calculateStatement } from './statement-calculation.js';
import { STANDARD_SERVICE_CODES } from './workspace-scope.js';
import { tuiActive } from './tui-settings.js';
import { fuelSettings } from './fuel-rules.js';
import { payeeDirectory, payeeOwnsFact } from './payees.js';
import { dartEligibleProviders } from './dart-eligibility.js';
import { providerIdentityLinks, providerRegistrationIds, resolveProviderIdentity } from './provider-identity.js';
import { createWorkGate } from './work-gate.js';
import { buildContractRouteOptions } from './contract-route-options.js';
import { providerRouteExceptions } from './provider-route-exceptions.js';
import { routeClosureEarnings } from './route-closure-earnings.js';
import { buildInvoiceEvidence } from './invoicing.js';
import { retainHistoricalTolls } from './retained-tolls.js';
import { priorTollVehicles } from './toll-ownership.js';
import { hasReportedService } from './statement-activity.js';
import { weeklyCompassHours } from './compass-weekly-hours.js';
import { mondayOf } from './division13-contract-hours.js';
import { plusDays } from './statement-inputs.js';
import { sourceHash, encodeSourceValue } from '../db/source-codec.js';

export function createWarehouseService({ source, financeSource, identitySource, fuelPrices, retainedTolls, clock = Date.now, compute, sourceSync, reportNamespace = 'reports-v1', sourceVersion = () => 0, isFreshRead = () => false, cacheMs = 30000 }) {
  const cache = new Map();
  const snapshotBudget = 8 * 1024 * 1024;
  const snapshots = createWorkGate(), statements = createWorkGate();
  const persist = (name, loader) => sourceSync ? sourceSync.reader(`${reportNamespace}:${name}`, loader, { materialized: true }) : loader;
  const loadFuelPrices = sourceSync ? sourceSync.reader('statement-fuel-prices-v1', ({ benchmark, from, to }) => fuelPrices?.load(benchmark, from, to), { lane: 'api' })
    : ({ benchmark, from, to }) => fuelPrices?.load(benchmark, from, to);
  const snapshotReport = 'snapshot-v2';
  const loadSnapshot = persist(snapshotReport, async ({ divisionId, period }) => {
    const raw = await source.loadSnapshot(divisionId, period);
    if (!raw) return null;
    const result = compute ? await compute('snapshot', { raw, period }) : payeeDirectory(buildWarehouseSnapshot(raw, period));
    const { resolveOperator, ...saved } = result;
    return saved;
  });
  function trim() {
    let bytes = [...cache.values()].reduce((sum, entry) => sum + (entry.bytes || 0), 0);
    for (const [key, entry] of cache) {
      if (cache.size <= 3 && bytes <= snapshotBudget) break;
      if (entry.completedAt !== null) { cache.delete(key); bytes -= entry.bytes || 0; }
    }
  }
  function detail(map, key, loader) {
    if (!map.has(key)) {
      const promise = loader().then(result => {
        if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024) map.delete(key);
        while (map.size > 4) map.delete(map.keys().next().value);
        return result;
      }).catch(error => { map.delete(key); throw error; });
      map.set(key, promise);
    }
    return map.get(key);
  }
  async function snapshot(divisionId, period, historyPeriod = period) {
    const key = `${divisionId}:${historyPeriod.from}:${historyPeriod.to}`;
    let entry = cache.get(key), storedEntry = false;
    // An unrelated live load may already be in the snapshot work queue. A
    // stored-only recalculation reads its persisted report without joining it.
    if (sourceSync?.isSavedOnly?.() && (!entry || entry.completedAt === null || entry.sourceVersion !== sourceVersion())) {
      const saved = await loadSnapshot({ divisionId, period: historyPeriod });
      if (saved) saved.resolveOperator = value => { const key = id(value); return Object.hasOwn(saved.operatorAliases || {}, key) ? saved.operatorAliases[key] : key; };
      entry = { completedAt: clock(), sourceVersion: sourceVersion(), promise: Promise.resolve(saved), trips: new Map(), adjustments: new Map() };
      storedEntry = true;
    }
    if (!storedEntry && (!entry || entry.completedAt !== null && (entry.refreshPending || clock() - entry.completedAt > cacheMs || entry.sourceVersion !== sourceVersion()))) {
      entry = { createdAt: clock(), completedAt: null, sourceVersion: sourceVersion(), fresh: isFreshRead(), trips: new Map(), adjustments: new Map() };
      entry.promise = snapshots(async () => {
        const result = await loadSnapshot({ divisionId, period: historyPeriod });
        if (result) result.resolveOperator = value => {
          const key = id(value); return Object.hasOwn(result.operatorAliases || {}, key) ? result.operatorAliases[key] : key;
        };
        return result;
      }).then(result => {
        entry.completedAt = clock(); entry.bytes = Buffer.byteLength(JSON.stringify(result));
        // An uncacheable report must not evict every smaller cached division.
        if (entry.bytes > snapshotBudget && cache.get(key) === entry) cache.delete(key);
        trim(); return result;
      }).catch((error) => { if (cache.get(key) === entry) cache.delete(key); throw error; });
      cache.set(key, entry);
    }
    else if (cache.get(key) === entry) { cache.delete(key); cache.set(key, entry); }
    const history = await entry.promise;
    await sourceSync?.track(`${reportNamespace}:${snapshotReport}`, { divisionId, period: historyPeriod }, history);
    // A cached-data load cannot satisfy a requested source verification. Wait
    // for it, then coalesce the fresh replacement instead of queuing duplicates.
    if (entry.refreshPending && isFreshRead()) {
      if (cache.get(key) === entry) cache.delete(key);
      return snapshot(divisionId, period, historyPeriod);
    }
    if (!history || period.from === historyPeriod.from && period.to === historyPeriod.to) return { data: history, entry, history };
    const facts = history.facts.filter((fact) => fact.date >= period.from && fact.date <= period.to);
    const events = history.events.filter((event) => event.date >= period.from && event.date <= period.to);
    // Membership and hasTripData always come from full division history. Only
    // performance totals change when a user narrows the reporting dates.
    const operators = history.operators.map((operator) => ({ ...operator, summary: summarizePerformance(facts.filter((fact) => fact.operatorId === operator.id), events.filter((event) => event.operatorId === operator.id)) }));
    const providers = history.providers.map((provider) => ({ ...provider, summary: summarizePerformance(facts.filter((fact) => fact.providerId === provider.id), events.filter((event) => event.providerId === provider.id)) }));
    return { data: { ...history, period, facts, events, providers, operators,
      unassignedRecords: facts.filter((fact) => !operators.some((operator) => operator.id === fact.operatorId)).length }, entry, history };
  }
  // One shared, on-demand check per enabled division. No timers, vendor
  // recollection, statement saves or full background reconciliation here.
  const activityChecks = new Map();
  const dartProviders = persist('dart-providers-v1', async ({ divisionId, goLinkId }) => {
    const ada = await source.loadDartProviderRoster(divisionId);
    const goLink = await source.loadDartProviderRoster(goLinkId);
    if (ada?.division.code !== 'DIV_3' || goLink?.division.code !== 'DIV_3GL') throw new Error('DART services unavailable.');
    const ids = providerRegistrationIds([...ada.links, ...goLink.links]).sort();
    const registrations = await identitySource.loadProviderRegistrations(ids);
    const eligibilities = await identitySource.loadContractHours(ids);
    return dartEligibleProviders(ada, goLink, registrations, eligibilities);
  });
  const service = {
    dartProviders,
    async checkProviderActivity(divisionId, history, cycle) {
      if (!sourceSync?.fresh || !source.loadPublishedActivity) return null;
      const key = [divisionId, history.from, history.to, cycle.id].join(':');
      const activityCheck = activityChecks.get(divisionId);
      if (activityCheck?.key === key && (activityCheck.running || clock() - activityCheck.started < 60000)) {
        return activityCheck.promise;
      }
      const last = activityCheck?.key === key ? activityCheck.signature : null;
      const check = { key, started: clock(), running: true, signature: last };
      activityChecks.set(divisionId, check);
      const from = cycle.startDate;
      check.promise = sourceSync.fresh(async () => {
        const activity = await source.loadPublishedActivity(divisionId, { from, to: history.to });
        const signature = sourceHash(encodeSourceValue(activity));
        if (signature !== last) {
          // Refresh the exact feeds consumed by statement(), then rebuild the
          // shared snapshot. Completed Compass weeks reuse stored results.
          await source.loadCalculationInputs(divisionId, { from, to: cycle.endDate });
          const report = await loadSnapshot({ divisionId, period: history });
          if (!report) throw new Error('Missing performance snapshot.');
          service.refresh(divisionId);
          check.signature = signature;
        }
        return { checkedAt: new Date(clock()).toISOString() };
      }, { include: (namespace, query) => !namespace.startsWith('compass-performance-') || query.period.to >= from })
        .catch(() => ({ stale: true })).finally(() => { check.running = false; });
      return check.promise;
    },
    async compassContractWeek(division, payee, on, directory) {
      const from = mondayOf(on), to = plusDays(from, 6);
      try {
        const load = () => Promise.all([source.loadMasterHistory(division.id), source.loadDivisionHourSettings(division.id)]);
        const { result: [revisions, master], checkedAt } = sourceSync?.withSourceChecks
          ? await sourceSync.withSourceChecks(load) : { result: await load(), checkedAt: new Date(clock()).toISOString() };
        return { ...weeklyCompassHours({ revisions, master }, division, payee, from, to, directory.operatorAliases), checkedAt };
      } catch {
        return { from, to, hours: null, reason: 'Compass master history is temporarily unavailable.', days: [], masterRevisions: [] };
      }
    },
    async prepareStatementCycle(divisionId, period, historyPeriod = period) {
      const prepared = await snapshot(divisionId, period, historyPeriod);
      if (!prepared.data) return null;
      // Only one cycle's large inputs are held, for the lifetime of this run.
      // Do not memoize failed reads: each provider must retain its own failure.
      const once = loader => { let pending; return () => pending ||= loader().catch(error => { pending = null; throw error; }); };
      const serviceFacts = prepared.data.facts.filter(hasReportedService);
      return { divisionId, period, historyPeriod, data: prepared.data, history: prepared.history,
        inputs: once(async () => await source.loadCalculationInputs?.(divisionId, period) || null),
        ...(prepared.data.division.code === 'DIV_6' && fuelPrices?.orlando
          ? { orlando: once(async () => fuelPrices.orlando.load(period.from, period.to)) } : {}),
        identities: once(async () => adjustmentIdentities(prepared.data, await source.loadAdjustmentLinks(prepared.data))),
        servicePayeeKeys: prepared.data.payees.filter(payee => serviceFacts.some(fact => payeeOwnsFact(payee, fact))).map(payee => `${payee.type}:${payee.id}`) };
    },
    async invoicing(divisionId, period) {
      const { data } = await snapshot(divisionId, period);
      if (!data || data.division.code !== 'DIV_13') return null;
      const [detail, reporting] = await Promise.allSettled([source.loadInvoiceInputs(divisionId, period), source.loadInvoiceReports(data)]);
      const batches = detail.status === 'fulfilled' ? detail.value : [];
      const reports = reporting.status === 'fulfilled' ? reporting.value : { unavailable: true };
      if (detail.status === 'rejected') reports.unavailableFields = [...(reports.unavailableFields || []), 'pivit'];
      return buildInvoiceEvidence(data, batches, reports);
    },
    async contractRoutes(divisionId, refresh = false) { return buildContractRouteOptions(await source.loadContractRoutes(divisionId, refresh)); },
    refresh(divisionId) {
      for (const [key, entry] of cache) if (key.startsWith(`${divisionId}:`)) {
        if (entry.completedAt !== null) cache.delete(key);
        else if (!entry.fresh) entry.refreshPending = true;
      }
    },
    async providerIdentity(divisionId, providerId, period) {
      const { data } = await snapshot(divisionId, period);
      const provider = data?.providers.find((row) => row.id === providerId);
      if (!provider) return null;
      const links = await source.loadProviderLinks(providerId);
      const ids = providerRegistrationIds(providerIdentityLinks(links, divisionId, providerId));
      let registrations = null;
      try { if (ids.length) registrations = await identitySource?.loadProviderRegistrations(ids); } catch { /* Keep the profile available; a failed source read cannot select a username. */ }
      return resolveProviderIdentity(data, providerId, links, registrations);
    },
    async statement(divisionId, providerId, period, historyPeriod = period, terms = [], operatorId = null, hoursAmendments = [], holidayCalculation = null, prepared = null, statementHoursCorrections = [], lynx = null) {
      if (prepared && (prepared.divisionId !== divisionId || prepared.period.from !== period.from || prepared.period.to !== period.to
        || prepared.historyPeriod.from !== historyPeriod.from || prepared.historyPeriod.to !== historyPeriod.to)) throw new Error('Statement cycle context does not match the selection.');
      const { data, history } = prepared || await snapshot(divisionId, period, historyPeriod);
      const payee = data?.payees.find((row) => row.type === (operatorId ? 'operator' : 'provider') && row.id === (operatorId || providerId));
      if (!payee) return null; // Big Star grouping providers cannot receive a consolidated draft.
      const operatorIds = operatorId ? new Set([operatorId]) : new Set(data.operators.filter((operator) => operator.providerId === providerId || history.facts.some((fact) => fact.providerId === providerId && fact.operatorId === operator.id)).map((row) => row.id));
      let financial = { status: 'unavailable', operators: [] };
      let leaseReferences = [], leaseReferencesAvailable = false;
      let leaseInput = { available: false, providerLinks: [], operatorLinks: [] };
      // Provider source links can include distinct Orion registrations for
      // several locations. Preserve them; the lease's source provider location
      // determines which registration belongs to this division.
      try {
        const owners = operatorId ? payee.sourceProviderIds : [providerId];
        leaseInput.providerLinks = (await Promise.all(owners.map((owner) => source.loadProviderLinks(owner)))).flat();
        leaseInput.linksAvailable = true;
      } catch { /* A missing identity must not block unrelated adjustments. */ }
      const reviewedHandover = operatorId && history.providerHandovers?.find(row =>
        row.operatorId === operatorId && row.ownershipEvidence?.independentFrom && period.from < row.effectiveFrom);
      if (reviewedHandover) {
        try { leaseInput.handoverProviderLinks = await source.loadProviderLinks(reviewedHandover.providerId); }
        catch { /* The independent lease still uses its verified owner where available. */ }
      }
      try {
        if (!financeSource) throw new Error('Financial source unavailable.');
        const identities = prepared ? await prepared.identities() : adjustmentIdentities(data, await source.loadAdjustmentLinks(data));
        leaseInput.operatorLinks = identities.filter((link) => link.kind === 'operator');
        const usedVehicles = new Set(data.facts.filter((fact) => operatorIds.has(fact.operatorId)).flatMap((fact) => [fact.vehicleId, ...(fact.vehicleIds || [])]).filter(Boolean));
        const tollVehicles = new Set(usedVehicles);
        if (data.division.code === 'DIV_13') {
          for (const id of priorTollVehicles(history, payee, period.from)) tollVehicles.add(id);
        }
        const previousTolls = data.division.code === 'DIV_13' ? await retainedTolls?.(divisionId, payee, period, [...usedVehicles]) || [] : [];
        const raw = prepareFastrakTolls(data, identities, prepareSunpassTolls(data, identities, retainHistoricalTolls(data, await financeSource.load({
          operatorIds: [...new Set(identities.filter((link) => link.kind === 'operator' && link.profiles.some((profile) => operatorIds.has(profile.entityId))).map((link) => link.sourceId))],
          vehicleIds: [...new Set(identities.filter((link) => link.kind === 'vehicle' && link.profiles.some((profile) => usedVehicles.has(profile.entityId))).map((link) => link.sourceId))], period,
          uberDriverIds: [...new Set(history.facts.filter((fact) => operatorIds.has(fact.operatorId) && fact.uberDriverUuid).map((fact) => fact.uberDriverUuid))],
          divisionCode: data.division.code,
          includeSunpassCoverage: data.division.code === 'DIV_13', retainedTransactionIds: previousTolls.map(row => row.reference),
          vehicleCodes: [...new Set(data.vehicles.filter((vehicle) => tollVehicles.has(vehicle.id)).map((vehicle) => vehicle.name))], includeLeaseReferences: true,
          vehiclePlates: [...new Set(data.vehicles.filter((vehicle) => tollVehicles.has(vehicle.id)).map((vehicle) => vehicle.plate).filter(Boolean))],
          leaseProviderIds: [...new Set(leaseInput.providerLinks.map((link) => String(link.orionId || '').trim()).filter(Boolean))],
          // The same dated operator history supplies independent leases and
          // provider attribution for scheduled duties without a trip upload.
          leaseOperatorIds: [...new Set(leaseInput.operatorLinks.filter((link) => link.profiles.some((profile) => operatorIds.has(profile.entityId))).map((link) => link.sourceId))],
          includeLeaseCharges: true,
        }), previousTolls)));
        leaseInput = { ...leaseInput, ...raw.leaseCharges, available: raw.leaseCharges?.available === true && leaseInput.linksAvailable === true };
        raw.vehicleTolls = buildVehicleTolls(data, identities, raw, history);
        // These expenses belong directly to the dated recipient. They need
        // no synthetic operator duty and must not repeat per operator.
        const fleetTolls = raw.vehicleTolls?.rows.filter(row => row.ownershipEvidence.fleet) || [];
        if (fleetTolls.length) raw.vehicleTolls.rows = raw.vehicleTolls.rows.filter(row => !row.ownershipEvidence.fleet);
        // A past assignment expands the search, never the recipient's access
        // to unresolved expenses for a vehicle outside their cycle.
        if (raw.vehicleTolls && tollVehicles.size > usedVehicles.size) {
          raw.vehicleTolls.reviewRecords = raw.vehicleTolls.reviewRecords.filter(row =>
            row.candidateVehicleIds.some(id => usedVehicles.has(id)));
        }
        financial = { status: 'available', fleetTolls, ...(raw.tollCoverage ? { tollCoverage: raw.tollCoverage } : {}), operators: [...operatorIds].map((id) => buildOperatorAdjustments(data, id, identities, financialRecordsForOperator(raw, data, history, identities, id), history)) };
        const providerVehicles = new Set(data.facts.filter((fact) => payeeOwnsFact(payee, fact)).flatMap((fact) => [fact.vehicleId, ...(fact.vehicleIds || [])]).filter(Boolean));
        leaseReferencesAvailable = raw.leaseReferencesAvailable === true;
        leaseReferences = data.vehicles.filter((vehicle) => providerVehicles.has(vehicle.id)).map((vehicle) => {
          const matching = (raw.leaseReferences || []).filter((row) => String(row.unit_id || '').split(' ')[0] === vehicle.name);
          const rates = new Set(matching.map((row) => moneyCents(row.lease_amount)));
          return { vehicleId: vehicle.id, vehicleName: vehicle.name, amountCents: matching.length && rates.size === 1 ? [...rates][0] : null,
            reportedAt: matching.map((row) => row.ingestion_date).filter(Boolean).sort().at(-1) || null, status: 'reference_only' };
        });
      } catch { /* Keep service activity available; missing financial data is never zero. */ }
      let inputs = null;
      try { inputs = prepared ? await prepared.inputs() : await source.loadCalculationInputs?.(divisionId, period) || null; } catch { /* Explicit gaps preserve the usable activity and adjustments. */ }
      if (lynx) inputs = { ...inputs, lynx };
      if (holidayCalculation) inputs = { ...inputs, holidayCalculation };
      if (data.division.type !== 'uber' && payee.type === 'provider' && data.division.code !== 'DIV_13'
          && (!STANDARD_SERVICE_CODES.includes(data.division.code) || terms.some(term => tuiActive(term.schedule)))
          && !(data.division.code === 'DIV_6' && terms.length && terms.every(t => t.schedule.id.startsWith('div6-')))) {
        let orionCommitments = { available: false, links: leaseInput.providerLinks || [], canonicalProviderIds: data.providers.map(row => row.id), snapshots: [], eligibilities: [] };
        try {
          if (!leaseInput.linksAvailable || !identitySource?.loadContractHourHistory) throw new Error();
          const ids = providerRegistrationIds(providerIdentityLinks(leaseInput.providerLinks, divisionId, providerId));
          orionCommitments = { ...orionCommitments, ...await identitySource.loadContractHourHistory(ids), available: true };
        } catch { /* Keep reported activity and known money; missing weekly targets block only dependent calculations. */ }
        inputs = { ...inputs, orionCommitments, hoursAmendments };
      }
      if (data.division.code === 'DIV_13') inputs = { ...inputs, hoursAmendments, statementHoursCorrections };
      const benchmarks = [...new Set(terms.map(({ schedule }) => fuelSettings(schedule)).filter((rule) => rule.mode !== 'off' && rule.benchmark).map((rule) => rule.benchmark))];
      const prices = await Promise.all(benchmarks.map(async (benchmark) => {
        try { return await loadFuelPrices({ benchmark, from: period.from, to: period.to }); } catch { return null; }
      }));
      if (data.division.code === 'DIV_6' && fuelPrices?.orlando && terms.some(({ schedule }) => fuelSettings(schedule).locationRequirement === 'Orlando')) {
        prices.push(await (prepared?.orlando ? prepared.orlando() : fuelPrices.orlando.load(period.from, period.to)));
      }
      const args = [{ ...providerStatementData(data, providerId, financial, payee, leaseInput), leaseReferences, leaseReferencesAvailable }, data, inputs, terms, prices.filter(Boolean), leaseInput];
      return compute ? compute('statement', args) : calculateStatement(...args);
    },
    async adjustments(divisionId, operatorId, period, historyPeriod = period) {
      const { data, entry, history } = await snapshot(divisionId, period, historyPeriod);
      if (!data?.operators.some((record) => record.id === operatorId)) return null;
      if (!financeSource) throw new Error('Orion financial records are not configured.');
      const key = `${operatorId}:${period.from}:${period.to}`;
      return detail(entry.adjustments, key, async () => {
        const identities = adjustmentIdentities(data, await source.loadAdjustmentLinks(data, operatorId));
        const usedVehicles = new Set(data.facts.filter(fact => fact.operatorId === operatorId).flatMap(fact => [fact.vehicleId,...(fact.vehicleIds || [])]).filter(Boolean));
        const raw = await financeSource.load({
          operatorIds: [...new Set(identities.filter((link) => link.kind === 'operator').map((link) => link.sourceId))],
          vehicleIds: [...new Set(identities.filter((link) => link.kind === 'vehicle').map((link) => link.sourceId))], period,
          uberDriverIds: [...new Set(history.facts.filter((fact) => fact.operatorId === operatorId && fact.uberDriverUuid).map((fact) => fact.uberDriverUuid))],
          divisionCode: data.division.code,
          vehicleCodes: [...new Set(data.vehicles.filter(vehicle => usedVehicles.has(vehicle.id)).map(vehicle => vehicle.name))],
          vehiclePlates: [...new Set(data.vehicles.filter(vehicle => usedVehicles.has(vehicle.id)).map(vehicle => vehicle.plate).filter(Boolean))],
        });
        return buildOperatorAdjustments(data, operatorId, identities, raw, history);
      });
    },
    async directory(divisionId, period, historyPeriod = period) {
      const { data } = await snapshot(divisionId, period, historyPeriod);
      if (!data) return null;
      const { providers, operators, vehicles, payees, providerHandovers, refreshedAt, unassignedRecords } = data;
      return { divisionId, period, providers, operators, vehicles, payees, providerHandovers, refreshedAt, unassignedRecords };
    },
    async provider(divisionId, providerId, period, historyPeriod = period, { analytics = false } = {}) {
      const { data, history } = await snapshot(divisionId, period, historyPeriod);
      const provider = data?.providers.find((record) => record.id === providerId);
      if (!provider) return null;
      const facts = data.facts.filter((fact) => fact.providerId === providerId);
      const events = data.events.filter((event) => event.providerId === providerId);
      // An operator's division-wide trip flag can include work for another provider.
      // Keep membership stable when the provider narrows the performance dates.
      const activity = new Map();
      for (const fact of history.facts) {
        if (fact.providerId !== providerId || !fact.operatorId || activity.get(fact.operatorId)) continue;
        activity.set(fact.operatorId, Boolean(fact.hasTripData || hasReportedService(fact)));
      }
      const operators = data.operators.filter(operator => operator.providerId === providerId || activity.has(operator.id)).map(operator => ({
        ...operator, currentAssignment: operator.providerId === providerId, hasProviderActivity: activity.get(operator.id) === true,
        summary: summarizePerformance(facts.filter((fact) => fact.operatorId === operator.id), events.filter((event) => event.operatorId === operator.id)),
      }));
      const report = { divisionId, period, provider, operators, unassignedRecords: facts.filter((fact) => !operators.some((operator) => operator.id === fact.operatorId)).length, refreshedAt: data.refreshedAt };
      if (analytics) {
        const days = new Map();
        for (const [kind, records] of [['facts', facts], ['events', events]]) for (const record of records) {
          if (!days.has(record.date)) days.set(record.date, { facts: [], events: [] });
          days.get(record.date)[kind].push(record);
        }
        report.daily = [...days.keys()].sort().map(date => {
          const day = days.get(date), summary = summarizePerformance(day.facts, day.events);
          return { date, completedTrips: summary.completedTrips, revenueHours: summary.revenueHours,
            otpPct: summary.otpPct, otpOnTime: summary.otpOnTime, otpEligible: summary.otpEligible,
            otpEstimated: summary.otpEstimated, otpPartial: !summary.otpCoverage.complete,
            lateToFirst: summary.lateToFirst, lateDeploy: summary.lateDeploy, closures: summary.closures };
        });
        const { pickupWindowMinutes, sparePickupOtpPopulation, lateToFirstGraceMinutes, lateDeployGraceMinutes } = data.division;
        report.standards = { pickupWindowMinutes, sparePickupOtpPopulation, lateToFirstGraceMinutes, lateDeployGraceMinutes };
        if (data.division.code === 'DIV_13' && source.loadRouteExceptions) {
          try {
            report.standards.exceptions = providerRouteExceptions(data, providerId, period, await source.loadRouteExceptions(divisionId));
          } catch { report.standards.exceptions = null; }
        }
      }
      return report;
    },
    async providerClosures(divisionId, providerId, period, historyPeriod, optionsForCycle) {
      const { history } = await snapshot(divisionId,period,historyPeriod);
      if (history?.division.code !== 'DIV_13' || !history.providers.some(row => row.id === providerId)) return null;
      return routeClosureEarnings({history,providerId,period,optionsForCycle,
        loadInputs: range => source.loadCalculationInputs(divisionId,range)});
    },
    async providerTrips(divisionId, providerId, operatorId, period, historyPeriod, currentFrom) {
      const { data, history, entry } = await snapshot(divisionId, period, historyPeriod);
      if (!data?.operators.some(row => row.id === operatorId && (row.providerId === providerId ||
        history.facts.some(fact => fact.providerId === providerId && fact.operatorId === operatorId)))) return null;
      // Scope *before* matching submissions, including when an operator has moved between providers.
      const facts = data.facts.filter(fact => fact.operatorId === operatorId && fact.providerId === providerId);
      if (!facts.length) return [];
      const load = async rows => {
        if (!rows.length) return [];
        const scoped = { ...data, facts: rows };
        return operatorTrips(scoped, operatorId, await source.loadTrips(scoped, operatorId), { includeTiming: false });
      };
      return detail(entry.trips, 'provider:' + [providerId, operatorId, period.from, period.to, currentFrom].join(':'), async () => {
        if (!currentFrom || !sourceSync?.fresh) return load(facts);
        const [earlier, current] = await Promise.all([
          load(facts.filter(row => row.date < currentFrom)),
          sourceSync.fresh(() => load(facts.filter(row => row.date >= currentFrom))),
        ]);
        return [...current, ...earlier];
      });
    },
    async operator(divisionId, operatorId, period, page = 1, historyPeriod = period, tripReference = null) {
      const { data, entry } = await snapshot(divisionId, period, historyPeriod);
      const operator = data?.operators.find((record) => record.id === operatorId);
      if (!operator) return null;
      const tripKey = `${operatorId}:${period.from}:${period.to}`;
      const trips = await detail(entry.trips, tripKey, () => source.loadTrips(data, operatorId).then(raw => operatorTrips(data, operatorId, raw)));
      const facts = data.facts.filter((fact) => fact.operatorId === operatorId);
      const events = data.events.filter((event) => event.operatorId === operatorId);
      const dates = [...new Set([...facts.map((fact) => fact.date), ...events.map((event) => event.date)])].sort().reverse();
      const daily = dates.map((date) => ({ date, routes: [...new Set(facts.filter((fact) => fact.date === date).map((fact) => fact.route))],
        outcomes: [...new Set(facts.filter((fact) => fact.date === date).map((fact) => fact.outcome).filter(Boolean))],
        summary: summarizePerformance(facts.filter((fact) => fact.date === date), events.filter((event) => event.date === date)),
      }));
      const pageSize = 50, pages = Math.max(1, Math.ceil(trips.length / pageSize));
      const focusedIndex = tripReference ? trips.findIndex(trip => trip.reference === tripReference) : -1;
      const currentPage = focusedIndex >= 0 ? Math.floor(focusedIndex / pageSize) + 1 : Math.min(page, pages);
      return { divisionId, period, operator, daily, events, sources: [...new Set(facts.map((fact) => fact.source))],
        trips: { rows: trips.slice((currentPage - 1) * pageSize, currentPage * pageSize), total: trips.length, completed: trips.filter((trip) => trip.status === 'performed').length, page: currentPage, pages, pageSize, focusedReference: focusedIndex >= 0 ? tripReference : null },
        refreshedAt: data.refreshedAt,
      };
    },
  };
  const invoice = persist('invoice-v3', args => service.invoicing(...args));
  const adjustments = persist('adjustments', args => service.adjustments(...args));
  return { ...service, adjustments: (...args) => adjustments(args), invoicing: (...args) => statements(() => invoice(args)), statement: (...args) => statements(() => service.statement(...args)) };
}
