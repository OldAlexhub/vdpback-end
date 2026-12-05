// Derived connections only. Never write ownership back into the source or
// copy a driver's trip total onto each vehicle seen in that driver's report.
export function connectReportedVehicles(vehicles, facts, operators, providers) {
  const operatorById = new Map(operators.map((row) => [row.id, row]));
  const providerById = new Map(providers.map((row) => [String(row._id || row.id), row.name]));
  return vehicles.map((vehicle) => {
    const groups = new Map();
    for (const fact of facts) {
      if (fact.source !== 'uber' || !fact.vehicleIds?.includes(vehicle.id)) continue;
      const operator = operatorById.get(fact.operatorId);
      const providerId = fact.providerId || operator?.providerId || null;
      const providerBasis = fact.providerId ? 'reported' : providerId ? 'current_operator' : 'unavailable';
      const key = `${fact.operatorId || ''}:${providerId || ''}:${providerBasis}`;
      const group = groups.get(key) || { operatorId: operator?.id || null, operatorName: operator?.name || 'Operator not linked in source',
        providerId, providerName: providerById.get(providerId) || (providerBasis === 'current_operator' ? operator?.providerName : null) || 'Provider not linked in source', providerBasis, dates: new Set() };
      group.dates.add(fact.date); groups.set(key, group);
    }
    const connections = [...groups.values()].map(({ dates, ...group }) => {
      const sorted = [...dates].sort();
      return { ...group, firstReported: sorted[0], lastReported: sorted.at(-1), daysReported: sorted.length };
    }).sort((a, b) => b.lastReported.localeCompare(a.lastReported) || a.operatorName.localeCompare(b.operatorName));
    if (!connections.length) return { ...vehicle, connections: [], connectionBasis: 'roster' };
    const providerIds = [...new Set(connections.map((row) => row.providerId).filter(Boolean))];
    const providerId = providerIds.length === 1 ? providerIds[0] : null;
    return { ...vehicle, connections, connectionBasis: 'uber_reports', providerIds,
      providerId, providerName: providerId ? providerById.get(providerId) || connections.find((row) => row.providerId === providerId).providerName
        : providerIds.length ? `${providerIds.length} reported providers` : 'Provider not linked in source' };
  });
}

export const vehicleBelongsToProvider = (vehicle, providerId) => vehicle.providerId === providerId || vehicle.providerIds?.includes(providerId);
