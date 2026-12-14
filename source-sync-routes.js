import { reconciliationSchedule } from './domain/reconciliation-schedule.js';

export function registerSourceSyncRoutes(app, sourceSync) {
  app.get('/api/staff/source-sync', async (req, res) => {
    try { res.json(sourceSync ? { available: true, ...await sourceSync.status() } : { available: false, ...reconciliationSchedule() }); }
    catch { res.status(503).json({ message: 'Sync status is temporarily unavailable.' }); }
  });
  app.post('/api/staff/source-sync', async (req, res) => {
    if (!req.is('application/json')) return res.status(400).json({ message: 'Send the refresh request as JSON.' });
    if (!sourceSync) return res.status(503).json({ message: 'Persistent source sync requires the project MongoDB database.' });
    void sourceSync.run().catch(() => {});
    res.status(202).json({ accepted: true });
  });
}
