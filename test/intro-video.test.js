import test from 'node:test';
import assert from 'node:assert/strict';
import { youtubeId, introVideoConfig, confirmIntroVideo, effectiveIntroVideo } from '../contracting/intro-video.js';

const videoId = 'M7lc1UVf-VE';
test('public video settings accept YouTube URL styles and explicit required flags', () => {
  for (const value of [videoId, `https://www.youtube.com/watch?v=${videoId}&t=30`, `https://youtu.be/${videoId}`, `https://youtube-nocookie.com/embed/${videoId}`, `https://m.youtube.com/shorts/${videoId}`]) assert.equal(youtubeId(value), videoId);
  for (const value of [`https://evil.test/watch?v=${videoId}`, `https://youtube.com.evil.test/embed/${videoId}`, 'javascript:alert(1)', 'not a video', '']) assert.equal(youtubeId(value), null);
  for (const flag of ['yes', 'TRUE', '1', '']) assert.equal(introVideoConfig({ REACT_APP_INTRO_VIDEO: videoId, REACT_APP_INTRO_VIDEO_REQUIRED: flag }).required, true);
  for (const flag of ['no', ' false ', '0']) assert.equal(introVideoConfig({ REACT_APP_INTRO_VIDEO: videoId, REACT_APP_INTRO_VIDEO_REQUIRED: flag }).required, false);
  assert.deepEqual(introVideoConfig({}), { videoId: null, required: false, unavailable: false });
  assert.equal(introVideoConfig({ REACT_APP_INTRO_VIDEO_REQUIRED: 'yes' }).unavailable, true);
  assert.equal(introVideoConfig({ REACT_APP_INTRO_VIDEO: videoId, REACT_APP_INTRO_VIDEO_REQUIRED: 'typo' }).unavailable, true);
});

test('required completion must match the pinned video; optional skipping never invents a completion', () => {
  const policy = { videoId, required: true, unavailable: false }, now = new Date('2026-12-04T17:00:00Z');
  for (const input of [undefined, { videoId, completed: false }, { videoId: 'wrong', completed: true }, { videoId, completed: 'true' }]) assert.throws(() => confirmIntroVideo({}, policy, input, now), /Watch the introduction/);
  const completed = confirmIntroVideo({}, policy, { videoId, completed: true }, now);
  assert.equal(completed.completedAt, now.toISOString());
  assert.equal(completed.completionSource, 'browser_reported_playback');
  assert.deepEqual(confirmIntroVideo({ introVideo: completed }, { videoId: 'changed', required: true }, undefined, new Date()), completed);
  assert.equal(confirmIntroVideo({}, { ...policy, required: false }, undefined, now).completedAt, undefined);
  assert.throws(() => confirmIntroVideo({}, { ...policy, unavailable: true }, { videoId, completed: true }, now), /unavailable/);
  const pinned = { introVideo: { ...policy, required: false } };
  assert.equal(effectiveIntroVideo(pinned, policy).required, false);
});
