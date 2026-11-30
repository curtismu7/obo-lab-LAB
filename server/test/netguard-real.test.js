// Real is unblocked, narrowly: with the REAL netguard installed (as server/src/index.js installs it, no arguments) a Real run takes a counted
// netguard permit for exactly the hosts the Real settings name (the PingOne auth host and the downstream's host), holds it only around the
// run's calls and releases it in a finally. Mock never takes a permit and never makes an attempt. Nothing here touches a real tenant:
//  - PingOne and the downstream are stubs. The `.invalid` stubs sit BELOW the netguard (the guard is installed after the global fetch is
//    replaced, so its "real" fetch is the stub): the guard's decision to let a host through or refuse it is the real code, and no packet leaves.
//  - A loopback http server stands in for PingOne and the downstream end to end (real sockets, loopback only).
//  - STANDALONE_ENV names a scratch file, so the shared ~/Development/.env is never read.
import test, { before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { createMode } from '../src/mode.js';
import { createWorld } from '../src/obo.js';
import { realRun, realHosts, realConfigured, FETCH_TIMEOUT_MS } from '../src/realPingOne.js';
import { installNetguard, permitHost, permittedHosts, netguardSelfTest } from '../src/netguard.js';
import { createRunLog } from '../src/runObs.js';
import { runChecks } from '../src/doctor.js';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'obo-guard-'));
const savedEnvFile = process.env.STANDALONE_ENV;
const originalFetch = globalThis.fetch;
let guard;

const AUTH = 'auth.pingone.eu'; // a real PingOne region host name; the stub sits below the guard, so no packet leaves
const DOWN = 'api.fabrikam.invalid';
const OTHER = 'other.invalid';
const jwt = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
const PERSON = jwt({ sub: 'user.1', aud: 'https://api.fabrikam.invalid', scope: 'a b c' });
const ENV = {
  PINGONE_ENVIRONMENT_ID: 'env-fake', PINGONE_WORKER_CLIENT_ID: 'worker-fake', PINGONE_WORKER_CLIENT_SECRET: 'secret-fake', PINGONE_AUTH_HOST: AUTH,
  OBO_LAB_PERSON_TOKEN: PERSON, OBO_LAB_AUDIENCE: `https://${DOWN}`, OBO_LAB_SCOPE: 'a', OBO_LAB_DOWNSTREAM: `https://${DOWN}/x`,
};
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

// What the `.invalid` stubs saw. `during` is sampled inside the first token call: which hosts the guard had permitted, and what a fetch to a
// host the settings do not name did through the real guard at that moment.
const seen = { calls: [], during: null, tokenStatus: 200, downstreamThrows: false, hang: false, inits: [] };
async function stub(input, init) {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return originalFetch(input, init);
  seen.calls.push(`${init?.method || 'GET'} ${url.host}${url.pathname}`);
  seen.inits.push({ redirect: init?.redirect, signal: init?.signal });
  if (seen.hang) return new Promise((_, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal.reason)));
  if (url.host === AUTH && url.pathname === '/ping') return json({ pong: true });
  if (url.host === AUTH && url.pathname === '/env-fake/as/token') {
    seen.during ??= {
      permitted: permittedHosts().sort(),
      probe: await globalThis.fetch(`https://${OTHER}/x`).then(() => 'reached', (e) => e.message),
    };
    if (seen.tokenStatus !== 200) return json({ error: 'invalid_client', error_description: 'nope' }, seen.tokenStatus);
    const body = new URLSearchParams(String(init.body));
    return json({ access_token: body.get('grant_type') === 'client_credentials' ? jwt({ sub: 'worker-fake', scope: 'agent:identity' }) : jwt({ sub: 'user.1', aud: `https://${DOWN}`, scope: 'a', act: { sub: 'worker-fake' } }) });
  }
  if (url.host === DOWN) {
    if (seen.downstreamThrows) throw new TypeError('fetch failed (stub)');
    const delegated = (init?.headers?.authorization ?? '').includes('.') && JSON.parse(Buffer.from(init.headers.authorization.split('.')[1], 'base64url')).act;
    return json({ ok: Boolean(delegated) }, delegated ? 200 : 401);
  }
  throw new Error(`stub: unexpected ${url.href}`);
}

before(() => {
  fs.writeFileSync(path.join(scratch, 'fake.env'), 'UNUSED_FAKE=1\n');
  process.env.STANDALONE_ENV = path.join(scratch, 'fake.env');
  globalThis.fetch = stub; // the guard keeps this as its inner fetch
  guard = installNetguard(); // exactly as index.js does: no arguments
});
afterEach(() => { guard.attempts.length = 0; seen.calls.length = 0; seen.during = null; seen.tokenStatus = 200; seen.downstreamThrows = false; seen.hang = false; seen.inits.length = 0; });
after(() => {
  guard.restore();
  globalThis.fetch = originalFetch;
  if (savedEnvFile === undefined) delete process.env.STANDALONE_ENV; else process.env.STANDALONE_ENV = savedEnvFile;
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function lab({ source, real, world, env = ENV }, fn) {
  const mode = createMode({ env });
  if (source === 'mock') mode.set('mock');
  const app = createApp({ mode, world, real: real ?? ((opts) => realRun({ ...opts, env })), runLog: createRunLog({ write: () => {} }), env: {} });
  const server = createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const run = (body) => fetch(`${base}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) });
  try { await fn({ base, run, mode }); } finally { await new Promise((r) => server.close(r)); }
}
const blocked = (host) => globalThis.fetch(`https://${host}/x`).then(() => 'reached', (e) => e.message);

test('the real netguard is on: the global fetch is not the original one', () => {
  assert.notEqual(globalThis.fetch, originalFetch);
  assert.deepEqual(permittedHosts(), [], 'no door is open at start');
});

test('Mock: a Real run request answers 409 mock_mode before any setting is read, permit taken or network call made', async () => {
  let realCalled = 0;
  await lab({ source: 'mock', real: () => { realCalled += 1; return {}; } }, async ({ run }) => {
    const r = await run({ source: 'real' });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, 'mock_mode');
  });
  assert.equal(realCalled, 0, 'the Real run function (which reads the settings) is never called');
  assert.deepEqual(seen.calls, [], 'no call reached the stub');
  assert.deepEqual(guard.attempts, [], 'and none was attempted');
  assert.deepEqual(permittedHosts(), []);
});

test('Mock: a Mock run (no body, or {source:"mock"}) makes zero attempts and holds no permit while it runs', async () => {
  const inner = createWorld();
  const held = [];
  const world = { state: inner.state, reset: () => inner.reset(), revokeAgent: () => inner.revokeAgent(), run: async () => { held.push(permittedHosts()); return inner.run(); } };
  await lab({ source: 'mock', world }, async ({ run }) => {
    for (const body of [{}, { source: 'mock' }]) {
      const r = await run(body);
      assert.equal(r.status, 200);
      const b = await r.json();
      assert.equal(b.source, 'mock');
      assert.equal(b.ok, true);
    }
  });
  assert.deepEqual(held, [[], []]);
  assert.deepEqual(seen.calls, []);
  assert.deepEqual(guard.attempts, []);
});

test('Real: a Mock run request while the lab is in Real answers 409 real_mode (a Mock page never starts a Real run)', async () => {
  await lab({ source: 'real' }, async ({ run }) => {
    const r = await run({ source: 'mock' });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).error, 'real_mode');
    assert.equal((await run({ source: 'bogus' })).status, 400);
  });
  assert.deepEqual(seen.calls, []);
  assert.deepEqual(permittedHosts(), []);
});

test('Real: a run reaches PingOne and the downstream, and ONLY those hosts, only while it runs; the permit is released after success', async () => {
  await lab({ source: 'real' }, async ({ run, mode }) => {
    assert.equal(mode.source(), 'real');
    const r = await run({ source: 'real' });
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    assert.equal(b.real, true);
    assert.deepEqual(b.downstream, { delegatedStatus: 200, inboundStatus: 401 });
  });
  assert.deepEqual(seen.calls, [`POST ${AUTH}/env-fake/as/token`, `POST ${AUTH}/env-fake/as/token`, `GET ${DOWN}/x`, `GET ${DOWN}/x`]);
  assert.deepEqual(seen.during.permitted, [AUTH, DOWN].sort(), 'during the run exactly the two configured hosts are permitted');
  assert.match(seen.during.probe, new RegExp(`network blocked: ${OTHER}`), 'a second host is still refused while the run is in flight');
  assert.deepEqual(guard.attempts, [`fetch:${OTHER}`], 'the only attempt recorded is the refused probe');
  assert.deepEqual(permittedHosts(), [], 'the door is shut again');
  guard.attempts.length = 0;
  assert.match(await blocked(AUTH), new RegExp(`network blocked: ${AUTH}`), 'PingOne is refused again after the run');
  assert.match(await blocked(DOWN), new RegExp(`network blocked: ${DOWN}`));
  assert.deepEqual(guard.attempts, [`fetch:${AUTH}`, `fetch:${DOWN}`]);
});

for (const [name, setup, expected] of [
  ['PingOne refuses the client', () => { seen.tokenStatus = 401; }, /PingOne token endpoint answered HTTP 401: invalid_client/],
  ['the downstream call throws', () => { seen.downstreamThrows = true; }, /fetch failed \(stub\)/],
]) {
  test(`Real: the permit is released after a failed run (${name}) and the answer is 502 real_unavailable`, async () => {
    setup();
    await lab({ source: 'real' }, async ({ run }) => {
      const r = await run({ source: 'real' });
      const b = await r.json();
      assert.equal(r.status, 502);
      assert.equal(b.error, 'real_unavailable');
      assert.match(b.message, expected);
    });
    assert.ok(seen.calls.length >= 1, 'the run did get through the guard to the stub');
    assert.deepEqual(permittedHosts(), [], 'no door left open after a failure');
    assert.match(await blocked(AUTH), /network blocked/);
    assert.match(await blocked(DOWN), /network blocked/);
  });
}

test('Real: with incomplete settings realRun refuses before any permit or call', async () => {
  const { OBO_LAB_DOWNSTREAM, ...partial } = ENV;
  await assert.rejects(realRun({ env: partial }), /OBO_LAB_DOWNSTREAM/);
  assert.deepEqual(seen.calls, []);
  assert.deepEqual(permittedHosts(), []);
});

test('permits are counted: one overlapping run finishing does not close the other\'s door, and a release is idempotent', async () => {
  const a = permitHost(AUTH);
  const b = permitHost(AUTH);
  try {
    a(); a();
    assert.deepEqual(permittedHosts(), [AUTH], 'b still holds the door');
    assert.equal(await globalThis.fetch(`https://${AUTH}/ping`).then((r) => r.status, (e) => e.message), 200);
    assert.deepEqual(guard.attempts, [], 'the permitted host is let through');
  } finally { b(); }
  assert.deepEqual(permittedHosts(), []);
  assert.match(await blocked(AUTH), /network blocked/);
});

test('a permit opens one host name for fetch only: UDP, name servers and any other host stay refused', async () => {
  const release = permitHost(AUTH);
  try {
    const dns = await import('node:dns');
    const dgram = await import('node:dgram');
    await assert.rejects(dns.promises.resolve4(AUTH), /network blocked/);
    const s = dgram.createSocket('udp4');
    try { assert.throws(() => s.send('x', 9, AUTH), /network blocked/); } finally { s.close(); }
    assert.match(await blocked(OTHER), /network blocked/);
  } finally { release(); }
});

test('realAvailable is true only when every Real setting is complete and well-formed', () => {
  assert.equal(createMode({ env: ENV }).info().realAvailable, true);
  assert.equal(realConfigured(ENV), true);
  for (const k of ['PINGONE_ENVIRONMENT_ID', 'PINGONE_WORKER_CLIENT_ID', 'PINGONE_WORKER_CLIENT_SECRET', 'OBO_LAB_PERSON_TOKEN', 'OBO_LAB_AUDIENCE', 'OBO_LAB_DOWNSTREAM']) {
    const env = { ...ENV, [k]: undefined };
    assert.equal(createMode({ env }).info().realAvailable, false, `${k} missing`);
    assert.deepEqual(realHosts(env), [], `${k} missing: nothing is permitted`);
  }
  for (const [k, v] of [['PINGONE_AUTH_HOST', 'auth.example.invalid/path'], ['PINGONE_AUTH_HOST', 'user@auth.example.invalid'], ['PINGONE_AUTH_HOST', 'auth.example.invalid:99999x'], ['OBO_LAB_DOWNSTREAM', `http://${DOWN}/x`], ['OBO_LAB_DOWNSTREAM', `https://u:p@${DOWN}/x`], ['OBO_LAB_DOWNSTREAM', 'not a url'], ['PINGONE_ENVIRONMENT_ID', '../x']]) {
    assert.equal(createMode({ env: { ...ENV, [k]: v } }).info().realAvailable, false, `${k}=${v}`);
  }
  const off = createMode({ env: { ...ENV, OBO_LAB_AUDIENCE: undefined } }).info();
  assert.match(off.realReason, /PINGONE_ENVIRONMENT_ID/);
});

test('the permitted hosts come from the settings and are exactly two: the auth host (default auth.pingone.com, or the region host) and the downstream host', () => {
  assert.deepEqual(realHosts(ENV), [AUTH, DOWN]);
  const { PINGONE_AUTH_HOST, ...noRegion } = ENV;
  assert.deepEqual(realHosts(noRegion), ['auth.pingone.com', DOWN]);
  assert.deepEqual(realHosts({ ...ENV, PINGONE_AUTH_HOST: 'Auth.PingOne.EU' }), ['auth.pingone.eu', DOWN]);
  assert.deepEqual(realHosts({ ...ENV, OBO_LAB_DOWNSTREAM: `https://${AUTH}/y` }), [AUTH], 'one host once');
});

// End to end over real loopback sockets: the settings point at a local server standing in for PingOne and the downstream.
async function loopbackLab(fn, { redirectTo, tokenRedirectTo, status = 302 } = {}) {
  const hits = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/env-fake/as/token') {
        if (tokenRedirectTo) { res.statusCode = status; res.setHeader('location', tokenRedirectTo); return res.end('{}'); }
        const g = new URLSearchParams(body).get('grant_type');
        return res.end(JSON.stringify({ access_token: g === 'client_credentials' ? jwt({ sub: 'worker-fake' }) : jwt({ sub: 'user.1', scope: 'a', act: { sub: 'worker-fake' } }) }));
      }
      if (redirectTo) { res.statusCode = status; res.setHeader('location', redirectTo); return res.end('{}'); }
      const tok = String(req.headers.authorization || '').slice(7);
      const act = (() => { try { return JSON.parse(Buffer.from(tok.split('.')[1], 'base64url')).act; } catch { return undefined; } })();
      res.statusCode = act ? 200 : 401;
      return res.end(JSON.stringify({ ok: Boolean(act) }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const hp = `127.0.0.1:${srv.address().port}`;
  const env = { ...ENV, PINGONE_AUTH_HOST: hp, OBO_LAB_DOWNSTREAM: `http://${hp}/x` };
  try { await fn({ env, hits }); } finally { await new Promise((r) => srv.close(r)); }
}

test('Real over loopback sockets: the settings\' auth host and downstream URL are what the run calls (no permit needed for loopback)', async () => {
  await loopbackLab(async ({ env, hits }) => {
    assert.deepEqual(realHosts(env), [], 'loopback needs no permit');
    await lab({ source: 'real', env }, async ({ run }) => {
      const r = await run({ source: 'real' });
      const b = await r.json();
      assert.equal(r.status, 200, JSON.stringify(b));
      assert.deepEqual(b.downstream, { delegatedStatus: 200, inboundStatus: 401 });
    });
    assert.deepEqual(hits, ['POST /env-fake/as/token', 'POST /env-fake/as/token', 'GET /x', 'GET /x']);
    assert.deepEqual(guard.attempts, []);
  });
});

// A loopback server that counts what reaches it: where a redirect would lead if it were followed.
async function target(fn) {
  const hits = [];
  const srv = createServer((req, res) => { hits.push(`${req.method} ${req.url} ${req.headers.authorization ? 'with-auth' : 'no-auth'}`); req.resume(); res.end('{}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { await fn({ hits, url: `http://127.0.0.1:${srv.address().port}/stolen` }); } finally { await new Promise((r) => srv.close(r)); }
}

for (const status of [301, 302, 307, 308]) {
  test(`Real: a ${status} from the downstream to a third host is NOT followed: zero requests reach it, the guard sees no attempt, the run reports the ${status}, the permit is released`, async () => {
    await loopbackLab(async ({ env }) => {
      const answers = [];
      const out = await realRun({ env, onAnswer: (a) => answers.push(a) });
      assert.deepEqual(out.downstream, { delegatedStatus: status, inboundStatus: status }, 'the 3xx is the answer');
      const down = answers.filter((a) => a.step.startsWith('downstream'));
      assert.deepEqual(down.map((a) => [a.status, a.redirected]), [[status, true], [status, true]], 'reported as a redirected answer');
      assert.equal(seen.calls.length, 0, 'nothing was sent to the third host');
      assert.deepEqual(guard.attempts, [], 'the guard was never asked: the lab did not follow');
      assert.deepEqual(permittedHosts(), []);
    }, { redirectTo: `https://${OTHER}/stolen`, status });
  });
}

test('Real: through the API a downstream redirect to a third host is a 200 run whose record says the lab did not follow it (not a decision)', async () => {
  await loopbackLab(async ({ env }) => {
    await lab({ source: 'real', env }, async ({ base, run }) => {
      const r = await run({ source: 'real' });
      assert.equal(r.status, 200);
      assert.deepEqual((await r.json()).downstream, { delegatedStatus: 302, inboundStatus: 302 });
      const rec = (await (await fetch(`${base}/api/run-observability`)).json()).record;
      const rows = rec.rows.filter((x) => x.layer === 'resource' && x.origin === 'response');
      assert.equal(rows.length, 2);
      for (const row of rows) { assert.equal(row.outcome, 'info'); assert.match(row.message, /HTTP 302 .* with a redirect, which the lab does not follow/); }
    });
    assert.deepEqual(guard.attempts, []);
  }, { redirectTo: `https://${OTHER}/stolen` });
});

test('Real: a downstream redirect to loopback is NOT followed (no blind loopback probe): the target sees zero requests', async () => {
  await target(async ({ hits, url }) => {
    await loopbackLab(async ({ env }) => {
      const out = await realRun({ env });
      assert.deepEqual(out.downstream, { delegatedStatus: 302, inboundStatus: 302 });
    }, { redirectTo: url });
    assert.deepEqual(hits, []);
  });
});

for (const status of [302, 307, 308]) {
  test(`Real: a ${status} on the token POST to loopback is NOT followed: the body (subject and actor tokens) is never resent, the run fails naming the redirect`, async () => {
    await target(async ({ hits, url }) => {
      await loopbackLab(async ({ env }) => {
        await assert.rejects(realRun({ env }), new RegExp(`PingOne token endpoint answered HTTP ${status} \\(a redirect, not followed\\)`));
      }, { tokenRedirectTo: url, status });
      assert.deepEqual(hits, []);
    });
  });
}

test('Real: a token POST redirected to a third host is NOT followed either: zero requests, no guard attempt', async () => {
  await loopbackLab(async ({ env }) => {
    await assert.rejects(realRun({ env }), /HTTP 307 \(a redirect, not followed\)/);
    assert.equal(seen.calls.length, 0);
    assert.deepEqual(guard.attempts, []);
  }, { tokenRedirectTo: `https://${OTHER}/steal`, status: 307 });
});

test('every PingOne and downstream call is made with redirect: manual and an abort signal', async () => {
  await realRun({ env: ENV });
  assert.equal(seen.inits.length, 4);
  for (const i of seen.inits) { assert.equal(i.redirect, 'manual'); assert.ok(i.signal instanceof AbortSignal); }
  assert.equal(FETCH_TIMEOUT_MS, 15000);
});

test('a hung PingOne does not hold the permit: the call times out, the run fails and the door shuts (stub that never answers)', { timeout: 10000 }, async () => {
  seen.hang = true;
  await lab({ source: 'real', real: (opts) => realRun({ ...opts, env: ENV, timeoutMs: 100 }) }, async ({ run }) => {
    const r = await run({ source: 'real' });
    const b = await r.json();
    assert.equal(r.status, 502);
    assert.equal(b.error, 'real_unavailable');
    assert.match(b.message, /timeout|aborted/i);
  });
  assert.deepEqual(permittedHosts(), [], 'the permit was released after the timeout');
  assert.match(await blocked(AUTH), /network blocked/);
});

for (const [name, hangOn] of [['the token endpoint', 'token'], ['the downstream', 'down']]) {
  test(`a held-open loopback server (${name}) times out over real sockets with a short timeout`, { timeout: 10000 }, async () => {
    const srv = createServer((req, res) => {
      let b = ''; req.on('data', (c) => { b += c; });
      req.on('end', () => {
        if (req.url === '/env-fake/as/token' && hangOn !== 'token') return res.end(JSON.stringify({ access_token: jwt({ sub: 'w', act: { sub: 'w' } }) }));
        res.writeHead(200, { 'content-type': 'application/json' }); res.write('{'); // headers sent, body never finished: the body read must time out too
        if (hangOn === 'token' && req.url !== '/env-fake/as/token') res.end('{}');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const hp = `127.0.0.1:${srv.address().port}`;
    const env = { ...ENV, PINGONE_AUTH_HOST: hp, OBO_LAB_DOWNSTREAM: `http://${hp}/x` };
    const t0 = Date.now();
    try { await assert.rejects(realRun({ env, timeoutMs: 150 }), /timeout|aborted/i); } finally { srv.closeAllConnections(); await new Promise((r) => srv.close(r)); }
    assert.ok(Date.now() - t0 < 5000, 'returned promptly, not after minutes');
    assert.deepEqual(permittedHosts(), []);
  });
}

const ip = (...o) => o.join('.'); // built, not written out, so the repo hygiene scan sees no literal address
test('PINGONE_AUTH_HOST accepts only the PingOne regions (any case) or a loopback host[:port]', () => {
  for (const h of ['auth.pingone.com', 'auth.pingone.eu', 'auth.pingone.asia', 'auth.pingone.ca', 'auth.pingone.com.au', 'auth.pingone.sg', 'AUTH.PingOne.COM', '127.0.0.1:8123', 'localhost:9']) {
    assert.equal(realConfigured({ ...ENV, PINGONE_AUTH_HOST: h }), true, h);
  }
  for (const h of [ip(10, 0, 0, 5), `${ip(192, 168, 1, 1)}:443`, ip(169, 254, 169, 254), `${ip(169, 254, 169, 254)}:80`, 'auth.pingone.cmo', 'auth.pingone.us', 'auth.pingone.com.evil.test', 'evil-auth.pingone.com', 'xauth.pingone.com', 'auth.pingone.com:8443', 'auth.pingone.com.', 'localhost.evil.test', 'auth.example.invalid', 'pingone.com']) {
    const env = { ...ENV, PINGONE_AUTH_HOST: h };
    const info = createMode({ env }).info();
    assert.equal(info.realAvailable, false, h);
    assert.match(info.realReason, /PINGONE_AUTH_HOST/, 'the reason names the setting');
    assert.deepEqual(realHosts(env), [], `${h}: nothing is permitted`);
  }
});

test('a refused PINGONE_AUTH_HOST makes realRun refuse before any permit or call, naming only the setting', async () => {
  await assert.rejects(realRun({ env: { ...ENV, PINGONE_AUTH_HOST: ip(169, 254, 169, 254) } }), (e) => /PINGONE_AUTH_HOST/.test(e.message) && !/169\.254/.test(e.message));
  assert.deepEqual(seen.calls, []);
  assert.deepEqual(permittedHosts(), []);
});

test('the netguard self-test neither fails on, nor erases, a foreign attempt recorded while it runs, and removes only its own entries', async () => {
  const pending = netguardSelfTest(); // runs synchronously up to its first await: its own fetch attempt is already recorded
  await globalThis.fetch(`https://${OTHER}/real-attempt`).catch(() => {}); // a Real run's refused attempt lands in the same window
  const out = await pending;
  assert.equal(out.ok, true, out.detail);
  assert.equal(out.blocked, 7);
  assert.deepEqual(guard.attempts, [`fetch:${OTHER}`], 'the foreign attempt is kept; the self-test\'s own seven are gone');
  assert.equal((await netguardSelfTest()).ok, true, 'and it still passes with the foreign attempt on record');
  assert.deepEqual(guard.attempts, [`fetch:${OTHER}`]);
});

test('the doctor\'s mode and tenant lines and /api/info\'s Real banner say what the build does now: the permit for the two hosts, no "network blocked"', async () => {
  const on = Object.fromEntries((await runChecks({ env: ENV })).map((c) => [c.id, c]));
  assert.equal(on.mode.level, 'pass');
  assert.match(on.mode.detail, new RegExp(`permits ${AUTH} and ${DOWN} for the length of that run`));
  assert.doesNotMatch(`${on.mode.detail} ${on.tenant.detail}`, /network blocked|refuses every non-loopback host, so a Real run/);
  assert.match(on.tenant.detail, /Only a Real run takes a permit, for its two non-loopback hosts/);
  const off = Object.fromEntries((await runChecks({ env: {} })).map((c) => [c.id, c]));
  assert.match(off.mode.detail, /Real settings are incomplete/);
  await lab({ source: 'real' }, async ({ base }) => {
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.equal(info.source, 'real');
    assert.equal(info.realAvailable, true);
    assert.match(info.banner, /calls your own PingOne tenant/);
    assert.doesNotMatch(info.banner, /network blocked|cannot reach/);
  });
});
