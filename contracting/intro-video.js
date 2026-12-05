import { readFile } from 'node:fs/promises';
import dotenv from 'dotenv';
import { RevisionError } from '../domain/calculation-revisions.js';

export function youtubeId(value = '') {
  const source = value.trim();
  if (/^[\w-]{11}$/.test(source)) return source;
  try {
    const url = new URL(source);
    if (!['https:', 'http:'].includes(url.protocol)) return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const parts = url.pathname.split('/').filter(Boolean);
    const id = host === 'youtu.be' ? parts[0] : ['youtube.com', 'm.youtube.com', 'youtube-nocookie.com'].includes(host)
      ? (url.pathname === '/watch' ? url.searchParams.get('v') : ['embed', 'shorts', 'live'].includes(parts[0]) ? parts[1] : null) : null;
    return /^[\w-]{11}$/.test(id || '') ? id : null;
  } catch { return null; }
}

export function introVideoConfig(env = {}) {
  const source = (env.REACT_APP_INTRO_VIDEO || '').trim();
  const flag = (env.REACT_APP_INTRO_VIDEO_REQUIRED || '').trim().toLowerCase();
  const required = flag ? !['no', 'false', '0'].includes(flag) : !!source;
  const videoId = youtubeId(source);
  const invalid = (!!flag && !['yes', 'true', '1', 'no', 'false', '0'].includes(flag)) || (!!source && !videoId) || (required && !videoId);
  return { videoId, required, unavailable: invalid };
}

// Read only these public settings from the user's existing client .env.
// The API uses the same policy so a direct signature POST cannot skip it.
export async function loadIntroVideoConfig() {
  let env = {};
  try { env = dotenv.parse(await readFile(new URL('../../client/.env', import.meta.url))); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const key of ['REACT_APP_INTRO_VIDEO', 'REACT_APP_INTRO_VIDEO_REQUIRED']) if (process.env[key] !== undefined) env[key] = process.env[key];
  return introVideoConfig(env);
}

export function effectiveIntroVideo(contract, policy) {
  if (policy?.enabled === false) return { ...structuredClone(contract.introVideo || policy), enabled: false, required: false };
  if (contract.introVideo?.completedAt || policy?.enabled === undefined) return structuredClone(contract.introVideo || policy || { videoId: null, required: false, unavailable: false });
  return structuredClone(policy);
}

export function confirmIntroVideo(contract, policy, input, now) {
  const video = effectiveIntroVideo(contract, policy);
  if (video.enabled === false) return video;
  if (video.required && (video.unavailable || !video.videoId)) throw new RevisionError('The required introduction is unavailable. Please contact staff before signing.');
  if (video.completedAt) return video;
  const completed = video.videoId && input?.videoId === video.videoId && input.completed === true;
  if (video.required && !completed) throw new RevisionError('Watch the introduction to the end before signing.');
  // This is a browser-reported playback completion, not proof of human attention.
  return completed ? { ...video, completedAt: now.toISOString(), completionSource: 'browser_reported_playback' } : video;
}
