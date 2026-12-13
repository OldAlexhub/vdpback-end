export function orionHistory(hours = 40, code = 'DIV_13', reported = '2026-11-15', providerId = 'provider', divisionId = 'division') {
  const sourceId = 'orion-provider', imported = `${reported}T12:00:00.000Z`;
  const shared = { providerId: sourceId, request_date: reported, ingestion_date: imported, isArchived: false };
  const title = { DIV_13: 'CapMetro', DIV_3: 'DART ADA', DIV_3GL: 'GoLink', DIV_6: 'LYNX', DIV_10: 'TDEV' }[code];
  return { available: true, canonicalProviderIds: [providerId],
    links: [{ kind: 'provider', orionId: sourceId, profiles: [{ division: divisionId, entityId: providerId }] }],
    snapshots: [{ ...shared, divisionId: code, eligibility_count: 1 }],
    eligibilities: [{ ...shared, eligibility_id: 'eligibility', eligibility_title: title, eligibility_description: title,
      eligibility_division_id: code, eligibility_contract_hours: hours, eligibility_provider_id: sourceId, eligibility_operator_id: null, eligibility_fleet_id: null }] };
}

export function appendOrionSnapshot(history, hours, reported, code = 'DIV_13') {
  const next = orionHistory(hours, code, reported);
  history.snapshots.push(...next.snapshots); history.eligibilities.push(...next.eligibilities);
  return history;
}
