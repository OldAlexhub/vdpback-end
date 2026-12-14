// Read-only connection/parity diagnostic. Never logs keys, URLs or raw records.
import dotenv from 'dotenv';
import { createCompassPerformanceSource } from '../db/source-compass-performance.js';
import { compassPerformanceFacts } from '../domain/compass-performance.js';
import { publishedOtp } from '../domain/warehouse-performance.js';
dotenv.config({ path: new URL('../.env', import.meta.url), quiet: true });
try {
  const origin = new URL(process.env.compass_api || process.env.COMPASS_API).origin;
  const headers = { Authorization: `Bearer ${process.env.compass_key || process.env.COMPASS_KEY}` };
  const response = await fetch(`${origin}/api/divisions`, { headers, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error();
  const body = await response.json();
  const division = (Array.isArray(body) ? body : body.divisions || []).find(row => row.code === 'DIV_13');
  if (!division) throw new Error();
  let summary;
  const source = createCompassPerformanceSource({ fetchImpl: async (...args) => {
    const result = await fetch(...args); summary = (await result.clone().json()).summary; return result;
  } });
  const rows = await source.load(String(division._id || division.id), { from: '2026-12-10', to: '2026-12-10' });
  const facts = compassPerformanceFacts(rows, value => value, value => value), otp = publishedOtp(facts);
  const trips = rows.reduce((sum, row) => sum + (row.trips || 0), 0);
  const otpMatches = Math.round(otp.value * 10000) / 10000 === summary.otpPct;
  if (!otpMatches || trips !== summary.trips) throw new Error();
  console.log(JSON.stringify({ connected: true, division: 'DIV_13', records: rows.length,
    trips, otpMatchesCompass: otpMatches, compassOtp: summary.otpPct,
    onTime: rows.reduce((sum, row) => sum + (row.otpOnTimeCount || 0), 0),
    eligible: rows.reduce((sum, row) => sum + (row.otpEligibleCount || 0), 0) }));
} catch { console.log(JSON.stringify({ connected: false, message: 'Compass read-only performance check did not complete.' })); process.exitCode = 1; }
