import { sourceHash, encodeSourceValue } from './source-codec.js';

const fields = (value, names) => Object.fromEntries(names.map(name => [name, value?.[name] ?? null]));
const recordFields = 'id componentKey divisionId date source route routeId routeType operatorId providerId vehicleId runCutId runCutDayId sourceDutyId actualSubmissionId serviceHours revenueHours trips otpPct otpOnTimeCount otpEligibleCount otpPopulation lateDeploy lateToFirst outcome hasAssignmentOverride updatedAt'.split(' ');
const metricFields = 'completedTrips otpPct otpOnTimeCount otpEligibleCount otpOnTimeRequests otpEligibleRequests otpPopulation otpBasis otpRepairPendingTrips otpRepairPendingDuties'.split(' ');
const windowFields = 'runCutId runCutDayId scheduledStartTime scheduledEndTime actualStartTime actualEndTime actualStartAt actualEndAt actualServiceHours actualRevenueHours actualLunchHours serviceHoursBasis revenueHoursBasis isExtra status disposition'.split(' ');

// Project the API at the boundary. No passenger details, credentials or raw trip
// payloads enter the reporting cache. Detailed ledgers retain their narrow facade.
export function projectCompassPerformance(body, divisionId, period) {
  if (!body || !Array.isArray(body.records) || body.filters?.division !== divisionId
    || body.filters.from !== period.from || body.filters.to !== period.to || body.pagination?.hasMore || body.truncated === true) throw new Error('Compass returned an incomplete performance response.');
  const rows = new Map();
  for (const record of body.records) {
    if (!record?.id || record.divisionId !== divisionId || !/^\d{4}-\d{2}-\d{2}$/.test(record.date || '')
      || record.date < period.from || record.date > period.to || !['pivit', 'spare', 'vision', 'ecolane', 'rideco'].includes(record.source)) throw new Error('Compass performance scope could not be verified.');
    const row = { ...fields(record, recordFields), metrics: fields(record.metrics, metricFields),
      vehicleIds: [...new Set((record.vehicles || []).map(vehicle => vehicle.vehicleId).filter(Boolean))].sort(),
      hasTripData: record.trips > 0 || (record.actualDuties || []).some(duty => duty.tripRecords?.length)
        || (record.sourceComponents || []).some(component => component.tripRecords?.length || component.sourceFields?.tripRecords?.length),
      dutyWindows: (record.dutyWindows || []).map(window => ({ ...fields(window, windowFields),
        assignment: fields(window.assignment, ['operatorId', 'providerId', 'vehicleId']) })),
      assignments: (record.assignments || []).map(assignment => fields(assignment,
        ['runCutId', 'runCutDayId', 'operatorId', 'providerId', 'vehicleId', 'startTime', 'endTime', 'scheduledServiceHours', 'scheduledRevenueHours', 'isExtra', 'status'])),
    };
    const key = JSON.stringify([row.id, row.componentKey]), previous = rows.get(key);
    if (previous && encodeSourceValue(previous) !== encodeSourceValue(row)) {
      const oldTime = Date.parse(previous.updatedAt), newTime = Date.parse(row.updatedAt);
      if (!Number.isFinite(oldTime) || !Number.isFinite(newTime) || oldTime === newTime) throw new Error('Compass returned conflicting versions of a performance record.');
      if (newTime < oldTime) continue;
    }
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => JSON.stringify([a.id, a.componentKey]).localeCompare(JSON.stringify([b.id, b.componentKey])));
}

export function projectProviderHours(body, divisionId) {
  const item = body?.divisions?.[0], history = item?.hoursHistory;
  if (body?.truncated || body?.divisions?.length !== 1 || item?.division?._id !== divisionId || item.division.code !== 'DIV_13'
    || !history || !Array.isArray(history.entries) || !Number.isFinite(Date.parse(history.availableSince))) {
    throw new Error('Incomplete or out-of-scope Compass provider assignments.');
  }
  const entries = history.entries.map(row => {
    if (!/^[a-f\d]{24}$/.test(row.providerId) || !Number.isFinite(Date.parse(row.effectiveAt))
      || !Number.isFinite(Date.parse(row.changedAt)) || typeof row.id !== 'string'
      || (row.weeklyContractedHours !== null && !(Number.isFinite(row.weeklyContractedHours) && row.weeklyContractedHours >= 0))) {
      throw new Error('Invalid Compass provider hours history.');
    }
    return fields(row, ['id', 'providerId', 'effectiveAt', 'changedAt', 'weeklyContractedHours']);
  });
  return { divisionId, availableSince: history.availableSince, entries };
}

export function createCompassPerformanceSource({ env = process.env, fetchImpl = fetch, sourceSync } = {}) {
  const configured = !!(env.compass_api || env.COMPASS_API || env.compass_key || env.COMPASS_KEY);
  if (!configured) return null;
  let origin;
  try {
    const url = new URL(env.compass_api || env.COMPASS_API);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
      && ['/', '/api', '/api/', '/api/network-success/performance'].includes(url.pathname)) origin = url.origin;
  } catch { /* Configuration errors stay credential-free. */ }
  const key = env.compass_key || env.COMPASS_KEY;
  const namespace = `compass-performance-v1:${sourceHash(origin || 'unconfigured')}`;
  const request = async (path, query, project) => {
    if (!origin || !key) throw new Error('Configure compass_api and compass_key for Compass.');
    try {
      const response = await fetchImpl(`${origin}/api/${path}?${new URLSearchParams(query)}`, { method: 'GET', redirect: 'error',
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(90000) });
      if (!response.ok) throw new Error();
      // Bound the response before JSON decoding; a partial body cannot publish.
      let bytes = 0; const chunks = [];
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 24 * 1024 * 1024) throw new Error();
        chunks.push(chunk);
      }
      return project(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch { throw new Error('Compass data could not be verified. Previously reconciled results were retained.'); }
  };
  const load = async ({ divisionId, period }) => {
    if (!/^[a-f\d]{24}$/i.test(divisionId) || !/^\d{4}-\d{2}-\d{2}$/.test(period.from) || !/^\d{4}-\d{2}-\d{2}$/.test(period.to) || period.from > period.to) throw new Error('Choose a valid Compass performance range.');
    return request('network-success/performance', { division: divisionId, from: period.from, to: period.to },
      body => projectCompassPerformance(body, divisionId, period));
  };
  const assignments = async ({ divisionId }) => {
    if (!/^[a-f\d]{24}$/i.test(divisionId)) throw new Error('Choose a valid Compass division.');
    return request('provider-ownership', { division: divisionId }, body => projectProviderHours(body, divisionId));
  };
  const readHours = sourceSync ? sourceSync.reader(`compass-provider-hours-v1:${sourceHash(origin || 'unconfigured')}`, assignments, { lane: 'api' }) : assignments;
  const read = sourceSync ? sourceSync.reader(namespace, load, { lane: 'api' }) : load;
  return Object.freeze({ namespace, loadProviderHours: divisionId => readHours({ divisionId }), async load(divisionId, period) {
    const result = [];
    // Fixed weeks share saved feeds across views and avoid one huge response.
    for (let from = period.from; from <= period.to;) {
      const date = new Date(from), remaining = 7 - ((date.getUTCDay() + 6) % 7);
      const to = new Date(+date + (remaining - 1) * 86400000).toISOString().slice(0, 10);
      result.push(...await read({ divisionId, period: { from, to: to < period.to ? to : period.to } }));
      from = new Date(Date.parse(to) + 86400000).toISOString().slice(0, 10);
    }
    return result;
  } });
}
