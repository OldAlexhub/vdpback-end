const known = value => Number.isFinite(value) && value >= 0 ? value : null;

// These are already-calculated Compass results, never a second trip OTP engine.
export function compassPerformanceFacts(records, resolveOperator, resolveVehicle) {
  return records.map(row => {
    const metrics = row.metrics || {}, windows = row.dutyWindows || [], window = windows.length === 1 ? windows[0] : {};
    let numerator = known(row.otpOnTimeCount), denominator = known(row.otpEligibleCount), estimated = false;
    if (numerator === null || denominator === null) { numerator = known(metrics.otpOnTimeRequests); denominator = known(metrics.otpEligibleRequests); }
    if (numerator === null || denominator === null || numerator > denominator) {
      // Compass weights legacy summary-only percentages by completed trips.
      estimated = known(row.otpPct) !== null && row.trips > 0;
      numerator = estimated ? row.otpPct * row.trips : 0; denominator = estimated ? row.trips : 0;
    }
    const reported = denominator > 0 || numerator === 0 && known(row.otpEligibleCount) === 0;
    return {
      id: `compass:${JSON.stringify([row.id, row.componentKey])}`, entryId: row.id, sourceRecordKey: row.componentKey,
      date: row.date, source: row.source, operatorId: resolveOperator(row.operatorId), providerId: row.providerId,
      vehicleId: resolveVehicle(row.vehicleId), vehicleIds: (row.vehicleIds || []).map(resolveVehicle),
      routeId: row.routeId, route: row.route || 'Unreported route', routeType: row.routeType,
      dutyId: row.runCutDayId || window.runCutDayId || null, runCutId: row.runCutId || window.runCutId || null,
      sourceDutyId: row.sourceDutyId, submissionId: row.actualSubmissionId, assignmentOverridden: row.hasAssignmentOverride === true,
      completedTrips: known(row.trips), serviceHours: known(row.serviceHours), revenueHours: known(row.revenueHours), hoursBasis: 'compass_performance_api',
      otp: { numerator, denominator, estimated, reported, complete: reported && !estimated && !metrics.otpRepairPendingTrips,
        source: 'Compass API', evidence: { recordId: row.id, componentKey: row.componentKey, updatedAt: row.updatedAt } },
      otpBasis: metrics.otpBasis || 'Compass report', otpPopulation: row.otpPopulation || metrics.otpPopulation,
      otpRepairPendingTrips: metrics.otpRepairPendingTrips || 0,
      attendance: { scheduledStartTime: window.scheduledStartTime || null, scheduledEndTime: window.scheduledEndTime || null,
        isExtra: window.isExtra === true, status: window.status || null, actualStartAt: window.actualStartAt || null, actualEndAt: window.actualEndAt || null,
        serviceHoursBasis: window.serviceHoursBasis || null, startEvidence: window.actualStartTime || null, endEvidence: window.actualEndTime || null,
        breaks: [], breakIntervalsUnavailable: window.actualLunchHours > 0 },
      hasTripData: row.hasTripData, outcome: row.outcome || '', lateToFirst: row.lateToFirst > 0, lateDeploy: row.lateDeploy > 0,
      compassPerformance: { recordId: row.id, componentKey: row.componentKey, updatedAt: row.updatedAt }, provisional: false,
    };
  });
}

export function compassScheduleEntries(records, divisionId) {
  return records.map(row => ({ _id: row.id, division: divisionId, date: row.date, route: row.routeId,
    deployment: { canonicalRoute: row.route, routeType: row.routeType, assignments: row.assignments?.length ? row.assignments.map(assignment => ({
      ...assignment, runCut: assignment.runCutId, runCutDay: assignment.runCutDayId, operator: assignment.operatorId, provider: assignment.providerId,
    })) : (row.dutyWindows || []).map(window => ({
      runCut: window.runCutId, runCutDay: window.runCutDayId, operator: window.assignment?.operatorId, provider: window.assignment?.providerId,
      startTime: window.scheduledStartTime, endTime: window.scheduledEndTime, isExtra: window.isExtra, status: window.status,
    })) } }));
}
