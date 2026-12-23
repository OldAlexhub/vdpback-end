// The service code is significant. DART and Portland have separate Uber feeds.
export const STANDARD_SERVICE_CODES = Object.freeze([
  'DIV_3', 'DIV_3GL', 'DIV_5', 'DIV_7', 'DIV_10',
]);
export const WORKSPACE_DIVISION_CODES = Object.freeze([...STANDARD_SERVICE_CODES, 'DIV_6', 'DIV_13']);
// Existing databases may still contain their original Schedule A defaults.
export const isRetiredDivision = code => code === 'DIV_8' || code === 'DIV_11';
export const usesServiceQueue = code => code === 'DIV_6' || STANDARD_SERVICE_CODES.includes(code);

export function scopedDivisionDirectory(directory, codes) {
  const enabled = new Set(codes);
  return { ...directory, async listDivisions() {
    return (await directory.listDivisions()).filter(division => enabled.has(division.code) && division.serviceType !== 'uber');
  } };
}

// Only explicitly scoped feeds are reconciliation roots. Unscoped identity
// reads are reached through the recorded dependencies of those roots, or by
// current enabled division calculations. Old unrelated feeds remain untouched.
export function divisionFeedFilter(divisions) {
  const ids = new Set(divisions.map(row => row.id)), codes = new Set(divisions.map(row => row.code));
  return query => {
    const selection = Array.isArray(query) ? query[0] : query;
    if (typeof selection === 'string') return ids.has(selection);
    if (!selection || typeof selection !== 'object') return false;
    if (selection.goLinkId && !ids.has(selection.goLinkId)) return false;
    if (selection.divisionCode) return codes.has(selection.divisionCode);
    const divisionId = selection.divisionId || selection.filter?.division
      || (selection.collection === 'divisions' ? selection.filter?._id : null);
    return !!divisionId && ids.has(String(divisionId));
  };
}
