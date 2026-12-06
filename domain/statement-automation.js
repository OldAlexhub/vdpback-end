// Runs inside the API process and consumes the shared project-owned source sync.
export function startStatementAutomation({ automation, database, now = () => new Date(), intervalMs = 5 * 60 * 1000 }) {
  let stopped = false, running = null, approving = null;
  const tick = () => {
    if (stopped || running) return running;
    running = automation.tick().catch(() => { /* Retry at the next interval; preserve existing snapshots. */ }).finally(() => { running = null; });
    return running;
  };
  const draftTimer = setInterval(tick, intervalMs);
  const approvalTimer = setInterval(() => {
    if (stopped || approving) return;
    approving = database.autoApproveStatements(now()).catch(() => {}).finally(() => { approving = null; });
  }, 60000);
  draftTimer.unref?.(); approvalTimer.unref?.();
  void tick();
  return () => {
    stopped = true; clearInterval(draftTimer); clearInterval(approvalTimer);
    return Promise.allSettled([running, approving]);
  };
}
