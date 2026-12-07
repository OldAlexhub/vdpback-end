import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startupStep, startBackgroundServices } from '../startup.js';

const logger = () => { const lines = []; return { lines, log: value => lines.push(value), warn: value => lines.push(value), error: value => lines.push(value) }; };

test('slow warehouse initialization does not block HTTP readiness and precedes automatic statements', async t => {
  let finishSetup, started = false, stopped = false;
  const server = createServer((request, response) => { response.writeHead(200); response.end('ready'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const background = startBackgroundServices({ logger: logger(), initialize: () => new Promise(resolve => { finishSetup = resolve; }),
    start: () => { started = true; return async () => { stopped = true; }; } });
  t.after(async () => { finishSetup(); await background.close(); await new Promise(resolve => server.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
  assert.equal(response.status, 200); assert.equal(await response.text(), 'ready'); assert.equal(started, false);
  finishSetup(); await background.ready; assert.equal(started, true);
  await background.close(); assert.equal(stopped, true);
});

test('shutdown during optional setup prevents background jobs from starting', async () => {
  let finishSetup, started = false;
  const background = startBackgroundServices({ logger: logger(), initialize: () => new Promise(resolve => { finishSetup = resolve; }), start: () => { started = true; } });
  const closing = background.close(); finishSetup(); await closing;
  assert.equal(started, false);
});

test('optional source failure retains service availability and startup logs never expose driver errors', async () => {
  const log = logger(), sensitive = 'mongodb://private-user:private-password@private-host/project';
  let started = false;
  const background = startBackgroundServices({ logger: log, initialize: async () => { throw new Error(sensitive); },
    start: () => { started = true; return async () => {}; } });
  await background.ready; assert.equal(started, true); await background.close();
  assert.match(log.lines.join('\n'), /Failed: division defaults/); assert.doesNotMatch(log.lines.join('\n'), /private-|mongodb:/);
  await assert.rejects(startupStep('Finance database', async () => { throw new Error(sensitive); }, { logger: log }));
  assert.match(log.lines.join('\n'), /Failed: Finance database/); assert.doesNotMatch(log.lines.join('\n'), /private-|mongodb:/);
});
