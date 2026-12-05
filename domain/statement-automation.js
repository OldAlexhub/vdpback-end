// Runs inside the existing API process. No second warehouse sync or source copy.
export function startStatementAutomation({ automation, database, now = () => new Date(), intervalMs = 5 * 60 * 1000 }) {
  let stopped = false, running = null;
  const tick = () => {
    if (stopped || running) return running;
    running = automation.tick().catch(() => { /* Retry at the next interval; preserve existing snapshots. */ }).finally(() => { running = null; });
    return running;
  };
  const draftTimer = setInterval(tick, intervalMs);
  const approvalTimer = setInterval(() => { if (!stopped) void database.autoApproveStatements(now()).catch(() => {}); }, 60000);
  draftTimer.unref?.(); approvalTimer.unref?.();
  void tick();
  return () => { stopped = true; clearInterval(draftTimer); clearInterval(approvalTimer); };
}
