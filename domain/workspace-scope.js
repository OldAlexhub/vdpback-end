// Roll divisions back in here after review. Pausing never deletes their history.
export const WORKSPACE_DIVISION_CODES = Object.freeze(['DIV_13', 'DIV_6']);

export function scopedDivisionDirectory(directory, codes) {
  const enabled = new Set(codes);
  return { ...directory, async listDivisions() {
    return (await directory.listDivisions()).filter(division => enabled.has(division.code));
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
    if (selection.divisionCode) return codes.has(selection.divisionCode);
    const divisionId = selection.divisionId || selection.filter?.division
      || (selection.collection === 'divisions' ? selection.filter?._id : null);
    return !!divisionId && ids.has(String(divisionId));
  };
}
