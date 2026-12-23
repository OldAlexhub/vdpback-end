import mongoose from 'mongoose';
import { id } from '../domain/warehouse-performance.js';
import { UBER_FIELDS } from '../domain/uber-performance.js';
import { selectSqlRoster } from '../domain/warehouse-roster.js';
import { OTP_TRIP_FIELDS, compactPivitOtp, compactSnapshotOtp } from '../domain/compass-otp.js';

const fields = (paths) => Object.fromEntries(['_id', ...paths.split(/\s+/).filter(Boolean)].map((path) => [path, 1]));
const operatorFields = fields('name division provider employeeId mobile eligibilities active mergedInto');
const vehicleFields = fields('code division provider vin year make model plate active mergedInto uberVehicleUuid');
const assignmentFields = 'operator provider vehicle runCut runCutDay startTime endTime isExtra status lateToFirst lateDeploy scheduledServiceHours scheduledRevenueHours plannedRevenueHours providerWarning';
const actualFields = 'submission sourceDutyId runCutDay dutyStatus isExtra actualStartAt actualEndAt actualStartTime actualEndTime actualServiceHours actualRevenueHours actualLunchHours serviceHoursBasis revenueHoursBasis sourceFields.actualStartLocal sourceFields.actualEndLocal sourceFields.visionLunch.intervals.startAt sourceFields.visionLunch.intervals.endAt';
const metricFields = 'completedTrips reportedServiceHours reportedRevenueHours otpPct otpOnTimeCount otpEligibleCount otpOnTimeRequests otpEligibleRequests otpRepairPendingTrips otpBasis otpPopulation';
const componentFields = 'sourceRecordKey sourceDutyId sourceRow sourceRoute sourceFormat assignmentMode sourceServiceCompany sourceProvider matchedOperator matchedProvider matchedVehicle operationalOutcome';
const nested = (prefix, names) => names.split(' ').map((name) => `${prefix}.${name}`).join(' ');
const entryFields = fields(`division date source route sourceRouteCodes operationalOutcome updatedAt
  ${nested('metrics', metricFields)} ${nested('components', componentFields)} ${nested('components', metricFields)}
  ${nested('assignmentOverride', 'operator provider')} ${nested('components.assignmentOverride', 'operator provider')}
  ${nested('deployment', `${assignmentFields} canonicalRoute routeType runCutDays`)} ${nested('components.assignment', assignmentFields)}
  ${nested('deployment.assignments', `${assignmentFields} ${actualFields}`)}
  ${nested('actualOperations', actualFields)} ${nested('components.actualOperations', actualFields)}
  components.sourceFields.pivitDriverId ${nested('components.sourceFields.tripRecords', OTP_TRIP_FIELDS)}`);
const tripFields = `${OTP_TRIP_FIELDS} actualDropoffAt actualDropoffTime googleCalculatedMileage`;
const contractOperationsFields = fields(`division date source route sourceRouteCodes updatedAt
  ${nested('deployment', `${assignmentFields} canonicalRoute routeType runCutDays`)}
  ${nested('deployment.assignments', `${assignmentFields} ${actualFields}`)}
  ${nested('actualOperations', actualFields)} ${nested('components', componentFields)}
  ${nested('components.assignment', assignmentFields)} ${nested('components.actualOperations', actualFields)}`);

// Native driver reads only. No models, commands, indexes, writes, or raw client
// escape hatch. Every operational query includes the selected division.
export function createWarehouseSource({ uri, databaseName, sourceSync, sqlRoster, performanceSource, createClient = (connectionString, options) => new mongoose.mongo.MongoClient(connectionString, options) }) {
  let client;
  const objectId = (value) => new mongoose.mongo.ObjectId(value);
  const objectIds = (values) => [...new Set(values.filter(Boolean).map(id))].filter((value) => /^[a-f\d]{24}$/i.test(value)).map(objectId);
  async function readNative({ collection, filter, projection, limit, sort }) {
    if (!uri || !databaseName) throw new Error('Warehouse not configured.');
    client ||= createClient(uri, { appName: 'CompassFinance-read-only-profiles', retryWrites: false, readPreference: 'primary', maxPoolSize: 4, serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000, socketTimeoutMS: 15000 });
    const records = await client.db(databaseName).collection(collection).find(filter, { projection, maxTimeMS: 10000, ...(sort ? { sort } : {}) }).limit(sort ? limit : limit + 1).toArray();
    if (records.length > limit) throw new Error('Reporting range exceeds the read limit.');
    return records;
  }
  const syncedRead = sourceSync?.reader('mongo-warehouse-v1', readNative, {
    // The API replaces old full-range KPI reads. Retain their stored versions
    // and continue refreshing the narrow on-demand trip-ledger projections.
    shouldRefresh: query => !(performanceSource && query.collection === 'networkkpientries' && query.filter.date && query.projection['metrics.completedTrips']),
  });
  const read = (collection, filter, projection, limit = 25000, sort) => (syncedRead || readNative)({ collection, filter, projection, limit, ...(sort ? { sort } : {}) });
  const divisionForHours = division => read('divisions', { _id: division },
    fields(`code name type timezone thresholds.breakMinutes thresholds.revenueRatio ${nested('thresholds.routeBreakChanges', 'route effectiveDate breakMinutes paidBreakMinutes')}`), 1);
  const divisionThresholds = division => read('divisionthresholdchanges', { division }, fields('effectiveDate breakMinutes revenueRatio'));
  const providerHours = async division => division?.code === 'DIV_13'
    ? { providerHours: await performanceSource?.loadProviderHours?.(String(division._id)).catch(() => null) ?? null } : {};
  async function roster(collection, filter, projection) {
    if (!sqlRoster) return read(collection, filter, projection);
    const identities = await read(collection, filter, fields('division provider mergedInto active updatedAt'));
    if (!identities.length) return [];
    let selected = new Map();
    try {
      const rows = [];
      const sqlRows = input => sourceSync?.reuse ? sourceSync.reuse(() => sqlRoster.loadRoster(input)) : sqlRoster.loadRoster(input);
      if (filter.division) rows.push(...await sqlRows({ kind: collection, divisionId: id(filter.division) }));
      else {
        const ids = identities.map(row => id(row));
        for (let offset = 0; offset < ids.length; offset += 500) rows.push(...await sqlRows({ kind: collection, ids: ids.slice(offset, offset + 500).sort() }));
      }
      selected = selectSqlRoster(collection, identities, rows);
    } catch { /* A failed SQL check never blanks canonical assets. */ }
    const missing = identities.filter(row => !selected.has(id(row))).map(row => row._id);
    if (missing.length) {
      // Verify the complete fallback record now, including after a SQL outage.
      // Do not combine a new identity revision with an old cached full record.
      const fallback = () => read(collection, { _id: { $in: missing } }, projection);
      const records = await (sourceSync ? sourceSync.fresh(fallback) : fallback());
      for (const record of records) selected.set(id(record), record);
      if (missing.some(value => !selected.has(id(value)))) throw new Error('Canonical roster changed during the read. Please retry.');
    }
    return identities.map(row => selected.get(id(row)));
  }
  async function relatedRoster(collection, base, references, projection) {
    const records = new Map(base.map((record) => [id(record), record]));
    let wanted = [...references, ...base.map((record) => record.mergedInto)];
    for (let depth = 0; depth < 5; depth++) {
      const missing = objectIds(wanted.filter((value) => value && !records.has(id(value))));
      if (!missing.length) break;
      const related = await roster(collection, { _id: { $in: missing } }, projection);
      for (const record of related) records.set(id(record), record);
      wanted = related.map((record) => record.mergedInto);
    }
    return [...records.values()];
  }
  return Object.freeze({
    // Only the open cycle, using the same weekly Compass feeds as the
    // reporting snapshot. Check dated ledger and schedule revisions too.
    async loadPublishedActivity(divisionId, period) {
      if (!performanceSource) throw new Error('Compass performance is unavailable.');
      const division = objectId(divisionId);
      const [performance, ledgers, duties] = await Promise.all([
        performanceSource.load(divisionId, period),
        read('pivitdays', { division, serviceDate: { $gte: period.from, $lte: period.to }, publishedAt: { $ne: null } },
          fields('serviceDate publishedAt submission'), 31),
        read('runcutdays', { division, date: { $gte: new Date(period.from), $lt: new Date(Date.parse(period.to) + 86400000) } },
          fields('date updatedAt startTime endTime status disposition')),
      ]);
      return { performance, ledgers, duties };
    },
    async loadInvoiceInputs(divisionId, period) {
      // Dedicated Pivit projection for customer invoices. No fares are inferred
      // from trip costs, and no passenger identities or addresses are read.
      return read('pivitdays', { division: objectId(divisionId), serviceDate: { $gte: period.from, $lte: period.to }, publishedAt: { $ne: null } },
        fields(`serviceDate publishedAt collectedAt publicationWarning ${nested('trips', 'tripNumber googleCalculatedMileage numPassengers scheduledPUTime cancellationApprovalTime arriveAtPickupTime tripAcceptTime fareCollection.collectedAmount fareCollection.mediaType fareCollection.nonPaymentReason')} ${nested('publishedLedgerRows', 'operator provider runCutDay sourceDutyId sourceDriverId actualRevenueHours revenueHoursBasis')} ${nested('publishedLedgerRows.tripRecords', 'sourceTripId tripStatus googleCalculatedMileage passengerCount scheduledPickupAt cancellationApprovedAt noRiderFault actualPickupAt acceptedAt fareCollection.collectedAmount fareCollection.mediaType fareCollection.nonPaymentReason')}`), 31);
    },
    async loadInvoiceReports(snapshot) {
      const division = objectId(id(snapshot.division)), period = snapshot.period;
      const submissionIds = objectIds(snapshot.facts.filter(f => f.source !== 'pivit').map(f => f.submissionId));
      const names = ['submissions', 'incidents', 'feedback', 'feedbackSettings', 'feedbackTickets'];
      const results = await Promise.allSettled([
        submissionIds.length ? read('actualoperationssubmissions', { _id: { $in: submissionIds }, division, status: 'confirmed', removedAt: null },
          fields(`division source status removedAt confirmedAt ${nested('rows', 'date sourceDutyId runCutDay operator confirmedAction matchStatus supersededBy')} ${nested('rows.tripRecords', 'sourceTripId tripStatus inVehicleMiles googleCalculatedMileage passengerCount scheduledPickupAt cancellationApprovedAt noRiderFault actualPickupAt')}`), 1500) : [],
        read('safetytickets', { division, occurredDate: { $gte: period.from, $lte: period.to }, eventType: { $in: ['Accident', 'Incident'] } },
          fields('division ticketNumber occurredDate eventType operator operatorName vehicle vehicleName route location description preventability revision updatedAt eventKey'), 2000),
        read('customerserviceentries', { division, month: period.from.slice(0, 7) }, fields('division month complaints compliments updatedAt'), 2),
        // Only the reporting cutover is needed from shared source settings.
        read('settings', {}, fields('customerServiceTicketStartMonth'), 2),
        read('customerservicetickets', { division, receivedDate: { $gte: period.from, $lte: period.to } }, fields('division receivedDate kind validity revision updatedAt'), 2000),
      ]);
      // Each feed supports different invoice fields. A trip-detail outage must
      // not discard available safety or customer-feedback records (or vice versa).
      const reports = { unavailableFields: [] };
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') reports[names[index]] = result.value;
        else reports.unavailableFields.push(names[index]);
      });
      const vehicleIds = objectIds((reports.incidents || []).map(row => row.vehicle));
      try { reports.incidentVehicles = vehicleIds.length ? await read('vehicles', { _id: { $in: vehicleIds }, division }, fields('plate'), 2000) : []; }
      catch { reports.unavailableFields.push('incidentVehicles'); }
      return reports;
    },
    async loadContractRoutes(divisionId, refresh = false) {
      const load = async () => {
        const division = objectId(divisionId);
        const divisions = await read('divisions', { _id: division }, fields('code type timezone'), 1);
        if (!divisions.length) return null;
        const revisions = divisions[0].type === 'uber' ? [] : await read('masterruncutrevisions', { division, ownershipVersion: 1 },
          fields(`sequence recordedAt ${nested('assignments', 'assignmentId route routeType routeActive providerId operatorId daysOfWeek startTime endTime status weekdayTimes.day weekdayTimes.startTime weekdayTimes.endTime')} ${nested('assignments.weekdayOverrides', 'day fields providerId operatorId startTime endTime status')}`), 1, { sequence: -1 });
        return { division: divisions[0], revision: revisions[0] || null };
      };
      return refresh && sourceSync ? sourceSync.fresh(load) : load();
    },
    async loadDartProviderRoster(divisionId) {
      const division = objectId(divisionId);
      const [program] = await read('divisions', { _id: division }, fields('code'), 1);
      if (!['DIV_3', 'DIV_3GL'].includes(program?.code)) return null;
      const [operators, cuts, plans] = await Promise.all([
        read('operators', { division }, fields('provider')),
        read('runcuts', { division }, fields('provider weekdayOverrides.provider')),
        read('weeklysupplyplans', { division }, fields('provider')),
      ]);
      const providerIds = objectIds([...operators, ...cuts, ...plans, ...cuts.flatMap(row => row.weekdayOverrides || [])].map(row => row.provider));
      const providers = providerIds.length ? await read('providers', { _id: { $in: providerIds } }, fields('')) : [];
      const links = providers.length ? await read('rostersourcelinks', { kind: 'provider', 'profiles.entityId': { $in: objectIds(providers) } },
        fields('kind orionId profiles.entityId profiles.division')) : [];
      return { division: program, providers, links };
    },
    async loadProviderLinks(providerId) {
      return read('rostersourcelinks', { kind: 'provider', 'profiles.entityId': objectId(providerId) }, fields('kind orionId profiles.entityId profiles.division'), 30);
    },
    async loadMasterHistory(divisionId) {
      return read('masterruncutrevisions', { division: objectId(divisionId) }, fields(`sequence recordedAt effectiveAt baseline ownershipVersion ${nested('assignments', 'assignmentId routeId route routeType routeActive providerId operatorId providerOwnershipEstablished daysOfWeek startTime endTime status weekdayTimes.day weekdayTimes.startTime weekdayTimes.endTime')} ${nested('assignments.weekdayOverrides', 'day fields providerId operatorId providerOwnershipEstablished startTime endTime status')}`), 1500);
    },
    async loadRouteExceptions(divisionId) {
      const [division] = await read('divisions', { _id: objectId(divisionId) },
        fields(nested('thresholds.routeBreakChanges', 'route effectiveDate breakMinutes paidBreakMinutes revenueRatio')), 1);
      return division ? division.thresholds?.routeBreakChanges || [] : null;
    },
    async loadDivisionHourSettings(divisionId) {
      const division = objectId(divisionId);
      const [divisions, thresholds] = await Promise.all([divisionForHours(division), divisionThresholds(division)]);
      return divisions[0] ? { division: divisions[0], thresholds, ...await providerHours(divisions[0]) } : null;
    },
    async loadCalculationInputs(divisionId, period) {
      const division = objectId(divisionId);
      const dateRange = { $gte: period.from, $lte: period.to };
      const [master, revisions, updates, pivitDays, uberBatches, scheduledDays] = await Promise.all([
        this.loadContractHours(divisionId),
        this.loadMasterHistory(divisionId),
        read('weeklysupplyupdates', { division, weekStart: { $gte: new Date(period.from), $lt: new Date(Date.parse(period.to) + 86400000) } }, fields('provider weekStart weeklyHours active updatedAt')),
        read('pivitdays', { division, serviceDate: dateRange, publishedAt: { $ne: null } }, fields(`serviceDate publishedAt collectedAt publicationWarning submission ${nested('trips', 'tripNumber googleCalculatedMileage tripCurrentStatus')} ${nested('publishedLedgerRows', 'operator provider runCutDay sourceDutyId')} ${nested('publishedLedgerRows.tripRecords', 'sourceTripId tripStatus googleCalculatedMileage actualPickupAt actualDropoffAt')}`), 200),
        read('uberdailybatches', { division, serviceDate: dateRange }, fields(`location division serviceDate complete provisional collectedAt revision ${nested('paymentRecords', 'driverUuid transactionId kind component amount currency')}`), 200),
        read('runcutdays', { division, date: { $gte: new Date(period.from), $lt: new Date(Date.parse(period.to) + 86400000) } }, fields(`division date route runCut operator isExtra status disposition startTime endTime serviceHours revenueHours ${nested('actualReconciliation', 'provider operator scheduledStartTime scheduledEndTime dutyStatus actualStartAt actualEndAt actualServiceHours actualRevenueHours')} ${nested('actualReconciliation.baseline', 'operator startTime endTime status serviceHours revenueHours')}`)),
      ]);
      return { master, revisions, updates, pivitDays, uberBatches, scheduledDays };
    },
    async loadSnapshot(divisionId, period) {
      const division = objectId(divisionId);
      const divisions = await read('divisions', { _id: division }, fields('name code type timezone active pickupWindowMinutes sparePickupOtpPopulation lateToFirstGraceMinutes lateDeployGraceMinutes'), 1);
      if (!divisions.length) return null;
      const dateRange = { $gte: period.from, $lte: period.to };
      const performance = performanceSource && divisions[0].type !== 'uber' ? performanceSource.load(divisionId, period) : null;
      const end = new Date(period.to); end.setUTCDate(end.getUTCDate() + 1);
      const [operators, vehicles, entries, uberDays, issues, routes, rosterStates, compassPerformance] = await Promise.all([
        roster('operators', { division }, operatorFields), roster('vehicles', { division }, vehicleFields),
        Promise.resolve(performance).then(published => published ? read('networkkpientries', { division, date: dateRange }, contractOperationsFields)
          : read('networkkpientries', { division, date: dateRange }, entryFields).then(rows => compactPivitOtp(rows, divisions[0]))),
        read('uberdriverdays', { division, serviceDate: dateRange }, fields(`division location serviceDate driverUuid operator provider complete metrics.completedTrips ${nested('metrics', UBER_FIELDS.join(' '))} evidence.tripRecords evidence.vehicles.vehicleUuid evidence.vehicles.licensePlate updatedAt`)),
        read('dailyissuelogs', { division, date: { $gte: new Date(period.from), $lt: end } }, fields('division date operator route runCutDay disruptionType')),
        read('routes', { division }, fields('code')),
        read('rosterstates', { division, kind: { $in: ['provider', 'operator'] }, reconciliation: 'linked' }, fields('kind entityId division status sourceStatus reconciliation primarySourceId lastSyncedAt')),
        performance,
      ]);
      const assignments = entries.flatMap((entry) => [entry.deployment, ...(entry.deployment?.assignments || []), entry.assignmentOverride, ...(entry.components || []).flatMap((part) => [part.assignmentOverride, part.assignment, { operator: part.matchedOperator, provider: part.matchedProvider, vehicle: part.matchedVehicle }])]).filter(Boolean);
      for (const row of compassPerformance || []) assignments.push({ operator: row.operatorId, provider: row.providerId, vehicle: row.vehicleId }, ...(row.vehicleIds || []).map(vehicle => ({ vehicle })));
      const submissionIds = objectIds(entries.flatMap((entry) => [entry.actualOperations?.submission, ...(entry.components || []).map((part) => part.actualOperations?.submission)]));
      const [allOperators, initialVehicles, tripActivity] = await Promise.all([
        relatedRoster('operators', operators, [...assignments.map((assignment) => assignment.operator), ...uberDays.map((record) => record.operator), ...issues.map((record) => record.operator)], operatorFields),
        relatedRoster('vehicles', vehicles, assignments.map((assignment) => assignment.vehicle), vehicleFields),
        !compassPerformance && submissionIds.length ? read('actualoperationssubmissions', { _id: { $in: submissionIds }, division, status: 'confirmed', removedAt: null },
          fields(`division source status removedAt confirmedAt ${nested('rows', 'date route sourceRoute matchedRouteCode sourceDutyId runCutDay operator vehicle confirmedAction matchStatus supersededBy')} ${nested('rows.tripRecords', OTP_TRIP_FIELDS)}`), 1500) : [],
      ]);
      const allVehicles = await relatedRoster('vehicles', initialVehicles, tripActivity.flatMap((submission) => (submission.rows || []).map((row) => row.vehicle)), vehicleFields);
      const providerIds = objectIds([...allOperators, ...allVehicles, ...assignments, ...uberDays].map((record) => record.provider).concat(rosterStates.filter(row => row.kind === 'provider').map(row => row.entityId)));
      const providers = await read('providers', { $or: [{ _id: { $in: providerIds } }, { 'uberRegistrations.division': division }] }, fields('name manager active uberRegistrations.division'));
      const raw = { division: divisions[0], operators: allOperators, vehicles: allVehicles, providers, entries, uberDays, issues, routes, tripActivity, rosterStates };
      return compassPerformance ? { ...raw, compassPerformance } : compactSnapshotOtp(raw, period);
    },
    async loadTrips(snapshot, operatorId) {
      const facts = snapshot.facts.filter((fact) => fact.operatorId === operatorId);
      const division = objectId(id(snapshot.division));
      const submissionIds = objectIds(facts.map((fact) => fact.submissionId));
      const entryIds = objectIds(facts.filter((fact) => fact.source === 'pivit').map((fact) => fact.entryId));
      const [submissions, pivitEntries] = await Promise.all([
        submissionIds.length ? read('actualoperationssubmissions', { _id: { $in: submissionIds }, division, status: 'confirmed', removedAt: null },
          fields(`division source status removedAt confirmedAt ${nested('rows', 'rowKey sourceRow date sourceDutyId runCutDay operator confirmedAction matchStatus supersededBy')} ${nested('rows.tripRecords', tripFields)}`), 1500) : [],
        entryIds.length ? read('networkkpientries', { _id: { $in: entryIds }, division, source: 'pivit' },
          fields(`division date source ${nested('components', 'sourceRecordKey sourceDutyId')} ${nested('components.sourceFields.tripRecords', tripFields)}`)) : [],
      ]);
      return { submissions, pivitEntries };
    },
    async loadAdjustmentLinks(snapshot, operatorId) {
      const operatorIds = Object.keys(snapshot.operatorAliases).filter((value) => !operatorId || snapshot.operatorAliases[value] === operatorId);
      const usedVehicles = new Set(snapshot.facts.filter((fact) => !operatorId || fact.operatorId === operatorId).flatMap((fact) => [fact.vehicleId, ...(fact.vehicleIds || [])]).filter(Boolean));
      const vehicleIds = Object.keys(snapshot.vehicleAliases).filter((value) => usedVehicles.has(snapshot.vehicleAliases[value]));
      const clauses = [
        { kind: 'operator', 'profiles.entityId': { $in: objectIds(operatorIds) } },
        ...(vehicleIds.length ? [{ kind: 'vehicle', 'profiles.entityId': { $in: objectIds(vehicleIds) } }] : []),
      ];
      return read('rostersourcelinks', { $or: clauses }, fields('kind orionId profiles.entityId profiles.division'));
    },
    async loadContractHours(divisionId) {
      const division = objectId(divisionId);
      const divisions = await divisionForHours(division);
      if (!divisions.length) return null;
      const [runCuts, plans, thresholds, routes, operators] = await Promise.all([
        read('runcuts', { division }, fields(`division route provider providerOwnershipEstablished daysOfWeek startTime endTime status weekdayTimes.day weekdayTimes.startTime weekdayTimes.endTime ${nested('weekdayOverrides', 'day fields provider providerOwnershipEstablished startTime endTime status')}`)),
        read('weeklysupplyplans', { division }, fields('division provider active contractedWeeklyHours commitmentVersions.effectiveFrom commitmentVersions.hours commitmentVersions.active')),
        divisionThresholds(division),
        read('routes', { division }, fields('type active')),
        read('operators', { division }, fields('provider')),
      ]);
      const providerIds = objectIds([...operators, ...runCuts, ...plans, ...runCuts.flatMap((row) => row.weekdayOverrides || [])].map((row) => row.provider));
      const providers = await read('providers', { $or: [{ _id: { $in: providerIds } }, { 'uberRegistrations.division': division }] }, fields('name'));
      const links = providers.length ? await read('rostersourcelinks', { kind: 'provider', 'profiles.entityId': { $in: objectIds(providers) } }, fields('orionId profiles.entityId')) : [];
      return { division: divisions[0], runCuts, plans, thresholds, routes, providers, links, ...await providerHours(divisions[0]) };
    },
    async close() { if (client) await client.close(); },
  });
}
