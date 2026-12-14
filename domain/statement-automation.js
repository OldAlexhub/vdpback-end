// Runs inside the API process and consumes the shared project-owned source sync.
export function startStatementAutomation({ automation, database, now = () => new Date(), intervalMs = null }) {
  let stopped = false, running = null, approving = null;
  const tick = () => {
    if (stopped || running) return running;
    running = automation.tick().catch(() => { /* Retry at the next interval; preserve existing snapshots. */ }).finally(() => { running = null; });
    return running;
  };
  // Production generation is called after the twice-daily source reconciliation.
  // The optional interval is retained for isolated local adapters and tests.
  const draftTimer = intervalMs ? setInterval(tick, intervalMs) : null;
  const approvalTimer = setInterval(() => {
    if (stopped || approving) return;
    approving = database.autoApproveStatements(now()).catch(() => {}).finally(() => { approving = null; });
  }, 60000);
  draftTimer?.unref?.(); approvalTimer.unref?.();
  if (intervalMs) void tick();
  else approving = database.autoApproveStatements(now()).catch(() => {}).finally(() => { approving = null; });
  return () => {
    stopped = true; clearInterval(draftTimer); clearInterval(approvalTimer);
    return Promise.allSettled([running, approving]);
  };
}
