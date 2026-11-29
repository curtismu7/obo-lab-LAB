// Pins what the Real line says: with the REAL netguard installed (as server/src/index.js installs it, no arguments), a Real run
// cannot reach PingOne. realRun rejects with "network blocked: auth.pingone.com" and POST /api/run answers 502 real_unavailable.
// No fake fetch here: realRun uses the global fetch the netguard patched. Nothing leaves the process (the guard throws first).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { createMode } from '../src/mode.js';
import { realRun } from '../src/realPingOne.js';
import { installNetguard } from '../src/netguard.js';
import { createRunLog } from '../src/runObs.js';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'obo-guard-'));
const savedEnvFile = process.env.STANDALONE_ENV;
const originalFetch = globalThis.fetch;
let guard;
before(() => {
  fs.writeFileSync(path.join(scratch, 'fake.env'), 'UNUSED_FAKE=1\n');
  process.env.STANDALONE_ENV = path.join(scratch, 'fake.env');
  guard = installNetguard(); // exactly as index.js does: no arguments, no allowed host
});
after(() => {
  guard.restore();
  if (savedEnvFile === undefined) delete process.env.STANDALONE_ENV; else process.env.STANDALONE_ENV = savedEnvFile;
  fs.rmSync(scratch, { recursive: true, force: true });
  assert.equal(globalThis.fetch, originalFetch, 'the global fetch is restored for other tests');
});

const ENV = { PINGONE_ENVIRONMENT_ID: 'env-fake', PINGONE_WORKER_CLIENT_ID: 'worker-fake', PINGONE_WORKER_CLIENT_SECRET: 'secret-fake', OBO_LAB_PERSON_TOKEN: 'e30.e30.sig', OBO_LAB_AUDIENCE: 'https://api.fabrikam.example', OBO_LAB_DOWNSTREAM: 'https://api.fabrikam.example/x' };

test('the real netguard is on: the global fetch is not the original one', () => {
  assert.notEqual(globalThis.fetch, originalFetch);
});

test('realRun with the real netguard installed rejects with "network blocked: auth.pingone.com" and records the attempt', async () => {
  await assert.rejects(realRun({ env: ENV }), /network blocked: auth\.pingone\.com/);
  assert.ok(guard.attempts.includes('fetch:auth.pingone.com'), guard.attempts.join(','));
});

test('POST /api/run in Real mode with the real netguard answers 502 real_unavailable "network blocked: auth.pingone.com"', async () => {
  const app = createApp({ mode: createMode({ env: ENV }), real: (opts) => realRun({ ...opts, env: ENV }), runLog: createRunLog({ write: () => {} }), env: {} });
  const server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.equal(info.source, 'real');
    const r = await fetch(`${base}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{}' });
    const body = await r.json();
    assert.equal(r.status, 502);
    assert.equal(body.error, 'real_unavailable');
    assert.match(body.message, /network blocked: auth\.pingone\.com/);
  } finally { await new Promise((r) => server.close(r)); }
});
